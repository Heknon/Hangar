import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance } from "@hangar/provider-kit";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, loadKubeAuth } from "./kube.ts";
import { paths } from "./manifests.ts";

/**
 * The provider against a real cluster, with the real bundle (`node packages/bundle/src/build.ts --image`,
 * loaded into the cluster as hangar-bundle:dev), as an identity that is admin of one namespace only:
 *   HANGAR_K8S_REAL_KUBECONFIG=… HANGAR_K8S_REAL_NAMESPACE=hangar-test vitest run providers/kubernetes/src/real-cluster.test.ts
 */
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const image = process.env.HANGAR_K8S_REAL_IMAGE ?? "mirror.gcr.io/library/debian:bookworm-slim";

const config = {
  kubeconfig,
  namespace,
  bundleImage: "hangar-bundle:dev",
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

  it("passes conformance on the cold path", { timeout: 600_000 }, async () => {
    const results = await runConformance(client, { spec: spec(), runtimes: [{ name: "echo" }], timeoutMs: 300_000, log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    // Deleting an environment deletes its disk: the PVC goes once its pod has (pvc-protection).
    const disks = async () => ((await kube.request("GET", `${paths.pvcs(namespace)}`)).items ?? []).filter((p) => p.metadata.labels?.["hangar.dev/role"] === "disk").map((p) => p.metadata.name);
    for (let i = 0; i < 30 && (await disks()).length; i++) await new Promise((r) => setTimeout(r, 2000));
    expect(await disks()).toEqual([]);
  });

  it("passes conformance on the warm path", { timeout: 600_000 }, async () => {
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
  });

  /** A namespace the provider is admin of (and nothing else), shared with a team's own objects. */
  const fixed = process.env.HANGAR_K8S_REAL_FIXED_NAMESPACE;
  it.runIf(!!fixed)("zones: apps deployed through Hangar, read-and-debug credentials, and release removes exactly the apps", { timeout: 300_000 }, async () => {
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
  });
});
