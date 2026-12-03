import { afterAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type EnvironmentCostDetail, type Snapshot, type Template, type Zone } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { kubeClient, kubernetesProvider, loadKubeAuth } from "@hangar/provider-kubernetes";
import { startBroker, type RunningBroker } from "./server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, TOKENS } from "./testkit.ts";
import { assertFreshBundleImage } from "../../../packages/bundle/src/source.ts";

/**
 * Everything together on a real cluster: the broker, the kubernetes provider as a namespace-only admin,
 * and the real bundle in the pods. Snapshots on stop and resume after delete; zones driven from inside an
 * environment with hangar zone; cost from the operator's rate card, its ledger following the states. Needs a cluster whose pods reach this machine at HANGAR_E2E_NODE_IP:
 *   HANGAR_K8S_REAL_KUBECONFIG=… HANGAR_E2E_NODE_IP=192.0.2.2 HANGAR_K8S_REAL_FIXED_NAMESPACE=team-perf \
 *   HANGAR_K8S_REAL_CA="$(cat ca.pem)" bun test apps/broker/src/real-cluster.e2e.test.ts
 * HANGAR_TEST_BUNDLE_IMAGE names another bundle image than hangar-bundle:dev, so a branch can test its own.
 */
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const nodeIp = process.env.HANGAR_E2E_NODE_IP;
const fixed = process.env.HANGAR_K8S_REAL_FIXED_NAMESPACE ?? "team-perf";
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const bundleImage = process.env.HANGAR_TEST_BUNDLE_IMAGE ?? "hangar-bundle:dev";
const PORT = 18765;

