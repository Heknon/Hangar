/**
 * `pnpm --filter @hangar/web dev:real`: the real broker (embedded Postgres, the memory provider, and with
 * HANGAR_DEV_KUBECONFIG a real cluster too) behind Vite, seeded with environments, zones, apps, approvals
 * and snapshots. Sign in as alice, bob (an approver) or root (admin); the password is `hangar`.
 */
import { createServer } from "vite";
import { Policy, type Template, type VerbRequest } from "@hangar/protocol";
import { inProcessClient, type ProviderClient } from "../../../packages/provider-kit/src/index.ts";
import { memoryProvider } from "../../../providers/memory/src/index.ts";
import { kubernetesProvider } from "../../../providers/kubernetes/src/index.ts";
import { dockerProvider } from "../../../providers/docker/src/index.ts";
import { deviceLabZones, fakeLab } from "../../../providers/device-lab/src/index.ts";
import { startBroker } from "../../broker/src/server.ts";
import { tempDir, testConfig, testDb, testPolicy } from "../../broker/src/testkit.ts";

const port = Number(process.env.BROKER_PORT ?? 8788);
const tokens = new Map<string, string>();
const capture = (inner: ProviderClient): ProviderClient => ({
  description: inner.description,
  async call(verb, request) {
    const response = await inner.call(verb, request);
    if (verb === "create") tokens.set((response as { envId: string }).envId, (request as VerbRequest<"create">).hangar?.token ?? "");
    if (verb === "start" && (request as VerbRequest<"start">).hangar) tokens.set((request as VerbRequest<"start">).envId, (request as VerbRequest<"start">).hangar!.token);
    return response;
  },
});

const providers: Record<string, ProviderClient> = { local: capture(inProcessClient(memoryProvider({ readyAfterMs: 1500 }))) };
if (process.env.HANGAR_DEV_KUBECONFIG) {
  providers.k3s = capture(
    inProcessClient(
      kubernetesProvider({
        config: {
          kubeconfig: process.env.HANGAR_DEV_KUBECONFIG,
          namespace: process.env.HANGAR_DEV_NAMESPACE ?? "hangar-test",
          bundleImage: "hangar-bundle:dev",
          networkProfiles: { open: { egress: ["0.0.0.0/0"] } },
          defaultNetworkProfile: "open",
          gateway: { podSelector: { "app.kubernetes.io/name": "hangar-gateway" } },
        },
      }),
    ),
  );
}

// With HANGAR_DEV_DOCKER=1, a real Docker provider too: real environments and real compose zones.
if (process.env.HANGAR_DEV_DOCKER) {
  providers.docker = capture(inProcessClient(dockerProvider({ namePrefix: "hangar-dev", bundleImage: "hangar-bundle:dev", networks: { restricted: "bridge" } }, { log: () => {} })));
}

const policy = Policy.parse({
  ...testPolicy({ running: 6, total: 20 }),
  images: { allow: ["**"] },
  snapshots: { enabled: true, interval: "30m", retention: "30d", keep: 3, maxSize: "256mb" },
  storage: { "user-home": { scope: "user", size: "5gb" }, "team-cache": { scope: "template", size: "200gb", access: "shared" } },
  zones: {
    approvers: ["bob"],
    rules: [
      {
        name: "perf-testing",
        match: { templates: ["perf"] },
        targets: [{ mode: "dynamic", maxPerEnv: 2, quota: { cpus: 4, memory: "8gb" } }, { mode: "fixed", namespace: "team-perf" }],
        budget: { cpus: 24 },
        maxLifetime: "24h",
      },
      {
        name: "mobile",
        match: { templates: ["mobile"] },
        targets: [{ mode: "dynamic", kinds: ["android-device", "vm"], provider: "lab", quota: { units: { devices: 2, vms: 1 } } }],
        budget: { units: { devices: 6 } },
        maxLifetime: "8h",
      },
    ],
  },
});
const templates = new Map<string, Template>([
  ["default", { name: "default", description: "Debian with git", spec: { image: "registry.internal/base:1", customizations: { hangar: { lifecycle: { idleTimeout: "2h" } } } } }],
  [
    "perf",
    {
      name: "perf",
      description: "Can deploy and load-test in zones",
      spec: { image: "registry.internal/base:1", customizations: { hangar: { agents: ["claude-code"], zones: { kinds: ["namespace", "compose"], max: { cpus: 16, memory: "32gb", count: 2 } } } } },
    },
  ],
  [
    "mobile",
    {
      name: "mobile",
      description: "Android app work, with phones and VMs from the lab",
      spec: { image: "registry.internal/android:1", customizations: { hangar: { agents: ["claude-code"], zones: { kinds: ["android-device", "vm"], max: { units: { devices: 4, vms: 2 }, count: 3 } } } } },
    },
  ],
]);

