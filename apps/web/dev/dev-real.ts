/**
 * `bun run --filter @hangar/web dev:real`: the real broker (embedded Postgres, the memory provider, with
 * HANGAR_DEV_KUBECONFIG a real cluster too, and with HANGAR_DEV_USER_PROVIDERS=1 users' own clusters) behind
 * Vite, seeded with environments, zones, apps, approvals and snapshots. Sign in as alice, bob (an approver)
 * or root (admin); the password is `hangar`. `local` and `eu-small` price from AWS's bundled sheet (Costs), with
 * a month of ledger and a budget past its 80% threshold; `us-arm` prices nothing. HANGAR_DEV_COSTS=empty seeds
 * no ledger history or budget (the Costs page's empty state). HANGAR_DEV_BILLING=beta or =paddle
 * runs it in cloud mode (dev/billing.ts). With HANGAR_DEV_HOSTED=1 it runs as the hosted service does (cloud
 * mode), its snapshots in a hosted store with a 500 kB quota, so the Storage page shows the quota bar.
 */
import { existsSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "vite";
import { Policy, type Template, type VerbRequest } from "@hangar/protocol";
import { inProcessClient, type ProviderClient } from "../../../packages/provider-kit/src/index.ts";
import { memoryProvider } from "../../../providers/memory/src/index.ts";
import { kubernetesProvider } from "../../../providers/kubernetes/src/index.ts";
import { dockerProvider } from "../../../providers/docker/src/index.ts";
import { startBroker } from "../../broker/src/server.ts";
import { filesystemStore } from "../../broker/src/broker/snapshot-store.ts";
import { tempDir, testConfig, testDb, testPolicy } from "../../broker/src/testkit.ts";
import { silentLogger } from "../../../packages/telemetry/src/index.ts";
import { billingConfig, seedBilling } from "./billing.ts";
import { linkIdentities } from "./link-identities.ts";

const port = Number(process.env.BROKER_PORT ?? 8788);
const tokens = new Map<string, string>();
/** Set once the broker is up: where a record-only environment's pause snapshot goes. */
let uploadPauseSnapshot: ((token: string) => Promise<unknown>) | undefined;
const capture = (inner: ProviderClient, records: boolean): ProviderClient => ({
  description: inner.description,
  async call(verb, request) {
    const response = await inner.call(verb, request);
    if (verb === "create") tokens.set((response as { envId: string }).envId, (request as VerbRequest<"create">).hangar?.token ?? "");
    if (verb === "resume" && (request as VerbRequest<"resume">).hangar) tokens.set((request as VerbRequest<"resume">).envId, (request as VerbRequest<"resume">).hangar!.token);
    // A memory environment has no bundle to take the snapshot a pause takes: upload one for it, as a
    // real one would on its way down, so archives finish here too.
    const token = verb === "pause" && records ? tokens.get((request as VerbRequest<"pause">).envId) : undefined;
    if (token && uploadPauseSnapshot) setTimeout(() => void uploadPauseSnapshot?.(token).catch(() => undefined), 300);
    return response;
  },
});

// Record-only providers in different places, so the spec check has a yes and a no to show. `local` copies
// disks (fork and disk snapshots); `eu-small` says it can, but its probe finds it cannot (revoked below), so a
// fork there falls back to light with the reasons; `us-arm` has light ones only.
const priced = { cloud: "aws", region: "eu-central-1" };
const small = memoryProvider({ readyAfterMs: 1500, regions: ["eu-de"], arch: ["amd64"], disk: { methods: ["volume-clone", "volume-snapshot"], snapshots: true }, pricing: priced });
small.revoke("fork.volume-clone", "storage class standard uses provisioner kubernetes.io/no-provisioner, which is not a CSI driver; cloning a disk needs one");
small.revoke("fork.volume-snapshot", "no VolumeSnapshotClass for this storage class's driver; ask the cluster's admins for one");
small.revoke("snapshots.disk", "no VolumeSnapshotClass for this storage class's driver; ask the cluster's admins for one");
const providers: Record<string, ProviderClient> = {
  local: capture(inProcessClient(memoryProvider({ readyAfterMs: 1500, regions: ["eu-de"], arch: ["amd64"], disk: { methods: ["volume-clone", "volume-snapshot"], snapshots: true }, pricing: priced })), true),
  "eu-small": capture(inProcessClient(small), true),
  // Its environments run as a regular user, as on restricted Kubernetes: sshd cannot start there.
  "us-arm": capture(inProcessClient(memoryProvider({ readyAfterMs: 1500, regions: ["us-east"], arch: ["arm64"], root: false })), true),
};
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
    false,
  );
}

