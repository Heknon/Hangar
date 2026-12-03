import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { GatewayFileConfig } from "../config.ts";
import { HangarError, Policy, type Environment, type ForkResponse, type ProviderView, type Snapshot, type VerbRequest } from "@hangar/protocol";
import { inProcessClient, type Provider } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { assertionVerifier, startControl, type ControlServer } from "../../../../packages/bundle/src/control/server.ts";
import { serveSnapshotRequests } from "../../../../packages/bundle/src/snapshot-requests.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../server.ts";
import { api, GATEWAY_SECRET, readAudit, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

/**
 * Named snapshots and fork end to end without a container: the broker, a real gateway, and for each
 * environment the bundle's real control server plus a stand-in for init that answers snapshot requests by
 * uploading an archive with the environment's own credential, as the bundle does.
 */

type Items<T> = { items: T[] };
const DAY = 86_400_000;
const CAROL = "carol-token-0123456789a";
const DAVE = "dave-token-0123456789ab";

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

/** What the provider does next, per test: fail a create, a disk restore or a resume, report a disk snapshot's size, say it is still being taken, or what its status says. */
const hooks = { slowProbe: false, failCreate: false, failStatus: false, failRestore: false, failResume: false, diskSize: undefined as number | undefined, diskPending: false, diskStatus: undefined as { state: "pending" | "ready" | "failed"; size?: number; reason?: string } | undefined };

async function setup(options: { disk?: { methods?: ("volume-clone" | "volume-snapshot")[]; snapshots?: boolean }; named?: { max: number; maxBytes: string }; snapshots?: boolean; keep?: number } = {}) {
  Object.assign(hooks, { slowProbe: false, failCreate: false, failStatus: false, failRestore: false, failResume: false, diskSize: undefined, diskPending: false, diskStatus: undefined });
  const dir = mkdtempSync(join(tmpdir(), "hangar-fork-"));
  const memory = memoryProvider({ readyAfterMs: 0, ...(options.disk ? { disk: options.disk } : {}) });
  const controls = new Map<string, { server: ControlServer; stop: () => void }>();
  /** Each environment's credential, from its create, and the archives it uploaded. */
  const tokens = new Map<string, string>();
  let broker: RunningBroker;
  const withControl: Provider = {
    ...memory,
    async connect(request) {
      const { endpoints } = await memory.connect(request);
      let control = controls.get(request.envId);
      if (!control) {
        const stateDir = join(dir, request.envId);
        const server = startControl({
          port: 0,
          hostname: "127.0.0.1",
          verify: assertionVerifier({ issuer: "https://hangar.test", audience: request.envId, keys: broker.broker.signer.jwks.keys }),
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
          cwd: dir,
          shell: "/bin/sh",
          stateDir,
          snapshotTimeoutMs: 5000,
        });
        // init's part: take the snapshot (an archive naming the environment) and upload it with its credential.
        let n = 0;
        const stop = serveSnapshotRequests(join(stateDir, "snapshots"), async () => {
          const response = await fetch(`${broker.url}/v1/environment/snapshot?reason=manual`, {
            method: "PUT",
            headers: { authorization: `Bearer ${tokens.get(request.envId)}`, "content-type": "application/gzip" },
            body: `archive of ${request.envId} #${++n}`,
          });
          if (!response.ok) throw new Error(`upload failed: ${response.status} ${await response.text()}`);
          return (await response.json()) as { id: string };
        }, { intervalMs: 20 });
        control = { server, stop };
        controls.set(request.envId, control);
      }
      return { endpoints: [...endpoints.filter((e) => e.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: `http://127.0.0.1:${control.server.port}` }] };
    },
  };
  const provider = spyClient(inProcessClient(withControl));
  const recording = {
    description: provider.description,
    async call(verb: Parameters<typeof provider.call>[0], request: Parameters<typeof provider.call>[1]) {
      if (verb === "create" && hooks.failCreate) throw new Error("the provider is out of capacity");
      if (verb === "probe" && hooks.slowProbe) await new Promise((resolve) => setTimeout(resolve, 200));
      if (verb === "status" && hooks.failStatus) throw new HangarError("backend_unavailable", "the provider's API is not answering");
      if (verb === "snapshotRestore" && hooks.failRestore) throw new HangarError("backend_unavailable", "the volume snapshot is not ready");
      if (verb === "resume" && hooks.failResume) throw new HangarError("backend_unavailable", "no node has room");
      if (verb === "snapshotStatus" && hooks.diskStatus) return hooks.diskStatus as never;
      let out = await provider.call(verb, request);
      if (verb === "snapshotCreate") out = { ...(out as object), ...(hooks.diskSize !== undefined ? { size: hooks.diskSize } : {}), ...(hooks.diskPending ? { state: "pending" } : {}) } as typeof out;
      if (verb === "create") {
        const create = request as VerbRequest<"create">;
        if (create.hangar) tokens.set((out as { envId: string }).envId, create.hangar.token);
      }
      return out;
    },
  } as typeof provider;
  const gatewayPort = await freePort();
  // The real clock (the gateway checks token expiry against it), moved on by `advance`.
  let offset = 0;
  const policy = Policy.parse({
    ...testPolicy({ running: 20, total: 40 }),
    snapshots: { enabled: options.snapshots ?? true, retention: "7d", keep: options.keep ?? 2, maxSize: "1mb", ...(options.named ? { named: options.named } : {}) },
  });
  const dataDir = tempDir();
  const auth = { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [TOKENS.root]: { user: "root", admin: true }, [CAROL]: { user: "carol" }, [DAVE]: { user: "dave" } } };
  broker = await startBroker(testConfig(dataDir, { gatewayUrl: `http://127.0.0.1:${gatewayPort}`, auth }), {
    db: testDb(),
    providers: { local: recording },
    policy,
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
    now: () => Date.now() + offset,
  });
  const gateway: RunningGateway = await startGateway(
    GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url } }),
    { logger: silentLogger },
  );
  cleanup.push(async () => {
    for (const control of controls.values()) (control.stop(), await control.server.stop());
    await gateway.close();
    await broker.close();
  });
  const alice = api(broker.url, TOKENS.alice);
  const restoreFor = async (envId: string) => {
    const response = await fetch(`${broker.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${tokens.get(envId)}` } });
    return response.status === 200 ? await response.text() : `HTTP ${response.status}`;
  };
  return {
    ...broker,
    dataDir,
    memory,
    provider,
    alice,
    bob: api(broker.url, TOKENS.bob),
    root: api(broker.url, TOKENS.root),
    carol: api(broker.url, CAROL),
    dave: api(broker.url, DAVE),
    tokens,
    restoreFor,
    advance: (ms: number) => (offset += ms),
    create: async (name: string) => (await alice<Environment>("POST", "/v1/environments", { name, runtimes: ["echo"] })).body,
    creates: () => provider.calls.filter((c) => c.verb === "create").map((c) => c.request as VerbRequest<"create">),
    verbs: () => provider.calls.map((c) => c.verb),
  };
}

