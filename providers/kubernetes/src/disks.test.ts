import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { inProcessClient } from "@hangar/provider-kit";
import type { ResolvedSpec, VerbRequest } from "@hangar/protocol";
import { FakeKubeApi } from "./fake-api.ts";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, type KubeObject } from "./kube.ts";
import { ANNOTATION, diskName, inputsSecretName, objectName, paths } from "./manifests.ts";

/**
 * Disk fork and snapshots against a fake API server that plays the cluster's part: storage classes, CSI
 * drivers, the VolumeSnapshot API when installed, access reviews, and a controller that binds claims and
 * readies snapshots of CSI classes with immediate binding.
 */

const NS = "hangar-disks";
const SC = "/apis/storage.k8s.io/v1/storageclasses";
const CSI = "/apis/storage.k8s.io/v1/csidrivers";
const VS_API = "/apis/snapshot.storage.k8s.io/v1";
const VS = `${VS_API}/namespaces/${NS}/volumesnapshots`;
const VSC = `${VS_API}/volumesnapshotclasses`;

const spec = (): ResolvedSpec => resolveSpec({ defaults: { image: "registry.internal/base:1", hostRequirements: { cpus: 1, memory: "1gb", storage: "1gb" } } }).spec;
const create = (requestId: string, extra: Partial<VerbRequest<"create">> = {}): VerbRequest<"create"> => ({ requestId, owner: "alice", spec: spec(), specHash: "h", runtimes: [], ...extra });

const fake = new FakeKubeApi();
let url = "";
/** What the cluster has and what this identity may do, per test. */
const cluster = { snapshotApi: false, denied: new Set<string>(), forbidPost: new Set<string>() };
let controller: ReturnType<typeof setInterval>;

const sc = (name: string, provisioner: string, binding: string, isDefault = false): KubeObject => ({
  apiVersion: "storage.k8s.io/v1",
  kind: "StorageClass",
  metadata: { name, ...(isDefault ? { annotations: { "storageclass.kubernetes.io/is-default-class": "true" } } : {}) },
  provisioner,
  volumeBindingMode: binding,
});

beforeAll(async () => {
  url = await fake.listen();
  fake.routes.push(({ method, path, body }) => {
    if (method === "POST" && path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
      const a = (body!.spec as { resourceAttributes: { verb: string; resource: string } }).resourceAttributes;
      return { status: 201, body: { ...body, status: { allowed: !cluster.denied.has(`${a.verb} ${a.resource}`) } } };
    }
    if (path.startsWith(VS_API) && !cluster.snapshotApi) return { status: 404, body: { message: "the server could not find the requested resource" } };
    if (method === "GET" && path === VS_API) return { status: 200, body: { kind: "APIResourceList", groupVersion: "snapshot.storage.k8s.io/v1" } };
    if (method === "GET" && (path === VSC || path === SC)) return { status: 200, body: { items: fake.list(path) } };
    if (method === "POST" && cluster.forbidPost.has(path)) return { status: 403, body: { message: `volumesnapshots.snapshot.storage.k8s.io is forbidden: User "system:serviceaccount:${NS}:hangar" cannot create resource "volumesnapshots"` } };
    return undefined;
  });
  // The cluster's controllers: claims of an immediate CSI class bind, and their snapshots become ready.
  controller = setInterval(() => {
    for (const pvc of fake.list(paths.pvcs(NS))) {
      const klass = fake.objects.get(`${SC}/${(pvc.spec as { storageClassName?: string }).storageClassName}`);
      if (klass?.volumeBindingMode === "Immediate" && fake.objects.has(`${CSI}/${klass.provisioner}`) && !pvc.status) pvc.status = { phase: "Bound" };
    }
    for (const vs of fake.list(VS)) if (!vs.status) vs.status = { readyToUse: true, restoreSize: "2Gi" };
  }, 5);
});
afterAll(() => (clearInterval(controller), fake.close()));
beforeEach(() => {
  fake.objects.clear();
  fake.requests.length = 0;
  cluster.snapshotApi = false;
  cluster.denied.clear();
  cluster.forbidPost.clear();
});

