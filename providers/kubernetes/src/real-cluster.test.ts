import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance, runContractConformance } from "@hangar/provider-kit";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, loadKubeAuth } from "./kube.ts";
import { paths } from "./manifests.ts";
import { assertFreshBundleImage } from "../../../packages/bundle/src/source.ts";

/**
 * The provider against a real cluster, with the real bundle (`bun packages/bundle/src/build.ts --image`,
 * loaded into the cluster as hangar-bundle:dev), as an identity that is admin of one namespace only:
 *   HANGAR_K8S_REAL_KUBECONFIG=… HANGAR_K8S_REAL_NAMESPACE=hangar-test bun test providers/kubernetes/src/real-cluster.test.ts
 * (HANGAR_K8S_REAL_BUNDLE_IMAGE names another bundle image, so a branch can test its own)
 */
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const image = process.env.HANGAR_K8S_REAL_IMAGE ?? "mirror.gcr.io/library/debian:bookworm-slim";

const config = {
  kubeconfig,
  namespace,
  // Another tag lets a branch test its own bundle without replacing the shared hangar-bundle:dev.
  bundleImage: process.env.HANGAR_K8S_REAL_BUNDLE_IMAGE ?? "hangar-bundle:dev",
  bundleImagePullPolicy: "IfNotPresent" as const,
  networkProfiles: { open: { egress: ["0.0.0.0/0"] } },
  defaultNetworkProfile: "open",
  gateway: { podSelector: { "app.kubernetes.io/name": "hangar-gateway" } },
  dns: { namespaceSelector: { "kubernetes.io/metadata.name": "kube-system" }, podSelector: { "k8s-app": "kube-dns" }, ports: [53] },
  warmPools: { warm: { replicas: 1 } },
};
const spec = (template?: string, persistent = true) =>
  resolveSpec({
    defaults: { image, hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" }, customizations: { hangar: { lifecycle: { persistent } } } },
    ...(template ? { template: { name: template, spec: {} } } : {}),
  }).spec;

describe.skipIf(!kubeconfig)("a real cluster, the real bundle", () => {
  const kube = kubeClient(() => loadKubeAuth({ kubeconfig: kubeconfig! }));
  const client = inProcessClient(kubernetesProvider({ config, client: kube }));
  const log = (line: string) => process.stdout.write(`  ${line}\n`);

  it("runs a bundle image built from this tree", async () => {
    await assertFreshBundleImage(config.bundleImage, log);
  });

  it("passes conformance on the cold path", async () => {
    const results = await runConformance(client, { spec: spec(), runtimes: [{ name: "echo" }], timeoutMs: 300_000, log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    // Deleting an environment deletes its disk: the PVC goes once its pod has (pvc-protection).
    const disks = async () => ((await kube.request("GET", `${paths.pvcs(namespace)}`)).items ?? []).filter((p) => p.metadata.labels?.["hangar.dev/role"] === "disk").map((p) => p.metadata.name);
    for (let i = 0; i < 30 && (await disks()).length; i++) await new Promise((r) => setTimeout(r, 2000));
    expect(await disks()).toEqual([]);
  }, 600_000);

  it("passes conformance on the warm path", async () => {
    // The first create misses and warms the pool; then wait for the warm pod to be ready.
    const first = await client.call("create", { requestId: `warm-up-${Date.now()}`, owner: "e2e", spec: spec("warm"), specHash: "h", runtimes: [{ name: "echo" }] });
    const deadline = Date.now() + 240_000;
    for (;;) {
      const pool = (await kube.request("GET", `${paths.pods(namespace)}?labelSelector=hangar.dev%2Frole%3Dpool`)).items ?? [];
      if (pool.some((p) => ((p.status?.conditions as { type: string; status: string }[] | undefined) ?? []).some((c) => c.type === "Ready" && c.status === "True"))) break;
      if (Date.now() > deadline) throw new Error("the warm pod never became ready");
      await new Promise((r) => setTimeout(r, 3000));
    }
    const results = await runConformance(client, { spec: spec("warm"), runtimes: [{ name: "echo" }], timeoutMs: 300_000, log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    await client.call("delete", { envId: first.envId });
    for (const kind of [paths.pods(namespace), paths.pvcs(namespace), paths.networkPolicies(namespace)]) {
      for (const item of (await kube.request("GET", `${kind}?labelSelector=hangar.dev%2Frole%3Dpool`)).items ?? []) await kube.request("DELETE", `${kind}/${item.metadata.name}`);
    }
    for (const item of (await kube.request("GET", `${paths.pvcs(namespace)}?labelSelector=hangar.dev%2Fpool`)).items ?? []) await kube.request("DELETE", `${paths.pvcs(namespace)}/${item.metadata.name}`);
  }, 600_000);

  it("meets the environment contract, checked from inside the pod", async () => {
    const placed = inProcessClient(kubernetesProvider({ config: { ...config, region: "eu-de", architectures: ["amd64"] }, client: kube }));
    const contractSpec = resolveSpec({ defaults: { image, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" } } }).spec;
    const exec = async (envId: string, argv: string[]) => {
      const result = await kube.exec(namespace, `hangar-${envId}`, "workspace", argv);
      return { code: result.exitCode, stdout: result.stdout };
    };
    const results = await runContractConformance(placed, { spec: contractSpec, exec, timeoutMs: 300_000, log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  }, 600_000);

  it("meets the environment contract restricted, as an assigned uid with no passwd entry", async () => {
    // As OpenShift's restricted SCC or PSA restricted run it: no root anywhere, uid 1000 unknown to the image.
    const placed = inProcessClient(kubernetesProvider({ config: { ...config, region: "eu-de", architectures: ["amd64"], restricted: true, runAsUser: 1000 }, client: kube }));
    const contractSpec = resolveSpec({ defaults: { image, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" } } }).spec;
    const exec = async (envId: string, argv: string[]) => {
      const result = await kube.exec(namespace, `hangar-${envId}`, "workspace", argv);
      return { code: result.exitCode, stdout: result.stdout };
    };
    const results = await runContractConformance(placed, { spec: contractSpec, exec, user: { uid: 1000 }, timeoutMs: 300_000, log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  }, 600_000);

  it("starts control alone restricted, as uid 1000, and skips sshd with the reason", async () => {
    const restricted = inProcessClient(kubernetesProvider({ config: { ...config, restricted: true, runAsUser: 1000 }, client: kube }));
    expect((await restricted.call("capabilities", {})).root).toBe(false);
    const created = await Promise.all(
      [[], [{ name: "sshd" }]].map((runtimes, i) => restricted.call("create", { requestId: `control-only-${i}-${Date.now()}`, owner: "e2e", spec: spec(undefined, false), specHash: "h", runtimes })),
    );
    try {
      const ready = await Promise.all(
        created.map(async ({ envId }) => {
          for (let i = 0; i < 150; i++) {
            const status = await restricted.call("status", { envId });
            if (status.state === "ready" || status.state === "failed") return status;
            await new Promise((r) => setTimeout(r, 2000));
          }
          throw new Error(`${envId} did not become ready`);
        }),
      );
      const [bare, withSshd] = ready;
      expect(bare).toMatchObject({ state: "ready", running: [{ name: "control", kind: "ws", healthy: true }] });
      expect(bare!.skipped).toBeUndefined();
      expect(withSshd).toMatchObject({ state: "ready", running: [{ name: "control", healthy: true }], skipped: [{ name: "sshd", reason: "it needs root, and this environment's entrypoint runs as uid 1000" }] });
      // The provider gives the gateway control's endpoint (the broker's connect lists none of it).
      expect((await restricted.call("connect", { envId: created[0]!.envId })).endpoints.map((e) => e.runtime)).toEqual(["control"]);
      const uid = await kube.exec(namespace, `hangar-${created[0]!.envId}`, "workspace", ["/bin/sh", "-c", "id -u"]);
      expect(uid.stdout.trim()).toBe("1000");
    } finally {
      await Promise.all(created.map(({ envId }) => restricted.call("delete", { envId }).catch(() => undefined)));
    }
  }, 600_000);

  /** A namespace the provider is admin of (and nothing else), shared with a team's own objects. */
  const fixed = process.env.HANGAR_K8S_REAL_FIXED_NAMESPACE;
  it.if(!!fixed)("zones: apps deployed through Hangar, read-and-debug credentials, and release removes exactly the apps", async () => {
    const zoneConfig = {
      ...config,
      zones: { fixedNamespaces: [fixed!], apiServer: "https://127.0.0.1:6443", apiServerCa: process.env.HANGAR_K8S_REAL_CA!, apiServerEgress: [{ cidr: "10.0.0.0/8", ports: [6443] }] },
    };
    const zones = inProcessClient(kubernetesProvider({ config: zoneConfig, client: kube }));
    const size = { cpus: 1, memory: "512mb" };
    // The provider may create the debug Role at all: Kubernetes refuses a Role granting more than its creator holds.
    await zones.call("zoneCreate", { zoneId: "z-real01", envId: "env-real", owner: "e2e", kind: "namespace", target: { mode: "fixed", namespace: fixed! }, size });
    const app = `
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers:
        - name: web
          image: mirror.gcr.io/library/busybox:1.37
          command: ["sh", "-c", "mkdir -p /w && echo zone-ok > /w/index.html && httpd -f -p 8080 -h /w"]
---
apiVersion: v1
kind: Service
metadata: { name: web }
spec: { selector: { app: web }, ports: [{ port: 8080 }] }
`;
    await zones.call("zoneDeploy", { zoneId: "z-real01", app: "site", manifest: app });
    let state = "";
    for (let i = 0; i < 60 && state !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      state = (await zones.call("zoneApps", { zoneId: "z-real01" })).items[0]!.state;
    }
    expect(state).toBe("ready");
    const logs = await zones.call("zoneLogs", { zoneId: "z-real01", app: "site", tail: 20 });
    expect(logs.sources.length).toBeGreaterThanOrEqual(1);

    // The zone's own kubeconfig: it can look and exec, not write.
    const credentials = await zones.call("zoneCredentials", { zoneId: "z-real01" });
    if (credentials.kind !== "kubeconfig") throw new Error("expected a kubeconfig");
    const dir = mkdtempSync(join(tmpdir(), "hangar-zone-kube-"));
    writeFileSync(join(dir, "config"), credentials.kubeconfig);
    const can = (...args: string[]) => {
      try {
        return execFileSync("kubectl", ["--kubeconfig", join(dir, "config"), "auth", "can-i", ...args], { encoding: "utf8" }).trim();
      } catch (error) {
        return String((error as { stdout?: string }).stdout ?? "").trim();
      }
    };
    expect(can("list", "pods")).toBe("yes");
    expect(can("create", "pods", "--subresource=exec")).toBe("yes");
    expect(can("create", "deployments")).toBe("no");
    expect(can("delete", "configmaps")).toBe("no");
    expect(can("list", "pods", "-n", "kube-system")).toBe("no");
    const pod = execFileSync("kubectl", ["--kubeconfig", join(dir, "config"), "get", "pods", "-l", "hangar.dev/app=site", "-o", "jsonpath={.items[0].metadata.name}"], { encoding: "utf8" });
    expect(execFileSync("kubectl", ["--kubeconfig", join(dir, "config"), "exec", pod, "--", "cat", "/w/index.html"], { encoding: "utf8" }).trim()).toBe("zone-ok");

    // Released: the app's objects are gone, the team's own objects are not.
    expect(await zones.call("zoneDelete", { zoneId: "z-real01" })).toEqual({ state: "deleted", removed: ["site"] });
    expect(await kube.request("GET", `/apis/apps/v1/namespaces/${fixed}/deployments/web`, undefined, { allow404: true })).toBeUndefined();
    expect(await kube.request("GET", `/api/v1/namespaces/${fixed}/services/web`, undefined, { allow404: true })).toBeUndefined();
    expect(await kube.request("GET", `/api/v1/namespaces/${fixed}/configmaps/teams-own`, undefined, { allow404: true })).toBeDefined();
    expect(await kube.request("GET", `/apis/rbac.authorization.k8s.io/v1/namespaces/${fixed}/roles/hangar-zone-z-real01`, undefined, { allow404: true })).toBeUndefined();
  }, 300_000);

  /**
   * Dynamic zones: a namespace of the zone's own, made by a provider that may create namespaces (cluster
   * admin, or a ClusterRole for namespaces). For an environment that runs somewhere else (SSH, Docker), so
   * the zone is reached through the API server from outside the cluster.
   */
  const admin = process.env.HANGAR_K8S_REAL_ADMIN_KUBECONFIG;
  it.if(!!admin)("dynamic zones: a namespace of its own, isolated, reached from outside the cluster, and deleted whole", async () => {
    const adminKube = kubeClient(() => loadKubeAuth({ kubeconfig: admin! }));
    const zoneConfig = {
      ...config,
      kubeconfig: admin,
      zones: { dynamic: "namespace" as const, namespacePrefix: "hz-", apiServer: "https://127.0.0.1:6443", apiServerCa: process.env.HANGAR_K8S_REAL_CA!, containerDefaults: { cpu: "100m", memory: "64Mi" } },
    };
    const zones = inProcessClient(kubernetesProvider({ config: zoneConfig, client: adminKube }));
    const zoneId = `z-dyn${Date.now().toString(36)}`;
    const created = await zones.call("zoneCreate", { zoneId, envId: "env-elsewhere", owner: "e2e", kind: "namespace", target: { mode: "dynamic" }, size: { cpus: 1, memory: "512mb", pods: 4 }, options: {}, env: { local: false } });
    const ns = created.handle;
    try {
      expect(ns).toMatch(/^hz-/);
      const nsObject = await adminKube.request("GET", `/api/v1/namespaces/${ns}`);
      expect(nsObject.metadata.labels).toMatchObject({ "hangar.dev/zone": zoneId, "pod-security.kubernetes.io/enforce": "baseline" });
      const quota = await adminKube.request("GET", `/api/v1/namespaces/${ns}/resourcequotas/hangar-zone-${zoneId}`);
      expect((quota as unknown as { spec: { hard: Record<string, string> } }).spec.hard).toMatchObject({ "limits.cpu": "1", pods: "4" });
      // The environment runs elsewhere: no egress policy for a pod that is not in this cluster.
      const envPolicies = ((await adminKube.request("GET", `${paths.networkPolicies(namespace)}?labelSelector=hangar.dev%2Fzone%3D${zoneId}`)).items ?? []);
      expect(envPolicies).toEqual([]);

      // No resources set: the LimitRange gives defaults, so the quota admits it.
      const app = `
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers:
        - name: web
          image: mirror.gcr.io/library/busybox:1.37
          command: ["sh", "-c", "mkdir -p /w && echo dynamic-ok > /w/index.html && httpd -f -p 8080 -h /w"]
          resources: { limits: { cpu: 200m, memory: 64Mi } }
---
apiVersion: v1
kind: Service
metadata: { name: web }
spec: { selector: { app: web }, ports: [{ port: 8080 }] }
`;
      await zones.call("zoneDeploy", { zoneId, app: "site", manifest: app });
      let state = "";
      for (let i = 0; i < 60 && state !== "ready"; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        state = (await zones.call("zoneApps", { zoneId })).items[0]!.state;
      }
      expect(state).toBe("ready");
      // Over the zone's size is refused by Hangar before the cluster sees it.
      await expect(zones.call("zoneDeploy", { zoneId, app: "big", manifest: app.replace("cpu: 200m", "cpu: 2").replaceAll("name: web", "name: big").replace("app: web }", "app: big }") })).rejects.toMatchObject({ code: "quota_exceeded" });

      // From outside the cluster, as an SSH or Docker environment would: the zone's kubeconfig, through the API server.
      const credentials = await zones.call("zoneCredentials", { zoneId });
      if (credentials.kind !== "kubeconfig") throw new Error("expected a kubeconfig");
      const dir = mkdtempSync(join(tmpdir(), "hangar-dyn-"));
      writeFileSync(join(dir, "config"), credentials.kubeconfig);
      const kubectl = (...args: string[]) => execFileSync("kubectl", ["--kubeconfig", join(dir, "config"), ...args], { encoding: "utf8" }).trim();
      expect(kubectl("config", "view", "--minify", "-o", "jsonpath={.contexts[0].context.namespace}")).toBe(ns);
      const pod = kubectl("get", "pods", "-l", "hangar.dev/app=site", "-o", "jsonpath={.items[0].metadata.name}");
      expect(kubectl("exec", pod, "--", "cat", "/w/index.html")).toBe("dynamic-ok");
      expect(() => kubectl("get", "pods", "-n", namespace)).toThrow();

      // Isolated: a pod elsewhere in the cluster cannot reach the zone's service; the zone's own pods can.
      const probe = (from: string) =>
        execFileSync("kubectl", ["--kubeconfig", admin!, "-n", from, "run", `probe-${Date.now().toString(36)}`, "--rm", "-i", "--restart=Never", "--image=mirror.gcr.io/library/busybox:1.37", "--", "sh", "-c", `wget -q -T 5 -O - http://web.${ns}.svc:8080/ || echo refused`], { encoding: "utf8" });
      expect(probe("default")).toContain("refused");
      expect(probe(ns)).toContain("dynamic-ok");
    } finally {
      expect(await zones.call("zoneDelete", { zoneId })).toMatchObject({ state: "deleted" });
    }
    // Deleted whole: the namespace goes, and everything in it.
    let gone = false;
    for (let i = 0; i < 60 && !gone; i++) {
      gone = (await adminKube.request("GET", `/api/v1/namespaces/${ns}`, undefined, { allow404: true })) === undefined;
      if (!gone) await new Promise((r) => setTimeout(r, 2000));
    }
    expect(gone).toBe(true);
  }, 300_000);
});