describe("an org's data stays in the org", () => {
  /** carol owns acme, dave is its admin, alice a plain member who made `orgapp` in it (so she owns that one). */
  const orgSetup = async () => {
    const t = await setup();
    for (const who of [t.alice, t.dave]) await who("GET", "/v1/me");
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" })).status).toBe(200);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "dave", role: "admin" })).status).toBe(200);
    const org = (await t.alice<Environment>("POST", "/v1/environments", { name: "orgapp", runtimes: ["echo"], org: "acme" })).body;
    expect(org.owner).toBe("acme");
    return { t, org };
  };

  it("a fork of an org's environment is the org's, and its copy too; a plain member cannot take one personal, its admin can", async () => {
    const { t, org } = await orgSetup();
    // The plan says where it will go before it starts.
    const plan = await t.alice<ForkResponse>("POST", `/v1/environments/${org.envId}:fork`, { name: "mine", dryRun: true });
    expect([plan.status, plan.body.org]).toEqual([200, "acme"]);
    const fork = await t.alice<ForkResponse>("POST", `/v1/environments/${org.envId}:fork`, { name: "mine" });
    expect([fork.status, fork.body.org, fork.body.environment?.owner, fork.body.environment?.org]).toEqual([202, "acme", "acme", "acme"]);
    const copies = await t.broker.snapshots.list(fork.body.envId!);
    expect(copies.map((c) => [c.owner, c.reason])).toEqual([["org:acme", "fork"]]);

    const personal = await t.alice("POST", `/v1/environments/${org.envId}:fork`, { name: "mine2", personal: true });
    expect([personal.status, personal.body.error?.code]).toEqual([403, "forbidden"]);
    expect(personal.body.error?.message).toContain("acme's admin role");
    expect(personal.body.error?.message).toContain("without personal");
    const plain = await t.dave<ForkResponse>("POST", `/v1/environments/${org.envId}:fork`, { name: "daves", personal: true });
    expect([plain.status, plain.body.org, plain.body.environment?.owner]).toEqual([202, undefined, "dave"]);

    // Once alice leaves acme, what she forked from it is the org's still, not hers.
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    expect((await t.alice("GET", `/v1/environments/${fork.body.envId}`)).status).toBe(404);
    expect((await t.carol("GET", `/v1/environments/${fork.body.envId}`)).status).toBe(200);
  });

  it("a create restoring an org's snapshot lands in that org; taking it personal, or to another org, needs the org's admin role", async () => {
    const { t, org } = await orgSetup();
    const saved = await t.alice<Snapshot>("POST", `/v1/environments/${org.envId}/snapshots`, { name: "base" });
    expect(saved.status).toBe(201);
    const restored = await t.alice<Environment>("POST", "/v1/environments", { name: "mine", runtimes: ["echo"], restoreFrom: saved.body.id });
    expect([restored.status, restored.body.owner, restored.body.org]).toEqual([202, "acme", "acme"]);
    expect(await t.restoreFor(restored.body.envId)).toMatch(/^archive of /);

    const personal = await t.alice("POST", "/v1/environments", { name: "mine2", runtimes: ["echo"], restoreFrom: saved.body.id, personal: true });
    expect([personal.status, personal.body.error?.code]).toEqual([403, "forbidden"]);
    expect(personal.body.error?.message).toContain("acme's admin role");
    // Into another org of hers is taking it out of acme too.
    expect((await t.alice("POST", "/v1/orgs", { slug: "alices", name: "Alices" })).status).toBe(201);
    const elsewhere = await t.alice("POST", "/v1/environments", { name: "mine3", runtimes: ["echo"], restoreFrom: saved.body.id, org: "alices" });
    expect([elsewhere.status, elsewhere.body.error?.code]).toEqual([403, "forbidden"]);
    const both = await t.alice("POST", "/v1/environments", { name: "mine4", runtimes: ["echo"], restoreFrom: saved.body.id, org: "acme", personal: true });
    expect([both.status, both.body.error?.path]).toEqual([400, "personal"]);
    const dave = await t.dave<Environment>("POST", "/v1/environments", { name: "daves", runtimes: ["echo"], restoreFrom: saved.body.id, personal: true });
    expect([dave.status, dave.body.owner]).toEqual([202, "dave"]);

    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    expect((await t.alice("GET", `/v1/environments/${restored.body.envId}`)).status).toBe(404);
  });

  it("an envs:create token forks, and the light snapshot it takes of the source needs no snapshots:write", async () => {
    const t = await setup();
    const env = await t.create("app");
    const token = (await t.alice<{ token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:create"] })).body.token;
    const ci = api(t.url, token);
    expect((await ci("POST", `/v1/environments/${env.envId}/snapshots`, { name: "kept" })).body.error?.message).toContain("do not include snapshots:write");
    const fork = await ci<ForkResponse>("POST", `/v1/environments/${env.envId}:fork`, { name: "ci-copy" });
    expect([fork.status, fork.body.method]).toEqual([202, "light"]);
    // Taken now, as an unnamed one of the source's own, and copied to the fork as its own.
    expect((await t.broker.snapshots.list(env.envId)).map((s) => [s.name, s.reason])).toEqual([[undefined, "manual"]]);
    expect(await t.restoreFor(fork.body.envId!)).toBe(`archive of ${env.envId} #1`);
  });

  it("a person's environment forks to the forker, as before, and personal there changes nothing", async () => {
    const t = await setup();
    const env = await t.create("app");
    const fork = await t.alice<ForkResponse>("POST", `/v1/environments/${env.envId}:fork`, { name: "copy", personal: true });
    expect([fork.status, fork.body.org, fork.body.environment?.owner]).toEqual([202, undefined, "alice"]);
  });
});

describe("named snapshots", () => {
  it("are taken now from a running environment, listed by name, never pruned, and limited by policy", async () => {
    const t = await setup({ named: { max: 2, maxBytes: "1mb" } });
    const env = await t.create("app");
    const saved = await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "before-migration" });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ name: "before-migration", kind: "light", reason: "manual", envId: env.envId, store: "filesystem", size: `archive of ${env.envId} #1`.length });

    // One name per environment.
    const again = await t.alice("POST", "/v1/environments/app/snapshots", { name: "before-migration" });
    expect([again.status, again.body.error?.code]).toEqual([409, "conflict"]);
    expect(again.body.error?.message).toContain("hangar snapshot delete app before-migration");
    // Names look like names, never like ids.
    expect((await t.alice("POST", "/v1/environments/app/snapshots", { name: "snap-1" })).status).toBe(400);

    // Automatic snapshots come and go with retention (keep 2); the named one stays.
    const put = (reason: string) => fetch(`${t.url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(env.envId)}` }, body: "auto" });
    for (let i = 0; i < 4; i++) (t.advance(60_000), expect((await put("periodic")).status).toBe(201));
    t.advance(30 * DAY);
    await t.broker.snapshots.prune();
    const listed = (await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items;
    expect(listed.filter((s) => !s.name)).toHaveLength(2);
    expect(listed.filter((s) => s.name).map((s) => s.name)).toEqual(["before-migration"]);

    // The quota: two named snapshots per user here.
    expect((await t.alice("POST", "/v1/environments/app/snapshots", { name: "second" })).status).toBe(201);
    const over = await t.alice("POST", "/v1/environments/app/snapshots", { name: "third" });
    expect([over.status, over.body.error?.code]).toEqual([429, "quota_exceeded"]);
    expect(over.body.error?.message).toContain("snapshots.named.max");

    // Someone else cannot save one of alice's environment.
    expect((await t.bob("POST", `/v1/environments/${env.envId}/snapshots`, { name: "mine" })).status).toBe(404);
    // The audit names the snapshot by its id only: its name is alice's word.
    expect(readAudit(t.dataDir).filter((e) => e.action === "snapshot.save").map((e) => e.result)).toEqual(["ok", "conflict", "ok", "quota_exceeded", "not_found"]);
    expect(JSON.stringify(readAudit(t.dataDir))).not.toContain("before-migration");
  });

  it("count toward the quota once, however many are saved at the same moment", async () => {
    const t = await setup({ named: { max: 1, maxBytes: "1mb" }, disk: { methods: ["volume-snapshot"], snapshots: true } });
    for (const name of ["one", "two", "three"]) await t.create(name);
    // Two light saves on two environments at once: one gets the last place.
    const light = await Promise.all(["one", "two"].map((env) => t.alice(`POST`, `/v1/environments/${env}/snapshots`, { name: "n" })));
    expect(light.map((r) => r.status).sort()).toEqual([201, 429]);
    expect(await t.broker.store.namedSnapshotUsage("alice")).toMatchObject({ count: 1 });
    // A disk one over the quota found at the last moment is deleted on its provider again.
    const named = (await t.alice<Items<Snapshot>>("GET", "/v1/environments/one/snapshots")).body.items.find((s) => s.name) ?? (await t.alice<Items<Snapshot>>("GET", "/v1/environments/two/snapshots")).body.items.find((s) => s.name)!;
    expect((await t.alice("DELETE", `/v1/snapshots/${named.id}`)).status).toBeLessThan(300);
    const both = await Promise.all([t.alice("POST", "/v1/environments/three/snapshots", { name: "d", kind: "disk" }), t.alice("POST", "/v1/environments/one/snapshots", { name: "l" })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 429]);
    expect(await t.broker.store.namedSnapshotUsage("alice")).toMatchObject({ count: 1 });
    const made = t.provider.calls.filter((c) => c.verb === "snapshotCreate").length;
    const deleted = t.provider.calls.filter((c) => c.verb === "snapshotDelete").length;
    expect(made - deleted).toBe(both[0]!.status === 201 ? 1 : 0);
  });

  it("of a paused environment keeps its newest snapshot under the name, and say so when there is none", async () => {
    const t = await setup();
    const env = await t.create("app");
    expect((await t.alice("POST", "/v1/environments/app:pause", {})).status).toBe(202);
    const none = await t.alice("POST", "/v1/environments/app/snapshots", { name: "kept" });
    expect([none.status, none.body.error?.code]).toEqual([409, "conflict"]);
    expect(none.body.error?.message).toContain("hangar resume app");
    // The snapshot the environment took as it paused.
    await fetch(`${t.url}/v1/environment/snapshot?reason=pause`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(env.envId)}` }, body: "paused state" });
    const saved = await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "kept" });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ name: "kept", reason: "manual", size: "paused state".length });
    // It never asked the paused environment for anything.
    expect(t.verbs()).not.toContain("probe");
  });

  it("restore puts the environment back on a fresh disk that restores the snapshot", async () => {
    const t = await setup();
    const env = await t.create("app");
    const saved = (await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "good" })).body;
    const restored = await t.alice<Environment>("POST", "/v1/environments/app:restore", { snapshot: "good" });
    expect(restored.status).toBe(202);
    expect(restored.body.envId).toBe(env.envId);
    // Deleted on its provider, then made again under the same envId.
    const after = t.provider.calls.slice(t.provider.calls.findIndex((c) => c.verb === "delete"));
    expect(after.map((c) => c.verb).filter((v) => v === "delete" || v === "create")).toEqual(["delete", "create"]);
    expect((t.creates().at(-1) as { envId?: string }).envId).toBe(env.envId);
    expect(await t.restoreFor(env.envId)).toBe(`archive of ${env.envId} #1`);
    expect(saved.id).toMatch(/^snap-/);
    const missing = await t.alice("POST", "/v1/environments/app:restore", { snapshot: "nope" });
    expect([missing.status, missing.body.error?.message]).toEqual([404, "app has no snapshot nope; hangar snapshot list app shows its snapshots"]);
  });

  it("disk ones the provider was still taking are settled by the reaper: ready, failed, or failed for taking too long", async () => {
    const t = await setup({ disk: { methods: ["volume-snapshot"], snapshots: true } });
    await t.create("app");
    hooks.diskPending = true;
    for (const name of ["soon", "broken", "slow"]) expect((await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name, kind: "disk" })).body.pending).toBe(true);
    hooks.diskPending = false;
    const listed = async () => Object.fromEntries((await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.map((s) => [s.name, { pending: s.pending, failed: s.failed, size: s.size }]));

    // Still being taken: nothing changes.
    hooks.diskStatus = { state: "pending" };
    await t.broker.reap();
    expect(await listed()).toMatchObject({ soon: { pending: true }, broken: { pending: true }, slow: { pending: true } });
    // One finishes, with its size; one fails, in the provider's words.
    const statuses: Record<string, typeof hooks.diskStatus> = { soon: { state: "ready", size: 8192 }, broken: { state: "failed", reason: "the CSI driver ran out of space" }, slow: { state: "pending" } };
    const names = Object.fromEntries((await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.map((s) => [`mem-${s.id}`, s.name!]));
    hooks.diskStatus = undefined;
    const real = t.provider.call.bind(t.provider);
    t.provider.call = (async (verb: string, request: { handle?: string }) => (verb === "snapshotStatus" ? statuses[names[request.handle!]!] : real(verb as never, request as never))) as typeof t.provider.call;
    await t.broker.reap();
    expect(await listed()).toMatchObject({ soon: { size: 8192 }, broken: { failed: "the CSI driver ran out of space" }, slow: { pending: true } });
    expect((await listed()).soon!.pending).toBeUndefined();
    // Past an hour still pending, it is failed, and says why.
    t.advance(2 * 60 * 60 * 1000);
    await t.broker.reap();
    expect((await listed()).slow!.failed).toContain("did not finish");
    // A failed one is not restored or forked from.
    const refused = await t.alice("POST", "/v1/environments/app:restore", { snapshot: "broken" });
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect(refused.body.error?.message).toContain("hangar snapshot delete app broken");
    // Failed is not final for a day: a passing error that clears makes it ready after all (asked hourly).
    statuses.broken = { state: "ready", size: 4096 };
    await t.broker.reap();
    expect((await listed()).broken!.failed).toBe("the CSI driver ran out of space");
    t.advance(60 * 60 * 1000);
    await t.broker.reap();
    expect((await listed()).broken).toEqual({ pending: undefined, failed: undefined, size: 4096 });
    // A day on, it is no longer asked about.
    statuses.slow = { state: "ready", size: 1 };
    t.advance(24 * 60 * 60 * 1000);
    await t.broker.reap();
    expect((await listed()).slow!.failed).toContain("did not finish");
  });

  it("disk ones being taken are settled first, however many failed ones wait to be asked again, and failed ones hourly", async () => {
    const t = await setup({ disk: { methods: ["volume-snapshot"], snapshots: true } });
    const env = await t.create("app");
    hooks.diskPending = true;
    const pending = (await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "new", kind: "disk" })).body;
    hooks.diskPending = false;
    expect(pending.pending).toBe(true);
    // Many failed ones, older than the one being taken.
    const taken = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    for (let i = 0; i < 120; i++) {
      const id = `snap-failed${String(i).padStart(4, "0")}`;
      await t.broker.store.insertSnapshot({ id, envId: env.envId, owner: "alice", key: "", size: 0, reason: "manual", createdAt: taken, name: `failed-${i}`, kind: "disk", handle: `gone-${i}`, pending: true });
      await t.broker.store.setSnapshotFailed(id, "the CSI driver ran out of space");
    }
    const asked: string[] = [];
    const real = t.provider.call.bind(t.provider);
    t.provider.call = (async (verb: string, request: { handle?: string }) => {
      if (verb !== "snapshotStatus") return real(verb as never, request as never);
      asked.push(request.handle!);
      return request.handle!.startsWith("gone-") ? { state: "failed", reason: "the CSI driver ran out of space" } : { state: "ready", size: 2048 };
    }) as typeof t.provider.call;
    await t.broker.reap();
    const one = async () => (await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.find((s) => s.name === "new")!;
    expect(await one()).toMatchObject({ size: 2048 });
    expect((await one()).pending).toBeUndefined();
    // Failed ones are asked again in a bounded batch, and each at most hourly.
    const first = asked.filter((h) => h.startsWith("gone-")).length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(100);
    asked.length = 0;
    await t.broker.reap();
    // None asked twice within the hour.
    expect(asked.filter((h) => h.startsWith("gone-")).length).toBe(Math.min(first, 120 - first));
    expect(asked.length).toBeLessThanOrEqual(first);
    t.advance(60 * 60 * 1000);
    asked.length = 0;
    await t.broker.reap();
    expect(asked.length).toBeGreaterThan(0);
  });

  it("disk ones a provider cannot say about (no snapshotStatus) are unknown, not failed, and taken as finished after an hour", async () => {
    const t = await setup({ disk: { methods: ["volume-snapshot"], snapshots: true } });
    await t.create("app");
    hooks.diskPending = true;
    expect((await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "d", kind: "disk" })).body.pending).toBe(true);
    hooks.diskPending = false;
    const real = t.provider.call.bind(t.provider);
    t.provider.call = (async (verb: string, request: unknown) => {
      if (verb === "snapshotStatus") throw new HangarError("unsupported", "this provider does not implement snapshotStatus", { retryable: false });
      return real(verb as never, request as never);
    }) as typeof t.provider.call;
    const one = async () => (await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.find((s) => s.name === "d")!;
    await t.broker.reap();
    expect((await one()).pending).toBe(true);
    t.advance(2 * 60 * 60 * 1000);
    await t.broker.reap();
    expect([(await one()).pending, (await one()).failed]).toEqual([undefined, undefined]);
    expect((await t.alice("POST", "/v1/environments/app:restore", { snapshot: "d" })).status).toBe(202);
  });

  it("restore whose new create fails keeps the environment, archived on the snapshot, for a retry or a resume", async () => {
    const t = await setup();
    const env = await t.create("app");
    expect((await t.alice("POST", "/v1/environments/app/snapshots", { name: "good" })).status).toBe(201);
    hooks.failCreate = true;
    const failed = await t.alice("POST", "/v1/environments/app:restore", { snapshot: "good" });
    expect(failed.status).toBe(500);
    expect(failed.body.error?.message).toContain("hangar resume app");
    hooks.failCreate = false;
    // Never deleted: paused at archive, holding the snapshot it was restoring, so nothing is lost.
    const after = await t.alice<Environment>("GET", "/v1/environments/app");
    expect([after.status, after.body.state, after.body.envId]).toEqual([200, "paused", env.envId]);
    const row = (await t.broker.store.getEnv(env.envId))!;
    expect(row.pause).toMatchObject({ level: "archive", archived: { snapshot: expect.stringMatching(/^snap-/) } });
    // A retry restores it.
    const again = await t.alice<Environment>("POST", "/v1/environments/app:restore", { snapshot: "good" });
    expect(again.status).toBe(202);
    expect((await t.broker.store.getEnv(env.envId))!.pause).toBeUndefined();
    expect(await t.restoreFor(env.envId)).toBe(`archive of ${env.envId} #1`);

    // Or a resume does, with the snapshot it was restoring.
    hooks.failCreate = true;
    expect((await t.alice("POST", "/v1/environments/app:restore", { snapshot: "good" })).status).toBe(500);
    hooks.failCreate = false;
    const resumed = await t.alice<Environment>("POST", "/v1/environments/app:resume", {});
    expect([resumed.status, resumed.body.envId]).toEqual([202, env.envId]);
    expect(await t.restoreFor(env.envId)).toBe(`archive of ${env.envId} #1`);

    // The provider cannot say whether it has it either: only a status that finds it keeps it off the archive.
    Object.assign(hooks, { failCreate: true, failStatus: true });
    expect((await t.alice("POST", "/v1/environments/app:restore", { snapshot: "good" })).status).toBe(500);
    Object.assign(hooks, { failCreate: false, failStatus: false });
    expect((await t.broker.store.getEnv(env.envId))!).toMatchObject({ state: "paused", pause: { level: "archive" } });
    await t.broker.reap();
    expect((await t.alice<Environment>("GET", "/v1/environments/app")).body.state).toBe("paused");
    expect((await t.alice("POST", "/v1/environments/app:resume", {})).status).toBe(202);
  });

  it("go with their environment unless kept; automatic ones stay for resume either way", async () => {
    const t = await setup();
    const one = await t.create("one");
    const two = await t.create("two");
    for (const name of ["one", "two"]) expect((await t.alice("POST", `/v1/environments/${name}/snapshots`, { name: "named" })).status).toBe(201);
    expect((await t.alice("DELETE", "/v1/environments/one")).status).toBe(200);
    expect((await t.alice("DELETE", "/v1/environments/two?keepSnapshots=1")).status).toBe(200);
    const names = async (envId: string) => (await t.alice<Items<Snapshot>>("GET", `/v1/environments/${envId}/snapshots`)).body.items.map((s) => s.name ?? "auto");
    expect(await names(one.envId)).toEqual([]);
    expect(await names(two.envId)).toEqual(["named"]);
    // A kept named snapshot brings the deleted environment back.
    const kept = (await t.alice<Items<Snapshot>>("GET", `/v1/environments/${two.envId}/snapshots`)).body.items[0]!;
    const resumed = await t.alice<Environment>("POST", `/v1/environments/${two.envId}:resume`, { snapshot: kept.id });
    expect(resumed.status).toBe(202);
    expect(await t.restoreFor(resumed.body.envId)).toBe(`archive of ${two.envId} #1`);
  });

  it("kept ones are found by the deleted environment's name, until the name is used again, and deleted by id", async () => {
    const t = await setup();
    const env = await t.create("app");
    const kept = (await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "keep-me" })).body;
    expect((await t.alice("DELETE", "/v1/environments/app?keepSnapshots=1")).status).toBe(200);
    const byName = await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots");
    expect([byName.status, byName.body.items?.map((s) => s.name)]).toEqual([200, ["keep-me"]]);
    // Kept until deleted: retention never takes a named one, nor the deleted environment's row it belongs to.
    t.advance(400 * DAY);
    await t.broker.reap();
    expect((await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.map((s) => s.name)).toEqual(["keep-me"]);
    // A new environment by that name is what the name means now; the kept one is still listed by id and with resume.
    await t.create("app");
    expect((await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items).toEqual([]);
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items.map((s) => s.name)).toEqual(["keep-me"]);
    expect((await t.alice("DELETE", `/v1/snapshots/${kept.id}`)).status).toBeLessThan(300);
    expect(await t.broker.store.namedSnapshotUsage("alice")).toEqual({ count: 0, bytes: 0 });

    // Two deleted environments of one name, each with a kept snapshot: by name, both are listed, each with its envId.
    const first = await t.create("twice");
    await t.alice("POST", "/v1/environments/twice/snapshots", { name: "first" });
    expect((await t.alice("DELETE", "/v1/environments/twice?keepSnapshots=1")).status).toBe(200);
    t.advance(60_000);
    const second = await t.create("twice");
    await t.alice("POST", "/v1/environments/twice/snapshots", { name: "second" });
    expect((await t.alice("DELETE", "/v1/environments/twice?keepSnapshots=1")).status).toBe(200);
    const both = (await t.alice<Items<Snapshot>>("GET", "/v1/environments/twice/snapshots")).body.items.filter((s) => s.name);
    expect(both.map((s) => [s.name, s.envId])).toEqual([["second", second.envId], ["first", first.envId]]);
  });

  it("in another kind of store than the broker now uses are refused by that store's name, never deleted or pruned", async () => {
    const t = await setup({ keep: 1 });
    const env = await t.create("app");
    const saved = (await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "old" })).body;
    for (let i = 0; i < 2; i++) (t.advance(60_000), await fetch(`${t.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(env.envId)}` }, body: "auto" }));
    const all = (await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.length;
    // The broker's store was s3 when they were put; it is filesystem now.
    await t.broker.store.db.query("update snapshots set store = 's3' where env_id = $1", [env.envId]);
    const why = `is in the s3 store, but this broker now uses the filesystem store; configure the s3 store again to`;
    const fork = await t.alice("POST", "/v1/environments/app:fork", { name: "copy", snapshot: "old" });
    expect([fork.status, fork.body.error?.message]).toEqual([409, `snapshot ${saved.id} ${why} read it`]);
    const deleted = await t.alice("DELETE", `/v1/snapshots/${saved.id}`);
    expect([deleted.status, deleted.body.error?.message]).toEqual([409, `snapshot ${saved.id} ${why} delete it`]);
    // Retention would take the automatic ones past the newest (keep 1); they wait for their store instead.
    await t.broker.reap();
    expect((await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items).toHaveLength(all);
    // The environment's uploads go on: its keep prunes what is in this store, and leaves the s3 ones waiting.
    const upload = await fetch(`${t.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(env.envId)}` }, body: "new" });
    expect(upload.status).toBe(201);
    expect((await t.alice<Items<Snapshot>>("GET", "/v1/environments/app/snapshots")).body.items.map((s) => s.store).sort()).toEqual(["filesystem", ...Array(all).fill("s3")]);
    // Deleting it keeps the named one it cannot delete, with the deleted environment, rather than failing.
    expect((await t.alice("DELETE", "/v1/environments/app")).status).toBe(200);
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items.filter((s) => s.name).map((s) => s.id)).toEqual([saved.id]);
    expect(readAudit(t.dataDir).map((e) => [e.action, e.result])).toContainEqual([`snapshots.keep:${saved.id}`, "in the s3 store"]);
    // Once the s3 store is configured again (here: the rows say filesystem again), it is deleted like any kept one.
    await t.broker.store.db.query("update snapshots set store = 'filesystem' where env_id = $1", [env.envId]);
    expect((await t.alice("DELETE", `/v1/snapshots/${saved.id}`)).status).toBeLessThan(300);
  });

  it("disk restore that fails once the environment stopped starts it again, or records it stopped and says how to start it", async () => {
    const t = await setup({ disk: { methods: ["volume-snapshot"], snapshots: true } });
    const env = await t.create("app");
    await t.alice("POST", "/v1/environments/app/snapshots", { name: "d", kind: "disk" });
    // The provider cannot put the snapshot's disk in place: the disk is as it was, and it runs on it again.
    hooks.failRestore = true;
    const failed = await t.alice("POST", "/v1/environments/app:restore", { snapshot: "d" });
    expect([failed.status, failed.body.error?.message]).toEqual([503, "the volume snapshot is not ready; app is running again on the disk it had"]);
    // (The refused restore never reaches the recorded provider.)
    expect(t.verbs().slice(-2)).toEqual(["pause", "resume"]);
    expect(t.memory.diskOf(env.envId).restored).toBeUndefined();
    expect((await t.alice<Environment>("GET", "/v1/environments/app")).body.state).toBe("ready");
    // Nor can it start it again: it is recorded stopped, as it is, and the error says how to start it.
    hooks.failResume = true;
    const stopped = await t.alice("POST", "/v1/environments/app:restore", { snapshot: "d" });
    expect([stopped.status, stopped.body.error?.message]).toEqual([503, "the volume snapshot is not ready; app is stopped on the disk it had: hangar resume app starts it"]);
    const after = (await t.alice<Environment>("GET", "/v1/environments/app")).body;
    expect([after.state, after.pause?.level]).toEqual(["paused", "stop"]);
    // Paused before the restore, and the restore fails with failResume off: it stays paused, not started.
    hooks.failResume = false;
    const paused = await t.alice("POST", "/v1/environments/app:restore", { snapshot: "d" });
    expect([paused.status, paused.body.error?.message]).toEqual([503, "the volume snapshot is not ready; app is still paused on the disk it had"]);
    expect(t.verbs().at(-1)).not.toBe("resume");
    expect((await t.alice<Environment>("GET", "/v1/environments/app")).body.state).toBe("paused");
    Object.assign(hooks, { failRestore: false, failResume: false });
    expect((await t.alice<Environment>("POST", "/v1/environments/app:resume", {})).status).toBe(202);
    expect((await t.alice<Environment>("GET", "/v1/environments/app")).body.state).toBe("ready");
  });

  it("disk ones are the provider's: taken, restored, forked from and deleted through it", async () => {
    const t = await setup({ disk: { methods: ["volume-snapshot"], snapshots: true } });
    const env = await t.create("app");
    const saved = await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "disk-one", kind: "disk" });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ name: "disk-one", kind: "disk", store: "provider", size: 4096 });
    const handle = `mem-${saved.body.id}`;
    expect((await t.alice("POST", "/v1/environments/app:restore", { snapshot: "disk-one" })).status).toBe(202);
    expect(t.memory.diskOf(env.envId).restored).toBe(handle);
    const forked = await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy", snapshot: "disk-one" });
    expect(forked.body).toMatchObject({ method: "volume-snapshot", fidelity: "disk" });
    expect(t.memory.diskOf(forked.body.envId!).source).toEqual({ method: "volume-snapshot", handle });
    expect((await t.alice("DELETE", "/v1/environments/app")).status).toBe(200);
    expect(t.provider.calls.filter((c) => c.verb === "snapshotDelete").map((c) => (c.request as { handle: string }).handle)).toEqual([handle]);

    // The archive-bytes quota is for archives in the broker's store: a 10 GB disk (a Kubernetes default) is
    // the provider's, counted by number only, and the count is checked before the provider is asked.
    const big = await setup({ disk: { methods: ["volume-snapshot"], snapshots: true }, named: { max: 2, maxBytes: "5gb" } });
    await big.create("app");
    hooks.diskSize = 10_000_000_000;
    expect((await big.alice("POST", "/v1/environments/app/snapshots", { name: "whole", kind: "disk" })).status).toBe(201);
    expect((await big.alice("POST", "/v1/environments/app/snapshots", { name: "light-one" })).status).toBe(201);
    const third = await big.alice("POST", "/v1/environments/app/snapshots", { name: "whole-two", kind: "disk" });
    expect([third.status, third.body.error?.code]).toEqual([429, "quota_exceeded"]);
    expect(big.verbs().filter((v) => v.startsWith("snapshot"))).toEqual(["snapshotCreate"]);

    // A provider without disk snapshots says so, and names the light one instead.
    const light = await setup();
    await light.create("plain");
    const refused = await light.alice("POST", "/v1/environments/plain/snapshots", { name: "d", kind: "disk" });
    expect([refused.status, refused.body.error?.code]).toEqual([501, "unsupported"]);
    expect(refused.body.error?.message).toBe("plain cannot take a disk snapshot: its provider does not take disk snapshots. A light snapshot keeps the workspace and agent history: hangar snapshot save plain d");
  });
});