const provider = (storageClass?: string) =>
  inProcessClient(kubernetesProvider({ config: { namespace: NS, bundleImage: "registry.internal/hangar-bundle:1", ...(storageClass ? { storageClass } : {}), suspendPollMs: 5 }, client: kubeClient({ server: url, token: fake.token }), diskWaitMs: 2000 }));

/** A k3s-like cluster: only local-path, which is not a CSI driver and binds once a pod uses a claim. */
const k3sLike = () => fake.put(`${SC}/local-path`, sc("local-path", "rancher.io/local-path", "WaitForFirstConsumer", true));
/** A cluster with a CSI driver that clones and snapshots, and the external-snapshotter installed. */
const csiCluster = () => {
  fake.put(`${SC}/csi-hostpath`, sc("csi-hostpath", "hostpath.csi.k8s.io", "Immediate", true));
  fake.put(`${CSI}/hostpath.csi.k8s.io`, { apiVersion: "storage.k8s.io/v1", kind: "CSIDriver", metadata: { name: "hostpath.csi.k8s.io" } });
  cluster.snapshotApi = true;
  fake.put(`${VSC}/csi-hostpath-snapclass`, { apiVersion: "snapshot.storage.k8s.io/v1", kind: "VolumeSnapshotClass", metadata: { name: "csi-hostpath-snapclass" }, driver: "hostpath.csi.k8s.io" } as KubeObject);
};
const posts = (collection: string) => fake.requests.filter((r) => r === `POST ${collection}`).length;

describe("kubernetes probe", () => {
  it("on a cluster without VolumeSnapshot reports it unavailable with a reason, read-only", async () => {
    k3sLike();
    const result = await provider().call("probe", {});
    expect(result.scope).toEqual({ namespace: NS, storageClass: "local-path" });
    expect(result.results).toEqual({
      "fork.volume-clone": { available: false, reason: "storage class local-path uses provisioner rancher.io/local-path, which is not a CSI driver; cloning a disk needs one" },
      "fork.volume-snapshot": { available: false, reason: "no VolumeSnapshot API on this cluster: the external-snapshotter CRDs (snapshot.storage.k8s.io) are not installed" },
      "snapshots.disk": { available: false, reason: "no VolumeSnapshot API on this cluster: the external-snapshotter CRDs (snapshot.storage.k8s.io) are not installed" },
    });
    // Nothing was made to find that out.
    expect(fake.requests.filter((r) => r.startsWith("POST") && !r.includes("selfsubjectaccessreviews"))).toEqual([]);
  });

  it("tries a CSI class for real with test objects, and deletes them", async () => {
    csiCluster();
    const result = await provider().call("probe", {});
    expect(result.results).toEqual({ "fork.volume-clone": { available: true }, "fork.volume-snapshot": { available: true }, "snapshots.disk": { available: true } });
    expect(posts(paths.pvcs(NS))).toBe(2);
    expect(posts(VS)).toBe(1);
    expect([...fake.objects.keys()].filter((key) => key.includes("hangar-probe"))).toEqual([]);
  });

  it("names its test objects apart from another probe started in the same millisecond", async () => {
    csiCluster();
    // Two brokers (or two replicas) probing at once, on clocks that read the same.
    const at = (): number => 1_700_000_000_000;
    const frozen = () => inProcessClient(kubernetesProvider({ config: { namespace: NS, bundleImage: "registry.internal/hangar-bundle:1", suspendPollMs: 5 }, client: kubeClient({ server: url, token: fake.token }), diskWaitMs: 2000, now: at }));
    const [a, b] = await Promise.all([frozen().call("probe", {}), frozen().call("probe", {})]);
    const all = { "fork.volume-clone": { available: true }, "fork.volume-snapshot": { available: true }, "snapshots.disk": { available: true } };
    expect(a.results).toEqual(all);
    expect(b.results).toEqual(all);
    expect(posts(paths.pvcs(NS))).toBe(4);
    expect([...fake.objects.keys()].filter((key) => key.includes("hangar-probe"))).toEqual([]);
  });

  it("tries with test objects when this identity may not read storage classes", async () => {
    csiCluster();
    fake.routes.unshift(({ method, path }) => (method === "GET" && path.startsWith("/apis/storage.k8s.io/") ? { status: 403, body: { message: "storageclasses.storage.k8s.io is forbidden" } } : undefined));
    try {
      // The config names the class, which cannot be read: its provisioner and binding are unknown, so it is tried.
      fake.objects.delete(`${SC}/csi-hostpath`);
      fake.put(`${SC}/csi-hostpath`, sc("csi-hostpath", "hostpath.csi.k8s.io", "Immediate", true));
      const result = await provider("csi-hostpath").call("probe", {});
      expect(result.results["fork.volume-clone"]).toEqual({ available: true });
      expect(posts(paths.pvcs(NS))).toBe(2);
    } finally {
      fake.routes.shift();
    }
  });

  it("reports RBAC on volumesnapshots, and a driver without a snapshot class", async () => {
    csiCluster();
    cluster.denied.add("create volumesnapshots");
    expect((await provider().call("probe", {})).results["fork.volume-snapshot"]).toEqual({ available: false, reason: `RBAC: cannot create, get and delete volumesnapshots in ${NS}` });
    cluster.denied.clear();
    fake.objects.delete(`${VSC}/csi-hostpath-snapclass`);
    expect((await provider().call("probe", {})).results["snapshots.disk"]).toEqual({ available: false, reason: "no VolumeSnapshotClass for driver hostpath.csi.k8s.io" });
  });
});

