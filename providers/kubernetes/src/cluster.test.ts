import { describe, expect, it } from "vitest";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance } from "@hangar/provider-kit";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, loadKubeAuth } from "./kube.ts";
import { paths } from "./manifests.ts";

/**
 * Against a real cluster, with credentials that are admin of one namespace and nothing more:
 *   HANGAR_K8S_E2E_KUBECONFIG=… vitest run providers/kubernetes/src/cluster.test.ts
 * By default this checks that the API server (schemas, admission) accepts every object the
 * provider writes. HANGAR_K8S_E2E=full also runs conformance; build test/fake-bundle first and load
 * it into the cluster as hangar-test-k8s-bundle:dev.
 */
const kubeconfig = process.env.HANGAR_K8S_E2E_KUBECONFIG;
const full = process.env.HANGAR_K8S_E2E === "full";
const namespace = process.env.HANGAR_K8S_E2E_NAMESPACE ?? "hangar-test-k8s";

const config = {
  kubeconfig,
  namespace,
  bundleImage: process.env.HANGAR_K8S_E2E_BUNDLE ?? "hangar-test-k8s-bundle:dev",
  bundleImagePullPolicy: "IfNotPresent" as const,
  networkProfiles: { open: { egress: ["0.0.0.0/0"] } },
  defaultNetworkProfile: "open",
  gateway: { podSelector: { "hangar.dev/managed": "true" } },
  warmPools: { warm: { replicas: 1 } },
};
const spec = (template?: string) =>
  resolveSpec({
    defaults: { image: "mirror.gcr.io/library/busybox:1.37", hostRequirements: { cpus: 0.5, memory: "256mb", storage: "1gb" }, customizations: { hangar: { lifecycle: { persistent: true } } } },
    ...(template ? { template: { name: template, spec: {} } } : {}),
  }).spec;

describe.skipIf(!kubeconfig)("real cluster", () => {
  const kube = kubeClient(() => loadKubeAuth({ kubeconfig: kubeconfig! }));
  const client = inProcessClient(kubernetesProvider({ config, client: kube }));

  it.skipIf(full)("the API server accepts every object, cold and warm", async () => {
    for (const template of [undefined, "warm"]) {
      const { envId } = await client.call("create", { requestId: `schema-${template ?? "cold"}-${Date.now()}`, owner: "e2e", spec: spec(template), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { s: "v" } });
      const status = await client.call("status", { envId });
      expect(["pending", "provisioning"]).toContain(status.state);
      expect(status.owner).toBe("e2e");
      expect((await client.call("list", { owner: "e2e" })).items.map((i) => i.envId)).toContain(envId);
      if (template) {
        const pool = await kube.request("GET", `${paths.pods(namespace)}?labelSelector=hangar.dev%2Frole%3Dpool`);
        expect(pool.items?.length).toBeGreaterThan(0);
      } else {
        await client.call("pause", { envId });
        await client.call("resume", { envId, secrets: { s: "w" } });
      }
      await client.call("delete", { envId });
    }
    // Warm pods, their disks and the pool's policy are the provider's to keep; tests clean them up.
    for (const kind of [paths.pods(namespace), paths.pvcs(namespace), paths.networkPolicies(namespace)]) {
      for (const item of (await kube.request("GET", `${kind}?labelSelector=hangar.dev%2Frole%3Dpool`)).items ?? []) await kube.request("DELETE", `${kind}/${item.metadata.name}`);
    }
    for (const item of (await kube.request("GET", `${paths.pvcs(namespace)}?labelSelector=hangar.dev%2Fpool`)).items ?? []) await kube.request("DELETE", `${paths.pvcs(namespace)}/${item.metadata.name}`);
  });

  it.runIf(full)("passes conformance", { timeout: 600_000 }, async () => {
    const results = await runConformance(client, { spec: spec(), runtimes: [{ name: "t3-server" }], timeoutMs: 300_000, log: console.log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });
});