describe("fork", () => {
  it("is light on a provider that copies no disks: a snapshot taken now, restored into a new environment", async () => {
    const t = await setup();
    const source = await t.create("app");
    const plan = await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "app-copy", dryRun: true });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ name: "app-copy", method: "light", fidelity: "workspace", skipped: [] });
    expect(plan.body.environment).toBeUndefined();

    const forked = await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "app-copy" });
    expect(forked.status).toBe(202);
    expect(forked.body).toMatchObject({ name: "app-copy", method: "light", fidelity: "workspace", environment: { name: "app-copy" } });
    expect(forked.body.notes[0]).toContain("uncommitted work included");
    expect(forked.body.envId).not.toBe(source.envId);
    // Its own credential, and the source's state on its fresh disk.
    expect(t.tokens.get(forked.body.envId!)).not.toBe(t.tokens.get(source.envId));
    expect(await t.restoreFor(forked.body.envId!)).toBe(`archive of ${source.envId} #1`);
    // Nothing tried that could not work: no probe of a provider that advertises nothing, no create with a source.
    expect(t.verbs()).not.toContain("probe");
    expect(t.creates().filter((c) => c.source)).toEqual([]);

    const taken = await t.alice("POST", "/v1/environments/app:fork", { name: "app-copy" });
    expect([taken.status, taken.body.error?.code]).toEqual([409, "conflict"]);
    expect((await t.bob("POST", `/v1/environments/${source.envId}:fork`, { name: "mine" })).status).toBe(404);
  });

  it("by someone it is shared with: an admin saves (on its owner's quota), restores and forks (the fork and its copy theirs); a user or viewer none", async () => {
    const t = await setup({ named: { max: 1, maxBytes: "1mb" } });
    const env = await t.create("app");
    const share = async (role: string) => expect((await t.alice("POST", `/v1/environments/${env.envId}/shares`, { with: "bob", role })).status).toBe(200);
    for (const role of ["viewer", "user"]) {
      await share(role);
      for (const [method, path, body] of [
        ["POST", `/v1/environments/${env.envId}/snapshots`, { name: "mine" }],
        ["POST", `/v1/environments/${env.envId}:fork`, { name: "bobs-copy" }],
        ["POST", `/v1/environments/${env.envId}:restore`, { snapshot: "whatever" }],
      ] as const) {
        const refused = await t.bob(method, path, body);
        expect([refused.status, refused.body.error?.code], `${role}: ${path}`).toEqual([403, "forbidden"]);
      }
    }
    await share("admin");
    // Saved by bob, it is alice's: on her quota (one named snapshot), and the next is refused naming its owner.
    const saved = await t.bob<Snapshot>("POST", `/v1/environments/${env.envId}/snapshots`, { name: "by-bob" });
    expect([saved.status, saved.body.owner]).toEqual([201, "alice"]);
    expect(await t.broker.store.namedSnapshotUsage("alice")).toMatchObject({ count: 1 });
    const over = await t.bob("POST", `/v1/environments/${env.envId}/snapshots`, { name: "again" });
    expect([over.status, over.body.error?.message]).toEqual([429, expect.stringContaining("its owner has 1 named snapshots")]);
    expect((await t.bob("POST", `/v1/environments/${env.envId}:restore`, { snapshot: "by-bob" })).status).toBe(202);
    // A fork is bob's own environment, and so is the copy it starts from, which its restore step is served.
    const forked = await t.bob<ForkResponse>("POST", `/v1/environments/${env.envId}:fork`, { name: "bobs-copy" });
    expect(forked.status).toBe(202);
    expect(forked.body.environment).toMatchObject({ owner: "bob", name: "bobs-copy" });
    const copies = (await t.bob<Items<Snapshot>>("GET", `/v1/environments/${forked.body.envId}/snapshots`)).body.items;
    expect(copies.map((c) => [c.owner, c.reason])).toEqual([["bob", "fork"]]);
    expect(await t.restoreFor(forked.body.envId!)).toMatch(/^archive of /);
    expect((await t.alice("GET", `/v1/environments/${forked.body.envId}`)).status).toBe(404);
  });

  it("keeps the snapshot a light fork starts from as the fork's own, whatever the source prunes or deletes", async () => {
    const t = await setup({ keep: 2 });
    const source = await t.create("app");
    const forked = (await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy" })).body;
    // The source takes its periodic snapshots and keeps its newest two: the one the fork was taken from goes.
    const put = () => fetch(`${t.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(source.envId)}` }, body: "auto" });
    for (let i = 0; i < 3; i++) (t.advance(60_000), expect((await put()).status).toBe(201));
    expect(await t.restoreFor(forked.envId!)).toBe(`archive of ${source.envId} #1`);
    // From a named snapshot the source then deletes, likewise.
    const base = (await t.alice<Snapshot>("POST", "/v1/environments/app/snapshots", { name: "base" })).body;
    const fromNamed = (await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy-two", snapshot: "base" })).body;
    expect((await t.alice("DELETE", `/v1/snapshots/${base.id}`)).status).toBeLessThan(300);
    expect(await t.restoreFor(fromNamed.envId!)).toBe(`archive of ${source.envId} #2`);
    // Each fork's environment is told a snapshot is coming, so it waits for its credential and its copy.
    expect(t.creates().slice(-2).map((c) => c.hangar?.restore)).toEqual([true, true]);
    // The fork's copy is its own: listed under it, unnamed, so its own retention removes it in time.
    const forkSnapshots = async () => (await t.alice<Items<Snapshot>>("GET", `/v1/environments/${forked.envId}/snapshots`)).body.items;
    const copy = (await forkSnapshots())[0]!;
    expect((await forkSnapshots()).map((s) => [s.envId, s.name, s.reason])).toEqual([[forked.envId, undefined, "fork"]]);
    // Once the fork has a snapshot of its own, the copy goes: it does not sit outside any quota.
    t.advance(60_000);
    const own = await fetch(`${t.url}/v1/environment/snapshot?reason=pause`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(forked.envId!)}` }, body: "the fork's own" });
    expect(own.status).toBe(201);
    expect((await forkSnapshots()).map((s) => s.id)).toEqual([((await own.json()) as { id: string }).id]);
    expect((await forkSnapshots()).map((s) => s.id)).not.toContain(copy.id);
  });

  it("removes a fork's copy only once the fork has restored it, and never a snapshot of the user's own it restored", async () => {
    const t = await setup({ keep: 5 });
    await t.create("app");
    const put = (envId: string, reason: string, body: string) =>
      fetch(`${t.url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(envId)}` }, body });
    const listed = async (envId: string) => (await t.alice<Items<Snapshot>>("GET", `/v1/environments/${envId}/snapshots`)).body.items.map((s) => s.id);

    // A fork whose restore never happened (its restore step never asked) keeps its copy through its own uploads.
    const forked = (await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy" })).body;
    const [copy] = await listed(forked.envId!);
    t.advance(60_000);
    expect((await put(forked.envId!, "periodic", "the fork's own")).status).toBe(201);
    expect(await listed(forked.envId!)).toContain(copy!);
    expect(await t.restoreFor(forked.envId!)).toMatch(/^archive of /);
    // Once it has, the next one of its own replaces it.
    t.advance(60_000);
    expect((await put(forked.envId!, "periodic", "and again")).status).toBe(201);
    expect(await listed(forked.envId!)).not.toContain(copy!);

    // A user's own unnamed snapshot, restored by id, stays: it is theirs, not a copy the broker made.
    const own = await t.create("own");
    t.advance(60_000);
    const mine = ((await (await put(own.envId, "manual", "my own state")).json()) as { id: string }).id;
    expect((await t.alice("POST", "/v1/environments/own:restore", { snapshot: mine })).status).toBe(202);
    expect(await t.restoreFor(own.envId)).toBe("my own state");
    t.advance(60_000);
    expect((await put(own.envId, "periodic", "after the restore")).status).toBe(201);
    expect(await listed(own.envId)).toContain(mine);
  });

  it("whose snapshot copy fails leaves nothing behind, not even a deleted environment", async () => {
    const t = await setup();
    const env = await t.create("app");
    await t.alice("POST", "/v1/environments/app:pause", {});
    await fetch(`${t.url}/v1/environment/snapshot?reason=pause`, { method: "PUT", headers: { authorization: `Bearer ${t.tokens.get(env.envId)}` }, body: "paused state" });
    // The source's newest snapshot is in another kind of store than the broker's now: the copy is refused.
    await t.broker.store.db.query("update snapshots set store = 's3' where env_id = $1", [env.envId]);
    const forked = await t.alice("POST", "/v1/environments/app:fork", { name: "copy" });
    expect([forked.status, forked.body.error?.code]).toEqual([409, "conflict"]);
    expect((await t.alice<Items<Environment>>("GET", "/v1/environments?deleted=1")).body.items.map((e) => e.name)).not.toContain("copy");
    expect(t.verbs().filter((v) => v === "create" || v === "delete")).toEqual(["create", "create", "delete"]);
    // The name is free for the next try.
    await t.broker.store.db.query("update snapshots set store = 'filesystem' where env_id = $1", [env.envId]);
    expect((await t.alice("POST", "/v1/environments/app:fork", { name: "copy" })).status).toBe(202);
  });

  it("refuses when snapshots are off and the provider copies no disks, and says why", async () => {
    const t = await setup({ snapshots: false });
    await t.create("app");
    const refused = await t.alice("POST", "/v1/environments/app:fork", { name: "copy" });
    expect([refused.status, refused.body.error?.code]).toEqual([403, "policy_denied"]);
    expect(refused.body.error?.message).toContain("snapshots.enabled");
  });

  it("uses the best disk method the stored probe found available", async () => {
    const t = await setup({ disk: { methods: ["volume-clone", "volume-snapshot"] } });
    const source = await t.create("app");
    const forked = await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy" });
    expect(forked.body).toMatchObject({ method: "volume-clone", fidelity: "disk", skipped: [] });
    expect(t.memory.diskOf(forked.body.envId!).source).toEqual({ method: "volume-clone", envId: source.envId });
    // Probed once, the first time the scope was used; the result is stored and shown on the provider.
    expect(t.verbs().filter((v) => v === "probe")).toHaveLength(1);
    const view = (await t.alice<ProviderView>("GET", "/v1/providers/local")).body;
    expect(view.probes?.[0]?.results).toEqual({ "fork.volume-clone": { available: true }, "fork.volume-snapshot": { available: true } });
  });

  it("on a scope whose probe found the disk methods unavailable picks light, without a failed attempt", async () => {
    const t = await setup({ disk: { methods: ["volume-clone", "volume-snapshot"] } });
    t.memory.revoke("fork.volume-clone", "the storage class's provisioner is not a CSI driver, so it cannot clone");
    t.memory.revoke("fork.volume-snapshot", "no VolumeSnapshot API on this cluster (snapshot.storage.k8s.io)");
    await t.create("app");
    const checked = await t.root<{ probe: { results: Record<string, { available: boolean; reason?: string }> } }>("POST", "/v1/providers/local:check");
    expect(checked.body.probe.results["fork.volume-snapshot"]).toEqual({ available: false, reason: "no VolumeSnapshot API on this cluster (snapshot.storage.k8s.io)" });
    const before = t.provider.calls.length;
    const forked = await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy" });
    expect(forked.body).toMatchObject({
      method: "light",
      fidelity: "workspace",
      skipped: [
        { method: "volume-clone", reason: "the storage class's provisioner is not a CSI driver, so it cannot clone" },
        { method: "volume-snapshot", reason: "no VolumeSnapshot API on this cluster (snapshot.storage.k8s.io)" },
      ],
    });
    // One create, without a source: no attempt that was known to fail.
    const calls = t.provider.calls.slice(before);
    expect(calls.filter((c) => c.verb === "create").map((c) => (c.request as VerbRequest<"create">).source)).toEqual([undefined]);
  });

  it("checks a shared provider for an admin only, one probe at a time however many ask", async () => {
    const t = await setup({ disk: { methods: ["volume-clone", "volume-snapshot"] } });
    const refused = await t.bob("POST", "/v1/providers/local:check");
    expect([refused.status, refused.body.error?.message]).toEqual([403, "only an admin can check shared provider local; it is checked on its own once a day"]);
    expect(t.verbs()).not.toContain("probe");
    // A probe takes a while (a test disk, a clone, a snapshot): those asking meanwhile share it.
    hooks.slowProbe = true;
    const all = await Promise.all(Array.from({ length: 10 }, () => t.root<{ probe: { results: Record<string, unknown> } }>("POST", "/v1/providers/local:check")));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(new Set(all.map((r) => JSON.stringify(r.body.probe.results))).size).toBe(1);
    expect(t.verbs().filter((v) => v === "probe")).toHaveLength(1);
  });

  it("falls back in the same request when a method stopped working after the probe, and probes again", async () => {
    const t = await setup({ disk: { methods: ["volume-clone", "volume-snapshot"] } });
    await t.create("app");
    // Probed while everything worked.
    expect((await t.root("POST", "/v1/providers/local:check")).status).toBe(200);
    const stored = await t.broker.probes.get({ providerScope: "shared", providerOwner: "", provider: "local" });
    expect(stored?.results["fork.volume-clone"]).toEqual({ available: true });
    // Then RBAC is revoked: the stored result is stale.
    t.memory.revoke("fork.volume-clone", "RBAC: cannot create persistentvolumeclaims with a dataSource in hangar-alice");
    t.memory.revoke("fork.volume-snapshot", "RBAC: cannot create volumesnapshots in hangar-alice");
    t.advance(1000);
    const forked = await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy" });
    expect(forked.status).toBe(202);
    expect(forked.body).toMatchObject({
      method: "light",
      skipped: [
        { method: "volume-clone", reason: "RBAC: cannot create persistentvolumeclaims with a dataSource in hangar-alice" },
        { method: "volume-snapshot", reason: "RBAC: cannot create volumesnapshots in hangar-alice" },
      ],
    });
    expect(forked.body.environment?.name).toBe("copy");
    // Each disk method tried once (the provider said unsupported), then light.
    expect(t.creates().slice(1).map((c) => c.source?.method ?? "light")).toEqual(["volume-clone", "volume-snapshot", "light"]);
    // The scope was probed again, and now says what the provider found.
    await t.broker.probesSettled();
    const again = await t.broker.probes.get({ providerScope: "shared", providerOwner: "", provider: "local" });
    expect(again?.stale).toBe(false);
    expect(Date.parse(again!.checkedAt)).toBeGreaterThanOrEqual(Date.parse(stored!.checkedAt));
    expect(again?.results["fork.volume-snapshot"]).toEqual({ available: false, reason: "RBAC: cannot create volumesnapshots in hangar-alice" });
    // The next fork goes straight to light.
    const before = t.creates().length;
    expect((await t.alice<ForkResponse>("POST", "/v1/environments/app:fork", { name: "copy-two" })).body.method).toBe("light");
    expect(t.creates().slice(before).map((c) => c.source?.method ?? "light")).toEqual(["light"]);
  });
});