describe("kubernetes disk copies", () => {
  it("clones the source's claim into the fork's, in its class and never smaller", async () => {
    csiCluster();
    const client = provider();
    const { envId: source } = await client.call("create", create("r-source"));
    // The source's disk grew to 5Gi since.
    const sourceDisk = fake.objects.get(`${paths.pvcs(NS)}/${diskName(objectName(source))}`)!;
    (sourceDisk.spec as { resources: { requests: { storage: string } } }).resources.requests.storage = "5Gi";
    const { envId } = await client.call("create", create("r-fork", { source: { method: "volume-clone", envId: source } }));
    const disk = fake.objects.get(`${paths.pvcs(NS)}/${diskName(objectName(envId))}`)!;
    expect(disk.spec).toMatchObject({ storageClassName: "csi-hostpath", dataSource: { kind: "PersistentVolumeClaim", name: diskName(objectName(source)) }, resources: { requests: { storage: "5Gi" } } });
  });

  it("forks from a snapshot taken now, which goes with the fork", async () => {
    csiCluster();
    const client = provider();
    const { envId: source } = await client.call("create", create("r-source"));
    const { envId } = await client.call("create", create("r-fork", { source: { method: "volume-snapshot", envId: source } }));
    const snapshot = fake.objects.get(`${VS}/${objectName(envId)}-source`)!;
    expect(snapshot.spec).toEqual({ source: { persistentVolumeClaimName: diskName(objectName(source)) }, volumeSnapshotClassName: "csi-hostpath-snapclass" });
    expect(snapshot.metadata.labels?.["hangar.dev/env-id"]).toBe(envId);
    expect(fake.objects.get(`${paths.pvcs(NS)}/${diskName(objectName(envId))}`)!.spec).toMatchObject({ dataSource: { apiGroup: "snapshot.storage.k8s.io", kind: "VolumeSnapshot", name: `${objectName(envId)}-source` } });
    await client.call("delete", { envId });
    expect(fake.objects.has(`${VS}/${objectName(envId)}-source`)).toBe(false);
  });

  it("answers unsupported, having made nothing, when a method does not work here", async () => {
    k3sLike();
    const client = provider();
    const { envId: source } = await client.call("create", create("r-source"));
    const before = fake.objects.size;
    await expect(client.call("create", create("r-clone", { source: { method: "volume-clone", envId: source } }))).rejects.toMatchObject({ code: "unsupported", retryable: false, message: "storage class local-path uses provisioner rancher.io/local-path, which is not a CSI driver; cloning a disk needs one" });
    await expect(client.call("create", create("r-snap", { source: { method: "volume-snapshot", envId: source } }))).rejects.toMatchObject({ code: "unsupported", message: expect.stringContaining("no VolumeSnapshot API") });
    expect(fake.objects.size).toBe(before);

    // RBAC revoked after a probe said it worked: the create is refused as unsupported, not failed.
    fake.objects.clear();
    csiCluster();
    const { envId: other } = await client.call("create", create("r-source-2"));
    cluster.forbidPost.add(VS);
    const count = fake.objects.size;
    const refused = client.call("create", create("r-snap-2", { source: { method: "volume-snapshot", envId: other } }));
    await expect(refused).rejects.toMatchObject({ code: "unsupported", message: expect.stringContaining("RBAC: cannot create volumesnapshots") });
    expect(fake.objects.size).toBe(count);
  });

  it("takes, restores onto a paused environment, and deletes disk snapshots", async () => {
    csiCluster();
    const client = provider();
    const { envId } = await client.call("create", create("r-env"));
    const taken = await client.call("snapshotCreate", { envId, snapshotId: "snap-abcdef12" });
    expect(taken).toMatchObject({ state: "ready", size: 2 * 2 ** 30 });
    expect(fake.objects.get(`${VS}/${taken.handle}`)!.metadata.labels).toMatchObject({ "hangar.dev/role": "disk-snapshot" });
    // Not while it runs.
    await expect(client.call("snapshotRestore", { envId, handle: taken.handle })).rejects.toMatchObject({ code: "conflict" });
    await client.call("pause", { envId });
    await client.call("snapshotRestore", { envId, handle: taken.handle });
    // The new disk, under a new name the environment now points at; the old one is gone.
    const claims = fake.list(paths.pvcs(NS));
    expect(claims.map((c) => c.metadata.name)).toEqual([expect.stringMatching(new RegExp(`^${diskName(objectName(envId))}-r[0-9a-f]{6}$`))]);
    expect(claims[0]!.spec).toMatchObject({ dataSource: { kind: "VolumeSnapshot", name: taken.handle } });
    const resumed = await client.call("resume", { envId } as never);
    expect(resumed).toBeDefined();
    expect(JSON.stringify(fake.list(paths.pods(NS))[0]!.spec)).toContain(claims[0]!.metadata.name);
    // A disk snapshot outlives its environment until it is deleted itself.
    await client.call("delete", { envId });
    expect(fake.objects.has(`${VS}/${taken.handle}`)).toBe(true);
    await client.call("snapshotDelete", { handle: taken.handle });
    expect(fake.objects.has(`${VS}/${taken.handle}`)).toBe(false);
  });

  it("says where a disk snapshot stands: pending, ready with its size, failed and why, or gone", async () => {
    csiCluster();
    const client = provider();
    const put = (name: string, status?: Record<string, unknown>) => fake.put(`${VS}/${name}`, { apiVersion: "snapshot.storage.k8s.io/v1", kind: "VolumeSnapshot", metadata: { name, namespace: NS }, ...(status ? { status } : {}) } as KubeObject);
    put("hangar-disk-pending", { readyToUse: false });
    put("hangar-disk-ready", { readyToUse: true, restoreSize: "3Gi" });
    put("hangar-disk-failed", { readyToUse: false, error: { message: "Failed to create snapshot: out of space" } });
    expect(await client.call("snapshotStatus", { handle: "hangar-disk-pending" })).toEqual({ state: "pending" });
    expect(await client.call("snapshotStatus", { handle: "hangar-disk-ready" })).toEqual({ state: "ready", size: 3 * 2 ** 30 });
    expect(await client.call("snapshotStatus", { handle: "hangar-disk-failed" })).toEqual({ state: "failed", reason: "Failed to create snapshot: out of space" });
    await expect(client.call("snapshotStatus", { handle: "hangar-disk-gone" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps the old disk when the restored one cannot be made, so nothing is lost", async () => {
    csiCluster();
    const client = provider();
    const { envId } = await client.call("create", create("restore-refused"));
    const taken = await client.call("snapshotCreate", { envId, snapshotId: "snap-refused1" });
    await client.call("pause", { envId });
    const disk = `${paths.pvcs(NS)}/${diskName(objectName(envId))}`;
    // A ResourceQuota on requests.storage, or an admission webhook, refuses the new claim.
    cluster.forbidPost.add(paths.pvcs(NS));
    await expect(client.call("snapshotRestore", { envId, handle: taken.handle })).rejects.toBeDefined();
    expect(fake.objects.has(disk)).toBe(true);
    cluster.forbidPost.clear();
    // It resumes on the disk it had.
    await client.call("resume", { envId } as never);
    expect(JSON.stringify(fake.list(paths.pods(NS))[0]!.spec)).toContain(diskName(objectName(envId)));
  });

  it("refuses a snapshot its controller reports an error for, and waits for one not ready yet, before any new disk", async () => {
    csiCluster();
    const client = provider();
    const { envId } = await client.call("create", create("restore-unready"));
    const taken = await client.call("snapshotCreate", { envId, snapshotId: "snap-unready1" });
    await client.call("pause", { envId });
    const claims = () => fake.list(paths.pvcs(NS)).map((c) => c.metadata.name);
    const old = diskName(objectName(envId));
    const vs = fake.objects.get(`${VS}/${taken.handle}`)!;
    vs.status = { readyToUse: false, error: { message: "Failed to check and update snapshot content: the CSI driver timed out" } };
    await expect(client.call("snapshotRestore", { envId, handle: taken.handle })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("the CSI driver timed out; it cannot be restored or forked from") });
    expect(claims()).toEqual([old]);
    // Still being taken: nothing is made until it is ready, then it restores.
    vs.status = { readyToUse: false };
    const restoring = client.call("snapshotRestore", { envId, handle: taken.handle });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(claims()).toEqual([old]);
    vs.status = { readyToUse: true, restoreSize: "2Gi" };
    await restoring;
    expect(claims()).toEqual([expect.stringMatching(new RegExp(`^${old}-r[0-9a-f]{6}$`))]);
  });

  it("deletes the restored disk again when the environment cannot be pointed at it", async () => {
    csiCluster();
    const client = provider();
    const { envId } = await client.call("create", create("restore-unpointed"));
    const taken = await client.call("snapshotCreate", { envId, snapshotId: "snap-unpoint1" });
    await client.call("pause", { envId });
    fake.routes.unshift(({ method, path }) => (method === "PATCH" && path.includes("/secrets/") ? { status: 500, body: { message: "etcdserver: request timed out" } } : undefined));
    try {
      await expect(client.call("snapshotRestore", { envId, handle: taken.handle })).rejects.toBeDefined();
    } finally {
      fake.routes.shift();
    }
    expect(fake.list(paths.pvcs(NS)).map((c) => c.metadata.name)).toEqual([diskName(objectName(envId))]);
  });

  it("keeps the restored disk when pointing at it applied but its answer was lost", async () => {
    csiCluster();
    const client = provider();
    const { envId } = await client.call("create", create("restore-lost-answer"));
    const taken = await client.call("snapshotCreate", { envId, snapshotId: "snap-lostans1" });
    await client.call("pause", { envId });
    const secret = `${paths.secrets(NS)}/${inputsSecretName(envId)}`;
    // The API server applies the patch, then the answer is lost (a timeout, a proxy's 500).
    fake.routes.unshift(({ method, path, body }) => {
      if (method !== "PATCH" || path !== secret) return undefined;
      const stored = fake.objects.get(path)!;
      stored.metadata.annotations = { ...stored.metadata.annotations, ...(body?.metadata.annotations as Record<string, string>) };
      return { status: 500, body: { message: "etcdserver: request timed out" } };
    });
    try {
      await client.call("snapshotRestore", { envId, handle: taken.handle }).catch(() => undefined);
    } finally {
      fake.routes.shift();
    }
    // The environment points at the restored disk, and that disk is there: never a claim it points at deleted.
    const pointed = fake.objects.get(secret)!.metadata.annotations![ANNOTATION.disk]!;
    expect(pointed).toMatch(new RegExp(`^${diskName(objectName(envId))}-r[0-9a-f]{6}$`));
    expect(fake.list(paths.pvcs(NS)).map((c) => c.metadata.name)).toEqual([pointed]);
  });
});