describe.skipIf(!kubeconfig || !nodeIp)("the whole system on a real cluster", () => {
  let broker: RunningBroker | undefined;
  afterAll(() => broker?.close());
  const kube = kubeClient(() => loadKubeAuth({ kubeconfig: kubeconfig! }));
  const sh = async (envId: string, script: string) => {
    const pods = await kube.request("GET", `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`hangar.dev/env-id=${envId}`)}`);
    const pod = pods.items?.find((p) => !p.metadata.deletionTimestamp);
    if (!pod) throw new Error(`no pod for ${envId}`);
    return kube.exec(namespace, pod.metadata.name, "workspace", ["/bin/sh", "-c", script]);
  };
  const until = async <T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 240_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await fn().catch(() => undefined);
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  };

  it("snapshots on stop, resumes a deleted environment, and an agent deploys into a zone it requested", async () => {
    await assertFreshBundleImage(bundleImage);
    const provider = kubernetesProvider({
      config: {
        kubeconfig,
        namespace,
        bundleImage,
        networkProfiles: { open: { egress: ["0.0.0.0/0"] } },
        defaultNetworkProfile: "open",
        gateway: { podSelector: { "app.kubernetes.io/name": "hangar-gateway" } },
        brokerEgress: [{ cidr: `${nodeIp}/32`, ports: [PORT] }],
        zones: { fixedNamespaces: [fixed], apiServer: "https://kubernetes.default.svc", apiServerCa: process.env.HANGAR_K8S_REAL_CA!, apiServerEgress: [{ cidr: "10.0.0.0/8", ports: [443, 6443] }, { cidr: `${nodeIp}/32`, ports: [6443] }] },
      },
      client: kube,
    });
    const policy = Policy.parse({
      ...testPolicy({ running: 4, total: 10 }),
      images: { allow: ["**"] },
      networkProfiles: { open: { egress: ["**"], default: true } },
      snapshots: { enabled: true, interval: "30m", retention: "7d", keep: 3, maxSize: "64mb" },
      zones: { rules: [{ name: "e2e", match: { templates: ["perf"] }, targets: [{ mode: "fixed", namespace: fixed, quota: { cpus: 2, memory: "2gb" } }] }] },
      cost: { ratecards: [{ providers: ["k8s"], name: "Platform chargeback", cpuHourly: 0.03, memoryGbHourly: 0.004, diskGbMonthly: 0.1 }] },
    });
    const templates = new Map<string, Template>([
      [
        "perf",
        {
          name: "perf",
          spec: {
            image: "mirror.gcr.io/library/debian:bookworm-slim",
            hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" },
            customizations: { hangar: { state: ["~/notes"], zones: { kinds: ["namespace"], max: { cpus: 2, memory: "2gb", count: 1 } } } },
          },
        },
      ],
    ]);
    broker = await startBroker(
      testConfig(tempDir(), { listen: { host: "0.0.0.0", port: PORT }, publicUrl: `http://${nodeIp}:${PORT}`, environmentBrokerUrl: `http://${nodeIp}:${PORT}` }),
      { db: testDb(), providers: { k8s: inProcessClient(provider) }, policy, templates, eventPollMs: 200, reaper: false },
    );
    const alice = api(broker.url, TOKENS.alice);

    // An environment with a note in its declared state, and uncommitted work would come along too.
    const env = (await alice<Environment>("POST", "/v1/environments", { template: "perf", runtimes: ["echo"] })).body;
    expect(env.envId).toBeDefined();
    await until("ready", async () => ((await alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.state === "ready" ? true : undefined));
    expect((await sh(env.envId, "mkdir -p ~/notes && echo 'remember the cache key' > ~/notes/todo.txt && cat ~/notes/todo.txt")).stdout.trim()).toBe("remember the cache key");
    // Priced by the rate card (the kubernetes provider has no estimate verb): 0.5 CPU, 512 MB and a 1 GB disk.
    const priced = (await alice<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(priced.cost).toMatchObject({ currency: "USD", pricingSource: "ratecard", label: "Platform chargeback" });
    expect(priced.cost!.hourly).toBeCloseTo(0.5 * 0.03 + 0.512 * 0.004 + 0.1 / 730, 4);

    // The agent, from inside the environment: a zone, an app deployed through Hangar, reached from the environment.
    const zone = JSON.parse((await sh(env.envId, "/opt/hangar/bin/hangar zone request --cpus 1 --memory 512mb --namespace " + fixed + " --reason 'e2e load test'")).stdout) as Zone;
    expect(zone).toMatchObject({ state: "ready", kind: "namespace", handle: fixed });
    const manifest = `apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec: { containers: [{ name: web, image: mirror.gcr.io/library/busybox:1.37, command: ["sh", "-c", "mkdir -p /w && echo zone-ok > /w/index.html && httpd -f -p 8080 -h /w"] }] }
---
apiVersion: v1
kind: Service
metadata: { name: web }
spec: { selector: { app: web }, ports: [{ port: 8080 }] }
`;
    const deployed = await sh(env.envId, `cat <<'EOF' | /opt/hangar/bin/hangar zone deploy ${zone.zoneId} site --file -\n${manifest}EOF`);
    expect(deployed.exitCode).toBe(0);
    await until("the app ready", async () => {
      const apps = JSON.parse((await sh(env.envId, `/opt/hangar/bin/hangar zone apps ${zone.zoneId}`)).stdout) as { state: string }[];
      return apps[0]?.state === "ready" ? true : undefined;
    });
    const reached = await until("the environment reaching the zone's service", async () => {
      // A GET with bash alone: the image has no HTTP client, and the bundle carries no runtime to script one.
      const host = `web.${fixed}.svc.cluster.local`;
      const r = await sh(env.envId, `bash -c 'exec 3<>/dev/tcp/${host}/8080 && printf "GET / HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n" >&3 && tail -n 1 <&3'`);
      return r.stdout.trim() === "zone-ok" ? r.stdout.trim() : undefined;
    }, 60_000);
    expect(reached).toBe("zone-ok");

    // Stop: the bundle snapshots on the way down.
    await alice("POST", `/v1/environments/${env.envId}:pause`);
    const snapshots = await until("a stop snapshot", async () => {
      const items = (await alice<{ items: Snapshot[] }>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items;
      return items.some((s) => s.reason === "pause") ? items : undefined;
    }, 120_000);
    expect(snapshots[0]).toMatchObject({ reason: "pause", owner: "alice" });
    // The ledger followed it: running (pausing too, while the pod still runs), then paused at storage only;
    // so far is the sum of the intervals.
    await until("paused", async () => ((await alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.state === "paused" ? true : undefined), 120_000);
    const ledger = (await alice<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body;
    expect(ledger.intervals.some((i) => i.state === "ready" && i.computeRate > 0)).toBe(true);
    expect(ledger.intervals[0], JSON.stringify(ledger.intervals)).toMatchObject({ state: "paused", level: "stop", computeRate: 0, diskGb: 1 });
    expect(ledger.soFar).toBeCloseTo(ledger.intervals.reduce((sum, i) => sum + i.amount, 0), 6);

    // Delete: the zone goes first, with exactly its app; the team's own objects stay.
    await alice("DELETE", `/v1/environments/${env.envId}`);
    expect((await alice<{ items: Zone[] }>("GET", `/v1/environments/${env.envId}/zones`)).body.items[0]).toMatchObject({ state: "released" });
    expect(await kube.request("GET", `/apis/apps/v1/namespaces/${fixed}/deployments/web`, undefined, { allow404: true })).toBeUndefined();

    // Resume, a fresh disk: the note is back.
    const resumed = (await alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {})).body;
    expect(resumed.envId).not.toBe(env.envId);
    await until("the resumed environment ready", async () => ((await alice<Environment>("GET", `/v1/environments/${resumed.envId}`)).body.state === "ready" ? true : undefined));
    expect((await sh(resumed.envId, "cat ~/notes/todo.txt")).stdout.trim()).toBe("remember the cache key");
    const restoreLog = (await sh(resumed.envId, "cat /run/hangar/logs/restore.log")).stdout;
    expect(restoreLog).toContain("restored ~/notes");
    await alice("DELETE", `/v1/environments/${resumed.envId}`);
  }, 900_000);
});
