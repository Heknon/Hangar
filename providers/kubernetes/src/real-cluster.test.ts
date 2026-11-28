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
});