// With HANGAR_DEV_DOCKER=1, a real Docker provider too: real environments and real compose zones.
if (process.env.HANGAR_DEV_DOCKER) {
  providers.docker = capture(inProcessClient(dockerProvider({ namePrefix: "hangar-dev", bundleImage: "hangar-bundle:dev", networks: { restricted: "bridge" } }, { logger: silentLogger })), false);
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
    ],
  },
});
const templates = new Map<string, Template>([
  ["arm-build", { name: "arm-build", description: "Builds arm64 images natively", spec: { image: "registry.internal/base:1", customizations: { hangar: { arch: "arm64", region: "us" } } } }],
  ["default", { name: "default", description: "Debian with git", spec: { image: "registry.internal/base:1", customizations: { hangar: { lifecycle: { idleTimeout: "2h" } } } } }],
  ["t3-code", { name: "t3-code", description: "Debian with T3 Code", spec: { image: "registry.internal/base:1", customizations: { hangar: { runtimes: ["t3-server"] } } } }],
  ["kiosk", { name: "kiosk", description: "VS Code only, set by the operator", spec: { image: "registry.internal/base:1", customizations: { hangar: { runtimes: ["code-server"], locked: ["runtimes"] } } } }],
  [
    "perf",
    {
      name: "perf",
      description: "Can deploy and load-test in zones",
      spec: { image: "registry.internal/base:1", customizations: { hangar: { agents: ["claude-code"], zones: { kinds: ["namespace", "compose"], max: { cpus: 16, memory: "32gb", count: 2 } } } } },
    },
  ],
]);