// Environments reach the broker from their containers: Docker's bridge gateway, when Docker is in play.
const envBroker = process.env.HANGAR_DEV_DOCKER ? `http://172.17.0.1:${port}` : `http://127.0.0.1:${port}`;
const config = testConfig(tempDir(), { listen: { host: process.env.HANGAR_DEV_DOCKER ? "0.0.0.0" : "127.0.0.1", port }, publicUrl: `http://127.0.0.1:${port}`, environmentBrokerUrl: envBroker, providers: Object.fromEntries(Object.keys(providers).map((name) => [name, { cli: ["unused"] }])) });
const passwordBackend = {
  async verify(username: string, password: string) {
    if (password !== "hangar" || !["alice", "bob", "root"].includes(username)) throw Object.assign(new Error("invalid username or password"), { code: "unauthorized" });
    return { id: username, name: username[0]!.toUpperCase() + username.slice(1), email: `${username}@example.test`, admin: username === "root" };
  },
};
let now = Date.now();
// A zone plugin: phones and VMs from a pretend lab, for any environment.
const zoneProviders = { lab: inProcessClient(deviceLabZones(fakeLab({ readyAfterMs: 0 }), { name: "sahara" })) };
const broker = await startBroker(config, { db: testDb(), providers, zoneProviders, policy, templates, passwordBackend: passwordBackend as never, eventPollMs: 500, reaper: false, now: () => now });
console.log(`real broker on http://127.0.0.1:${port} (alice, bob or root; password hangar)`);

