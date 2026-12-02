import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "bun:test";
import { resolveSpec, sha256 } from "@hangar/core";
import { inProcessClient, type ProviderClient } from "@hangar/provider-kit";
import type { VerbRequest } from "@hangar/protocol";
import { roleYaml } from "./access.ts";
import { kubernetesProvider } from "./index.ts";
import { kubeAuthFromValues, kubeClient, loadKubeAuth, type KubeClient, type KubeObject } from "./kube.ts";
import { diskName, objectName, paths } from "./manifests.ts";

/**
 * Disk fork and snapshots against a real cluster (next.md section 6), as the phase 3 done-when asks:
 *   HANGAR_K8S_REAL_KUBECONFIG=/etc/rancher/k3s/k3s.yaml HANGAR_K8S_REAL_NAMESPACE=<ns> bun test providers/kubernetes/src/real-disks.test.ts
 * On the cluster's default class it checks what the probe says and that a copy it cannot make is refused as
 * `unsupported` with nothing made (k3s: local-path, no VolumeSnapshot API). With HANGAR_K8S_REAL_STORAGE_CLASS
 * naming a CSI class that clones and snapshots (csi-hostpath, with the external-snapshotter installed), it runs
 * as a service account that is admin of the namespace only (plus reading the storage classes): the probe finds
 * both methods, a fork by clone and one by snapshot make their disks, and after the account's RBAC on
 * volumesnapshots is revoked the probe says so and a fork by snapshot is `unsupported` with nothing made.
 */
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const storageClass = process.env.HANGAR_K8S_REAL_STORAGE_CLASS;
const SA = "hangar-disks-e2e";

const spec = () => resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", hostRequirements: { cpus: 0.25, memory: "256mb", storage: "1gb" } } }).spec;
const create = (requestId: string, extra: Partial<VerbRequest<"create">> = {}): VerbRequest<"create"> => ({ requestId: `${requestId}-${Date.now().toString(36)}`, owner: "e2e", spec: spec(), specHash: "h", runtimes: [], ...extra });
const kubectl = (...args: string[]) => execFileSync("kubectl", ["--kubeconfig", kubeconfig!, ...args], { encoding: "utf8" }).trim();
const apply = (yaml: string) => execFileSync("kubectl", ["--kubeconfig", kubeconfig!, "apply", "-f", "-"], { input: yaml, encoding: "utf8" });
const log = (line: string) => process.stdout.write(`  ${line}\n`);