// Environments reach the broker from their containers: Docker's bridge gateway, when Docker is in play.
const envBroker = process.env.HANGAR_DEV_DOCKER ? `http://172.17.0.1:${port}` : `http://127.0.0.1:${port}`;
// The runtimes, with their sizes, of the bundle built here (bun packages/bundle/src/build.ts), when there is one.
const bundleManifest = new URL("../../../packages/bundle/dist/manifest.json", import.meta.url).pathname;
// Previews on hostnames of their own (gatewayHostSuffix), so share links can be made.
const config = testConfig(tempDir(), { ...(existsSync(bundleManifest) ? { bundleManifest } : {}), gatewayHostSuffix: "preview.hangar.test", listen: { host: process.env.HANGAR_DEV_DOCKER ? "0.0.0.0" : "127.0.0.1", port }, publicUrl: `http://127.0.0.1:${port}`, corsOrigins: ["*", `http://127.0.0.1:${process.env.PORT ?? 5173}`], environmentBrokerUrl: envBroker, providers: Object.fromEntries(Object.keys(providers).map((name) => [name, { cli: ["unused"] }])) });
// With HANGAR_DEV_USER_PROVIDERS=1, users can add their own clusters (Providers): a cluster's probe shows there.
// With HANGAR_DEV_BILLING=beta or =paddle, cloud mode: the free beta, or payments against the fake of Paddle's API.
const paddle = await billingConfig(config, port);
if (process.env.HANGAR_DEV_USER_PROVIDERS) config.userProviders = { ...config.userProviders, enabled: true, bundleImage: "hangar-bundle:dev" };
// Webhooks go to a receiver on this machine (below): one path takes them, the other answers 503.
config.webhooks = { ...config.webhooks, allowPrivate: ["127.0.0.1/32"] };
// With HANGAR_DEV_HOSTED=1, the hosted service's snapshot store: a quota of 500 kB, which the seeded snapshots pass 80% of.
const hosted = process.env.HANGAR_DEV_HOSTED ? { ...filesystemStore(tempDir()), kind: "hosted" } : undefined;
if (hosted) config.mode = "cloud";
const passwordBackend = {
  async verify(username: string, password: string) {
    if (password !== "hangar" || !["alice", "bob", "root"].includes(username)) throw Object.assign(new Error("invalid username or password"), { code: "unauthorized" });
    return { id: username, name: username[0]!.toUpperCase() + username.slice(1), email: `${username}@example.test`, admin: username === "root" };
  },
};
// The clock is the real one, except while the seed below backdates its snapshots.
let pinned: number | undefined;
// The reaper runs as it does in production, every 15 s: idle pauses, archive steps, expired zones.
const reaperConfig = { ...config, background: { ...config.background, reapSeconds: 15 } };
const broker = await startBroker(reaperConfig, { db: testDb(), providers, policy, templates, passwordBackend: passwordBackend as never, eventPollMs: 500, now: () => pinned ?? Date.now(), ...(hosted ? { hostedStore: hosted, hostedLimit: async () => 500_000 } : {}) });
uploadPauseSnapshot = (token) => broker.broker.snapshots.upload(`Bearer ${token}`, "pause", Buffer.from("a memory environment's disk"));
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
const perf = await b.create(alice, { requestId: "seed-perf", name: "checkout-cache", template: "perf", repo: { url: "https://gitlab.internal/acme/checkout.git", ref: "main" }, useRepoConfig: false, runtimes: ["t3-server"], labels: { task: "cache-rewrite" } });
const docs = await b.create(alice, { requestId: "seed-docs", name: "docs-site", template: "default", repo: { url: "https://gitlab.internal/acme/docs.git" }, useRepoConfig: false, runtimes: ["t3-server"] });
const old = await b.create(alice, { requestId: "seed-old", name: "billing", template: "default", repo: { url: "https://gitlab.internal/acme/billing.git" }, useRepoConfig: false, runtimes: ["t3-server"] });
await Promise.all([ready(perf.envId), ready(docs.envId), ready(old.envId)]);
const row = (envId: string) => b.store.getEnv(envId).then((r) => r!);
const zone1 = await b.zones.request(await row(perf.envId), { size: { cpus: 4, memory: "8gb" }, reason: "Load-test the new cache at 200 rps", kind: "namespace" });
await b.zones.deploy(await row(perf.envId), zone1.zoneId, { app: "checkout-api", manifest: "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: checkout-api }\n---\napiVersion: v1\nkind: Service\nmetadata: { name: checkout-api }\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: checkout-config }\n" }, "alice");
await b.zones.deploy(await row(perf.envId), zone1.zoneId, { app: "loadgen", manifest: "apiVersion: batch/v1\nkind: Job\nmetadata: { name: k6-200rps }\n" }, "alice");
await b.zones.request(await row(perf.envId), { size: { cpus: 12, memory: "16gb" }, reason: "Soak test overnight against a production-sized dataset", kind: "namespace", duration: "30h" });
pinned = Date.now() - 3 * 24 * 60 * 60_000;
for (const [i, reason] of (["periodic", "periodic", "pause"] as const).entries()) {
  pinned += 60 * 60_000 * (i + 1);
  await b.snapshots.upload(`Bearer ${tokens.get(old.envId)}`, reason, Buffer.concat([archive, Buffer.alloc(40_000 * (i + 1))]));
}
pinned = undefined;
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
// Ports: a dev server shared by link, an API kept private, and one from the template's forwardPorts.
await b.ports.expose(perf.envId, "alice", { port: 5173, visibility: "link" });
await b.ports.createLink(perf.envId, "alice", 5173, { expiresIn: "8h" });
await b.ports.expose(perf.envId, "alice", { port: 8080 });
await b.ports.exposeForwarded(perf.envId, "alice", [3000]);
await b.ports.expose(docs.envId, "alice", { port: 4000 });
await b.pause(alice, docs.envId);
await b.delete(alice, old.envId);
// An archived one: paused at archive, its snapshot in, compute and disk gone.
const notes = await b.create(alice, { requestId: "seed-notes", name: "research-notes", template: "default", runtimes: ["t3-server"] });
await ready(notes.envId);
await b.pause(alice, notes.envId, { level: "archive" });
// Its pause snapshot comes in (see capture); once the record reports paused, a reaper pass finishes the archive.
await new Promise((r) => setTimeout(r, 1000));
await b.reap();
// One with a generated name, as a create without one gets; it runs the default set (the agent CLIs).
await b.create(alice, { requestId: "seed-plain", template: "default" });
// Control alone: nothing to connect to, reached with hangar shell.
await b.create(alice, { requestId: "seed-bare", name: "shell-only", template: "default", runtimes: ["control"] });
// VS Code in the browser, beside the agent CLIs.
// code-server only when the bundle built here has it (an offline build leaves it out).
const codeServer = b.runtimes.some((r) => r.name === "code-server");
await b.create(alice, { requestId: "seed-code", name: "vscode-box", template: "default", runtimes: codeServer ? ["code-server", "agents"] : ["agents"] });
// Named snapshots on checkout-cache: a disk one (the provider's), and a light one as the bundle would upload it.
await b.saveSnapshot(alice, perf.envId, { name: "before-cache", kind: "disk" });
{
  const light = await b.snapshots.upload(`Bearer ${tokens.get(perf.envId)}`, "manual", Buffer.concat([archive, Buffer.alloc(180_000)]));
  await b.store.nameSnapshot(light.id, "green-tests");
}
// One whose provider cannot copy disks: its fork plan is light, with the reasons.
await b.create(alice, { requestId: "seed-small", name: "payments-spike", template: "default", provider: "eu-small", runtimes: ["t3-server"] } as never);
// Webhooks: one whose receiver takes them, one whose receiver is down, and a paused one.
{
  const receiver = createHttpServer((req, res) => (req.resume(), req.on("end", () => res.writeHead(req.url === "/ci" ? 204 : 503).end())));
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  const at = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`;
  const ci = await b.webhooks.create(alice, { url: `${at}/ci`, events: ["env.ready", "env.failed", "env.deleted"], description: "CI pipeline" });
  await b.webhooks.test(alice, ci.id);
  const chat = await b.webhooks.create(alice, { url: `${at}/chat`, events: ["env.failed", "zone.requested", "zone.approved", "budget.warning", "budget.exceeded"], description: "Team chat" });
  await b.webhooks.test(alice, chat.id);
  await b.webhooks.test(alice, chat.id);
  const audit = await b.webhooks.create(alice, { url: "https://audit.example.com/hangar/events", events: ["env.deleted"], enabled: false });
  void audit;
}

// Signing in with a password is the same user the seed made (not a new alice-2): the directory's identity is linked.
// It stops here, with the reason, if one cannot be linked.
await linkIdentities(b.store, "ldap", ["alice", "bob", "root"].map((id) => ({ id, name: id[0]!.toUpperCase() + id.slice(1), email: `${id}@example.test`, admin: id === "root" })));

// Cost: the ledger as if these had run since early in the month (each a few days apart), and a budget of
// alice's past its 80% threshold, so Costs and the banner on Environments have something to show.
if (process.env.HANGAR_DEV_COSTS !== "empty") {
  const { rows } = await b.store.db.query<{ env_id: string }>("select distinct env_id from cost_ledger order by env_id");
  for (const [i, { env_id }] of rows.entries()) {
    await b.store.db.query(
      "update cost_ledger set started_at = greatest(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC', started_at - make_interval(hours => $2)) where env_id = $1 and started_at = (select min(started_at) from cost_ledger where env_id = $1)",
      [env_id, Math.round((2 + i * 1.5) * 24)],
    );
  }
  const report = await b.costs.report(alice, {});
  await b.costs.put(alice, "user", "alice", { amount: Math.max(1, Math.ceil((report.accrued / 0.84) * 100) / 100), thresholds: [50, 80, 100], hardCap: true });
  await b.orgs.create(alice, { slug: "acme", name: "Acme" });
  await b.create(alice, { requestId: "seed-org", name: "acme-api", template: "default", org: "acme", runtimes: ["t3-server"] } as never);
}

// Billing (HANGAR_DEV_BILLING): its orgs, acme included, and their subscriptions at the fake Paddle.
await seedBilling(b, paddle);

process.env.HANGAR_BROKER_URL = `http://127.0.0.1:${port}`;
const vite = await createServer({ configFile: new URL("../vite.config.ts", import.meta.url).pathname, server: { port: Number(process.env.PORT ?? 5173), host: "127.0.0.1" } });
await vite.listen();
vite.printUrls();
process.on("SIGTERM", async () => {
  await vite.close();
  await broker.close();
  await paddle?.close();
  process.exit(0);
});