// ---- seed ----
const alice = { id: "alice", admin: false, via: "token" } as never;
const b = broker.broker;
const ready = async (envId: string) => {
  for (let i = 0; i < 40; i++) {
    if ((await b.get(alice, envId)).state === "ready") return;
    await new Promise((r) => setTimeout(r, 200));
  }
};
const archive = Buffer.from("seeded snapshot");
const perf = await b.create(alice, { requestId: "seed-perf", template: "perf", repo: { url: "https://gitlab.internal/acme/checkout.git", ref: "main" }, useRepoConfig: false, runtimes: ["t3-server"], labels: { task: "cache-rewrite" } });
const docs = await b.create(alice, { requestId: "seed-docs", template: "default", repo: { url: "https://gitlab.internal/acme/docs.git" }, useRepoConfig: false, runtimes: ["t3-server"] });
const old = await b.create(alice, { requestId: "seed-old", template: "default", repo: { url: "https://gitlab.internal/acme/billing.git" }, useRepoConfig: false, runtimes: ["t3-server"] });
await Promise.all([ready(perf.envId), ready(docs.envId), ready(old.envId)]);
const row = (envId: string) => b.store.getEnv(envId).then((r) => r!);
const zone1 = await b.zones.request(await row(perf.envId), { size: { cpus: 4, memory: "8gb" }, reason: "Load-test the new cache at 200 rps", kind: "namespace" });
await b.zones.deploy(await row(perf.envId), zone1.zoneId, { app: "checkout-api", manifest: "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: checkout-api }\n---\napiVersion: v1\nkind: Service\nmetadata: { name: checkout-api }\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: checkout-config }\n" }, "alice");
await b.zones.deploy(await row(perf.envId), zone1.zoneId, { app: "loadgen", manifest: "apiVersion: batch/v1\nkind: Job\nmetadata: { name: k6-200rps }\n" }, "alice");
await b.zones.request(await row(perf.envId), { size: { cpus: 12, memory: "16gb" }, reason: "Soak test overnight against a production-sized dataset", kind: "namespace", duration: "30h" });
now = Date.now() - 3 * 24 * 60 * 60_000;
for (const [i, reason] of (["periodic", "periodic", "stop"] as const).entries()) {
  now += 60 * 60_000 * (i + 1);
  await b.snapshots.upload(`Bearer ${tokens.get(old.envId)}`, reason, Buffer.concat([archive, Buffer.alloc(40_000 * (i + 1))]));
}
now = Date.now();
// A zone at its lifetime checkpoint: open it by moving the broker's clock to just before it, then back.
const zone2 = await b.zones.request(await row(perf.envId), { size: { cpus: 2, memory: "2gb" }, reason: "Reproduce the 502s from the incident", kind: "namespace" });
await b.zones.deploy(await row(perf.envId), zone2.zoneId, { app: "repro", manifest: "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: gateway }\n" }, "alice");
{
  const respondBy = new Date(Date.now() + 8 * 60_000).toISOString();
  await b.store.updateZone(zone2.zoneId, { expiresAt: respondBy, state: "checkpoint", checkpoint: { respondBy, waitingFor: "agent" } });
}
if (providers.docker) {
  const dock = await b.create(alice, { requestId: "seed-docker", template: "perf", provider: "docker", labels: { task: "storefront-e2e" }, spec: { image: "mirror.gcr.io/library/buildpack-deps:bookworm-scm" } } as never);
  for (let i = 0; i < 90 && (await b.get(alice, dock.envId)).state !== "ready"; i++) await new Promise((r) => setTimeout(r, 1000));
  const zone3 = await b.zones.request(await row(dock.envId), { size: { cpus: 2, memory: "2gb" }, reason: "Run the storefront with its database for an end-to-end test" });
  await b.zones.deploy(await row(dock.envId), zone3.zoneId, {
    app: "storefront",
    manifest: "services:\n  web:\n    image: mirror.gcr.io/library/busybox:1.37\n    command: [sh, -c, 'mkdir -p /w && echo ok > /w/index.html && httpd -f -p 8080 -h /w']\n  db:\n    image: mirror.gcr.io/library/busybox:1.37\n    command: [sleep, '86400']\n",
  }, "alice");
}
// Phones from the lab plugin, and two VMs waiting for an approver (past the one granted without asking).
const mobile = await b.create(alice, { requestId: "seed-mobile", template: "mobile", repo: { url: "https://gitlab.internal/acme/android-app.git" }, useRepoConfig: false, runtimes: ["t3-server"], labels: { task: "checkout-ui-tests" } });
await ready(mobile.envId);
await b.zones.request(await row(mobile.envId), { kind: "android-device", size: { units: { devices: 2 } }, options: { android: "14", model: "pixel-8" }, reason: "Run the checkout UI tests on two phones" });
await b.zones.request(await row(mobile.envId), { kind: "vm", size: { units: { vms: 2 } }, options: { image: "ubuntu-24.04" }, reason: "Two backend VMs for the payment sandbox the app talks to" });
await b.stop(alice, docs.envId);
await b.delete(alice, old.envId);
now = Date.now();

process.env.HANGAR_BROKER_URL = `http://127.0.0.1:${port}`;
const vite = await createServer({ configFile: new URL("../vite.config.ts", import.meta.url).pathname, server: { port: Number(process.env.PORT ?? 5173), host: "127.0.0.1" } });
await vite.listen();
vite.printUrls();
process.on("SIGTERM", async () => {
  await vite.close();
  await broker.close();
  process.exit(0);
});