async function until<T>(what: string, fn: () => Promise<T | undefined>, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Everything a create made for this envId: its anchor, pod, disk, policy and a fork's source snapshot. */
async function objectsOf(kube: KubeClient, envId: string): Promise<string[]> {
  const selector = `?labelSelector=${encodeURIComponent(`hangar.dev/env-id=${envId}`)}`;
  const kinds = [paths.secrets(namespace), paths.pods(namespace), paths.pvcs(namespace), `/apis/snapshot.storage.k8s.io/v1/namespaces/${namespace}/volumesnapshots`];
  const found = await Promise.all(kinds.map((kind) => kube.request<{ items?: KubeObject[] } | undefined>("GET", `${kind}${selector}`, undefined, { allow404: true }).then((list) => (list?.items ?? []).map((o) => `${o.kind ?? kind.split("/").at(-1)}/${o.metadata.name}`))));
  return found.flat();
}

/**
 * The probe deletes its test claims and snapshot as it finishes, without waiting: a source claim stays
 * Terminating (pvc-protection) until its clone and snapshot are gone. Wait for all of them to go.
 */
async function probeObjectsGone(kube: KubeClient): Promise<void> {
  const selector = `?labelSelector=${encodeURIComponent("hangar.dev/role=probe")}`;
  const left = async () => {
    const lists = await Promise.all(
      [paths.pvcs(namespace), `/apis/snapshot.storage.k8s.io/v1/namespaces/${namespace}/volumesnapshots`].map((kind) =>
        kube.request<{ items?: KubeObject[] } | undefined>("GET", `${kind}${selector}`, undefined, { allow404: true }).then((list) => (list?.items ?? []).map((o) => o.metadata.name)),
      ),
    );
    return lists.flat();
  };
  await until("the probe's test objects to be deleted", async () => ((await left()).length === 0 ? true : undefined));
}

describe.skipIf(!kubeconfig)("disks on a real cluster", () => {
  const admin = kubeClient(() => loadKubeAuth({ kubeconfig: kubeconfig! }));
  const made: { client: ProviderClient; envId: string }[] = [];
  afterAll(async () => {
    for (const { client, envId } of made) await client.call("delete", { envId }).catch((error: unknown) => log(`could not delete ${envId}: ${String(error)}`));
  });

  it("probes the default storage class, saying why what does not work does not", async () => {
    const client = inProcessClient(kubernetesProvider({ config: { kubeconfig, namespace, bundleImage: "hangar-bundle:dev" }, client: admin, diskWaitMs: 60_000 }));
    const result = await client.call("probe", {});
    log(`probe: ${JSON.stringify(result)}`);
    expect(result.scope.namespace).toBe(namespace);
    for (const [name, check] of Object.entries(result.results)) expect(check.available || !!check.reason, name).toBe(true);
    const api = await admin.request("GET", "/apis/snapshot.storage.k8s.io/v1", undefined, { allow404: true });
    if (!api) expect(result.results["fork.volume-snapshot"]).toEqual({ available: false, reason: "no VolumeSnapshot API on this cluster: the external-snapshotter CRDs (snapshot.storage.k8s.io) are not installed" });
    if (result.scope.storageClass === "local-path") {
      expect(result.results["fork.volume-clone"]).toEqual({ available: false, reason: "storage class local-path uses provisioner rancher.io/local-path, which is not a CSI driver; cloning a disk needs one" });
      // Read-only: nothing was made to find that out.
      await probeObjectsGone(admin);
    }
  }, 180_000);

  it("refuses a disk copy the default class cannot make as unsupported, having made nothing", async () => {
    const client = inProcessClient(kubernetesProvider({ config: { kubeconfig, namespace, bundleImage: "hangar-bundle:dev" }, client: admin }));
    const probe = await client.call("probe", {});
    if (probe.results["fork.volume-clone"]?.available && probe.results["fork.volume-snapshot"]?.available) return log("the default class copies disks both ways: nothing to refuse here");
    const { envId: source } = await client.call("create", create("disk-source"));
    made.push({ client, envId: source });
    for (const method of ["volume-clone", "volume-snapshot"] as const) {
      if (probe.results[`fork.${method}`]?.available) continue;
      const request = create(`disk-${method}`, { source: { method, envId: source } });
      const refused = await client.call("create", request).then(() => undefined, (error: unknown) => error as { code: string; retryable: boolean; message: string });
      log(`${method}: ${refused?.message}`);
      expect(refused).toMatchObject({ code: "unsupported", retryable: false });
      expect(refused!.message).toBe(probe.results[`fork.${method}`]!.reason!);
    }
    const objects = (await admin.request<{ items?: KubeObject[] }>("GET", `${paths.secrets(namespace)}?labelSelector=hangar.dev%2Frole%3Denvironment`)).items ?? [];
    expect(objects.map((o) => o.metadata.labels?.["hangar.dev/env-id"]).filter((id) => id !== source && made.every((m) => m.envId !== id))).toEqual([]);
  }, 180_000);

  describe.skipIf(!storageClass)(`with CSI storage class ${storageClass}, as a namespace admin`, () => {
    const role = (withSnapshots: boolean) =>
      roleYaml(namespace, SA)
        .split("\n  - apiGroups:")
        .filter((rule) => withSnapshots || !rule.includes("volumesnapshots"))
        .join("\n  - apiGroups:");
    let client: ProviderClient;
    let kube: KubeClient;
    afterAll(() => {
      for (const what of [["rolebinding", SA, "-n", namespace], ["role", SA, "-n", namespace], ["serviceaccount", SA, "-n", namespace], ["clusterrolebinding", `${SA}-${namespace}`], ["clusterrole", `${SA}-read`]]) {
        execFileSync("kubectl", ["--kubeconfig", kubeconfig!, "delete", "--ignore-not-found", ...what], { stdio: "ignore" });
      }
    });

    it("finds both methods, forks by clone and by snapshot, and after RBAC is revoked says so and refuses", async () => {
      apply(`apiVersion: v1\nkind: ServiceAccount\nmetadata: { name: ${SA}, namespace: ${namespace} }\n---\n${role(true)}---\napiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata: { name: ${SA}, namespace: ${namespace} }\nroleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: ${SA} }\nsubjects: [{ kind: ServiceAccount, name: ${SA}, namespace: ${namespace} }]\n---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: ${SA}-read }\nrules: [{ apiGroups: ["storage.k8s.io"], resources: ["storageclasses", "csidrivers"], verbs: ["get", "list"] }, { apiGroups: ["snapshot.storage.k8s.io"], resources: ["volumesnapshotclasses"], verbs: ["get", "list"] }]\n---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata: { name: ${SA}-${namespace} }\nroleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ${SA}-read }\nsubjects: [{ kind: ServiceAccount, name: ${SA}, namespace: ${namespace} }]\n`);
      const token = kubectl("create", "token", SA, "-n", namespace, "--duration", "1h");
      const adminAuth = loadKubeAuth({ kubeconfig: kubeconfig! });
      kube = kubeClient(kubeAuthFromValues({ server: adminAuth.server, ...(adminAuth.ca ? { ca: adminAuth.ca.toString("utf8") } : {}), token }));
      client = inProcessClient(kubernetesProvider({ config: { namespace, bundleImage: "hangar-bundle:dev", storageClass }, client: kube, diskWaitMs: 90_000 }));
      // The account loses rights below, and its Role goes before the cleanup runs: delete as the admin.
      const cleaner = inProcessClient(kubernetesProvider({ config: { namespace, bundleImage: "hangar-bundle:dev", storageClass }, client: admin }));

      const probe = await client.call("probe", {});
      log(`probe as ${SA}: ${JSON.stringify(probe.results)}`);
      expect(probe.results).toEqual({ "fork.volume-clone": { available: true }, "fork.volume-snapshot": { available: true }, "snapshots.disk": { available: true } });
      await probeObjectsGone(admin);

      const { envId: source } = await client.call("create", create("csi-source"));
      made.push({ client: cleaner, envId: source });
      const bound = (envId: string) => until(`${envId}'s disk bound`, async () => ((await admin.request("GET", `${paths.pvcs(namespace)}/${diskName(objectName(envId))}`)).status as { phase?: string } | undefined)?.phase === "Bound" ? true : undefined);
      await bound(source);
      for (const method of ["volume-clone", "volume-snapshot"] as const) {
        const { envId } = await client.call("create", create(`csi-${method}`, { source: { method, envId: source } }));
        made.push({ client: cleaner, envId });
        await bound(envId);
        const disk = await admin.request("GET", `${paths.pvcs(namespace)}/${diskName(objectName(envId))}`);
        log(`${method}: ${JSON.stringify((disk.spec as { dataSource?: unknown }).dataSource)}`);
        expect((disk.spec as { dataSource?: { kind: string } }).dataSource?.kind).toBe(method === "volume-clone" ? "PersistentVolumeClaim" : "VolumeSnapshot");
      }

      // RBAC on volumesnapshots revoked after the probe.
      apply(role(false));
      const revoked = create("csi-revoked", { source: { method: "volume-snapshot", envId: source } });
      const refused = await client.call("create", revoked).then(() => undefined, (error: unknown) => error as { code: string; message: string });
      log(`after revoking: ${refused?.message}`);
      expect(refused).toMatchObject({ code: "unsupported", message: expect.stringContaining("RBAC: cannot create volumesnapshots") });
      const envId = `env-${sha256(`e2e\n${revoked.requestId}`).slice(0, 12)}`;
      expect(await objectsOf(admin, envId)).toEqual([]);
      const again = await client.call("probe", {});
      log(`probe again: ${JSON.stringify(again.results)}`);
      expect(again.results["fork.volume-snapshot"]).toEqual({ available: false, reason: `RBAC: cannot create, get and delete volumesnapshots in ${namespace}` });
      expect(again.results["fork.volume-clone"]).toEqual({ available: true });
    }, 600_000);
  });
});
