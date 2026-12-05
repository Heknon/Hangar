import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { Policy, type Environment, type MoveResult, type Template } from "@islet/protocol";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { dockerProvider } from "../../../../providers/docker/src/index.ts";
import { sshProvider } from "../../../../providers/ssh/src/index.ts";
import { startBroker } from "../server.ts";
import { AgentFileConfig } from "../agent/config.ts";
import { api, readAudit, spyClient, tempDir, testBroker, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

/**
 * Moving an environment between providers (next.md section 19), what review round 1 found (rv-w6-4b-mv E1-E6,
 * and the Docker experiment's lost writes, B3, here with the memory provider): what a move refuses, the dry run
 * included; that a running one moves what it wrote until its pause; and what a broker that dies mid-move leaves.
 * The happy path and the target failing are networks.test.ts's; across real providers, test/networks.e2e.test.ts.
 */

setDefaultTimeout(30_000);
const policy = (extra: Record<string, unknown> = {}) => Policy.parse({ ...testPolicy({ running: 50, total: 50 }), snapshots: { enabled: true }, ...extra });
const memory = () => spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
type Spy = ReturnType<typeof memory>;

/** An environment's credential, as its create was given it (the latest create on `spy`). */
const tokenOf = (spy: Spy, i = -1) => (spy.calls.filter((c) => c.verb === "create").at(i)!.request as { islet: { token: string } }).islet.token;
/** A light snapshot uploaded with the environment's credential, as its control runtime does. */
async function upload(url: string, credential: string, reason = "manual", body = "archive") {
  const response = await fetch(`${url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${credential}`, "content-type": "application/gzip" }, body });
  expect(response.status).toBe(201);
}
/** What the target's restore step is served, with the credential its create was given. */
async function restored(url: string, credential: string) {
  const response = await fetch(`${url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${credential}` } });
  return response.status === 200 ? await response.text() : `HTTP ${response.status}`;
}
const verbs = (spy: Spy, verb: string) => spy.calls.filter((c) => c.verb === verb).map((c) => (c.request as { envId?: string }).envId);
/** A client that answers `verb` with what `fn` says, and passes the rest on. */
function wrap(inner: ProviderClient, fn: (verb: string, request: unknown, next: () => Promise<unknown>) => Promise<unknown>): ProviderClient {
  return { description: inner.description, call: ((verb: string, request: unknown) => fn(verb, request, () => inner.call(verb as never, request as never))) as ProviderClient["call"] };
}

describe("a move refuses, and its dry run says so", () => {
  it("one that would put a network across providers under networks.crossProvider: false (E1)", async () => {
    const a = memory();
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy({ networks: { crossProvider: false } }) });
    try {
      const alice = t.as(TOKENS.alice);
      await alice("POST", "/v1/networks", { name: "n1" });
      for (const name of ["one", "two"]) {
        expect((await alice("POST", "/v1/environments", { name, provider: "a" })).status).toBe(202);
        expect((await alice("POST", "/v1/networks/n1/members", { env: name })).status).toBe(200);
      }
      await upload(t.url, tokenOf(a));
      await alice("POST", "/v1/environments/two:pause", {});
      for (const dryRun of [true, false]) {
        const out = await alice<{ error: { message: string } }>("POST", "/v1/environments/two:move", { provider: "c", dryRun });
        expect([out.status, out.body.error.message]).toEqual([403, expect.stringContaining("networks.crossProvider: false")]);
      }
      expect(verbs(c, "create")).toEqual([]);
      const members = (await alice<{ members: { name: string; provider: string }[] }>("GET", "/v1/networks/n1")).body.members;
      expect(members.map((m) => m.provider)).toEqual(["a", "a"]);
    } finally {
      await t.close();
    }
  }, 30_000);

  it("a person's environment onto someone else's own provider, even by an admin sharee (E2)", async () => {
    const a = memory();
    const bobs = memory();
    const t = await testBroker({ providers: { a }, policy: policy() });
    try {
      const providers = t.broker.providers;
      const resolve = providers.resolve.bind(providers);
      providers.resolve = async (user, name) => (name === "bobs" && user.id === "bob" ? { scope: "user", owner: "bob", name: "bobs", client: bobs } : resolve(user, name));
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "private", provider: "a" })).body.envId;
      await upload(t.url, tokenOf(a));
      await alice("POST", `/v1/environments/${env}:pause`, {});
      await alice("POST", `/v1/environments/${env}/shares`, { with: "bob", role: "admin" });
      for (const dryRun of [true, false]) {
        const out = await t.as(TOKENS.bob)<{ error: { message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "bobs", dryRun });
        expect([out.status, out.body.error.message]).toEqual([403, expect.stringContaining("only its owner moves it onto a provider of their own")]);
      }
      expect(verbs(bobs, "create")).toEqual([]);
      expect((await alice<{ provider: string }>("GET", `/v1/environments/${env}`)).body.provider).toBe("a");
    } finally {
      await t.close();
    }
  });

  it("the same way in the dry run as for real: no snapshot to move from, or a target that cannot keep the envId (E3)", async () => {
    const a = memory();
    const c = memory();
    const ssh = spyClient(inProcessClient(sshProvider({ hosts: [{ name: "h0", address: "h0.internal", user: "islet", publishHost: "h0.lan" }], bundleDir: "/opt/b", knownHostsFile: "/kh" }, { runnerFor: () => (async () => { throw new Error("no hosts in this test"); }) as never, logger: silentLogger })));
    const t = await testBroker({ providers: { a, c, ssh }, policy: policy() });
    try {
      const alice = t.as(TOKENS.alice);
      await alice("POST", "/v1/environments", { name: "nosnap", provider: "a" });
      await alice("POST", "/v1/environments/nosnap:pause", {});
      const outcomes = [];
      for (const dryRun of [true, false]) {
        const out = await alice<{ error: { message: string; retryable: boolean } }>("POST", "/v1/environments/nosnap:move", { provider: "c", dryRun });
        outcomes.push([out.status, out.body.error.retryable, out.body.error.message]);
      }
      expect(outcomes[0]).toEqual(outcomes[1]!);
      expect(outcomes[0]).toEqual([409, false, expect.stringContaining("has no snapshot to move from")]);

      await alice("POST", "/v1/environments", { name: "tossh", provider: "a" });
      await upload(t.url, tokenOf(a));
      await alice("POST", "/v1/environments/tossh:pause", {});
      const shown = [];
      for (const dryRun of [true, false]) {
        const out = await alice<{ error: { code: string; message: string } }>("POST", "/v1/environments/tossh:move", { provider: "ssh", dryRun });
        shown.push([out.status, out.body.error.code, out.body.error.message]);
      }
      expect(shown[0]).toEqual(shown[1]!);
      expect(shown[0]).toEqual([501, "unsupported", expect.stringContaining("cannot keep tossh's envId")]);
      // Nothing was asked of the target but what it can do, and the source was never paused or deleted for it.
      expect(ssh.calls.map((call) => call.verb).filter((verb) => verb !== "capabilities")).toEqual([]);
      expect(a.calls.filter((call) => call.verb === "delete")).toEqual([]);
      // Providers say whether they take a moved environment, so a client can leave the others out.
      const listed = await alice<{ items: { name: string; adoptsEnvId?: boolean }[] }>("GET", "/v1/providers");
      expect(Object.fromEntries(listed.body.items.map((p) => [p.name, !!p.adoptsEnvId]))).toMatchObject({ a: true, c: true, ssh: false });
      // And which envIds they take, so a client leaves out one that would refuse this envId (review round 3).
      expect((listed.body.items as { name: string; envIds?: unknown }[]).find((p) => p.name === "a")?.envIds).toEqual({ hosted: true, maxLength: 64 });
    } finally {
      await t.close();
    }
  }, 30_000);

  it("onto a provider that would refuse its envId's form, in the dry run as for real, before anything is made there (review round 2)", async () => {
    // An environment from ssh: its envId names its host (env-<host>-<id>). Stood in for by a memory provider.
    const inner = memory();
    const fromSsh = spyClient(wrap(inner, (verb, request, next) => (verb === "create" && (request as { envId?: string }).envId === undefined ? inner.call("create", { ...(request as object), envId: "env-h0-abc1" } as never) : next())));
    // A provider from before providers said which envIds they take (no `envIds`): it takes env-<id> only.
    const plainInner = memory();
    const plain = spyClient(wrap(plainInner, async (verb, request, next) => {
      if (verb === "capabilities") {
        const { envIds: _said, ...older } = (await next()) as { envIds?: unknown };
        return older;
      }
      if (verb === "create" && !/^env-[a-z0-9]{1,32}$/.test((request as { envId?: string }).envId ?? "env-x")) throw new Error("envId is not one this provider gives");
      return next();
    }));
    // Docker, which says it takes the ssh form too (nothing is created on it: a dry run).
    const docker = spyClient(inProcessClient(dockerProvider({ namePrefix: "islet-move-test", bundleDir: "/nonexistent" } as never, { logger: silentLogger })));
    const t = await testBroker({ providers: { ssh: fromSsh, plain, docker }, policy: policy() });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "onssh", provider: "ssh" })).body.envId;
      expect(env).toBe("env-h0-abc1");
      await upload(t.url, tokenOf(inner));
      await alice("POST", `/v1/environments/${env}:pause`, {});
      const shown = [];
      for (const dryRun of [true, false]) {
        const out = await alice<{ error?: { code: string; message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "plain", dryRun });
        shown.push([out.status, out.body.error?.code, out.body.error?.message]);
      }
      expect(shown[0]).toEqual(shown[1]!);
      expect(shown[0]).toEqual([501, "unsupported", "provider plain cannot take onssh's envId env-h0-abc1, which its shares, ports, networks and identity hang on: it takes envIds like env-<id>, up to 36 characters. Fork it there instead: islet fork onssh <name> --provider plain"]);
      expect(plain.calls.map((call) => call.verb).filter((verb) => verb !== "capabilities")).toEqual([]);
      expect([(await t.broker.store.getEnv(env))!.provider, fromSsh.calls.filter((call) => call.verb === "delete").length]).toEqual(["ssh", 0]);
      // Docker takes it: its dry run says what would move.
      const dry = await alice<MoveResult>("POST", `/v1/environments/${env}:move`, { provider: "docker", dryRun: true });
      expect([dry.status, dry.body.fidelity]).toEqual([200, "workspace"]);
      expect(docker.calls.map((call) => call.verb).filter((verb) => verb !== "capabilities")).toEqual([]);
    } finally {
      await t.close();
    }
  }, 30_000);

  it("one with zones, which would stay behind (E5)", async () => {
    const a = memory();
    const c = memory();
    const templates = new Map<string, Template>([
      ...testTemplates(),
      ["perf", { name: "perf", spec: { image: "registry.internal/base:1", customizations: { islet: { zones: { kinds: ["namespace"], max: { cpus: 32, memory: "64gb", count: 3 } } } } } }],
    ]);
    const zonePolicy = Policy.parse({
      ...testPolicy({ running: 5, total: 20 }),
      snapshots: { enabled: true },
      zones: { approvers: ["root"], rules: [{ name: "r", match: { users: ["alice"], templates: ["perf"] }, targets: [{ mode: "dynamic", maxPerEnv: 3, quota: { cpus: 8, memory: "16gb" } }], approvers: ["bob"], maxLifetime: "24h", onMaxLifetime: { agentResponse: "15m", approvalResponse: "4h" } }] },
    });
    const t = await testBroker({ providers: { a, c }, policy: zonePolicy, templates });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { template: "perf", provider: "a" })).body.envId;
      const credential = tokenOf(a);
      const zone = await fetch(`${t.url}/v1/environment/zones`, { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify({ size: { cpus: 4, memory: "8gb" }, reason: "load test" }) });
      const { zoneId } = (await zone.json()) as { zoneId: string };
      await upload(t.url, credential);
      await alice("POST", `/v1/environments/${env}:pause`, {});
      for (const dryRun of [true, false]) {
        const out = await alice<{ error: { message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "c", dryRun });
        expect([out.status, out.body.error.message]).toEqual([409, expect.stringContaining(`a zone (${zoneId})`)]);
        expect(out.body.error.message).toContain("release it first");
      }
      expect(verbs(c, "create")).toEqual([]);
    } finally {
      await t.close();
    }
  });
});

describe("a running environment's move", () => {
  /** Provider a uploads a light snapshot as it pauses, as an environment's control runtime does when it stops. */
  function pausingWithSnapshot(state: { url: string; credential: string; body: string; skip: boolean }) {
    const inner = memory();
    const client = spyClient(wrap(inner, async (verb, _request, next) => {
      if (verb === "pause" && !state.skip && state.credential) await upload(state.url, state.credential, "stop", state.body);
      return next();
    }));
    return client;
  }

  it("is paused first and moves the snapshot its pause took, so what it wrote until then moves too (B3)", async () => {
    const state = { url: "", credential: "", body: "written-before-the-pause", skip: false };
    const a = pausingWithSnapshot(state);
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy() });
    state.url = t.url;
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "busy", provider: "a" })).body.envId;
      state.credential = tokenOf(a);
      // An older snapshot, which a move must not use.
      await upload(t.url, state.credential, "manual", "older");
      const moved = await alice<MoveResult>("POST", `/v1/environments/${env}:move`, { provider: "c" });
      expect(moved.status).toBe(200);
      expect(moved.body.notes.join(" ")).toContain("paused first");
      expect(a.calls.map((call) => call.verb).filter((verb) => verb === "pause" || verb === "delete")).toEqual(["pause", "delete"]);
      expect(await restored(t.url, tokenOf(c))).toBe("written-before-the-pause");
      const view = await alice<Environment>("GET", `/v1/environments/${env}`);
      expect([view.body.provider, view.body.state, view.body.phase]).toEqual(["c", "ready", undefined]);
    } finally {
      await t.close();
    }
  });

  it("fails, and the source runs again, when its pause took no snapshot (B3)", async () => {
    const state = { url: "", credential: "", body: "", skip: true };
    const a = pausingWithSnapshot(state);
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy(), moveTimeoutMs: 1000 });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "nosnap", provider: "a" })).body.envId;
      await upload(t.url, tokenOf(a), "manual", "older");
      const moved = await alice<{ error: { message: string; retryable: boolean } }>("POST", `/v1/environments/${env}:move`, { provider: "c" });
      expect([moved.status, moved.body.error.retryable, moved.body.error.message]).toEqual([409, false, expect.stringContaining("took no snapshot as it paused")]);
      expect(verbs(c, "create")).toEqual([]);
      expect(a.calls.map((call) => call.verb).filter((verb) => ["pause", "resume", "delete"].includes(verb))).toEqual(["pause", "resume"]);
      const view = await alice<Environment>("GET", `/v1/environments/${env}`);
      expect([view.body.provider, view.body.phase]).toEqual(["a", undefined]);
      expect((await t.broker.store.getEnv(env))!.move).toBeUndefined();
    } finally {
      await t.close();
    }
  });

  it("finds its pause's snapshot by id, not by the clock: one stamped before the pause began still counts (review round 2)", async () => {
    // The broker that serves the upload can run behind the one that pauses: here the clock steps back a minute
    // as the pause begins, so the snapshot's time is earlier than the pause's.
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const state = { url: "", credential: "", body: "written-before-the-pause", skip: false };
    const inner = pausingWithSnapshot(state);
    const a = spyClient(wrap(inner, async (verb, _request, next) => {
      if (verb === "pause") clock -= 60_000;
      return next();
    }));
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy(), moveTimeoutMs: 1000, now: () => clock });
    state.url = t.url;
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "skewed", provider: "a" })).body.envId;
      state.credential = tokenOf(inner);
      await upload(t.url, state.credential, "manual", "older");
      const moved = await alice<MoveResult>("POST", `/v1/environments/${env}:move`, { provider: "c" });
      expect(moved.status).toBe(200);
      expect(await restored(t.url, tokenOf(c))).toBe("written-before-the-pause");
    } finally {
      await t.close();
    }
  });
});

describe("an archived environment's move", () => {
  it("moves the snapshot it was archived with, which a resume would restore, not a newer one (review round 2)", async () => {
    const hooks = { failCreate: false };
    const inner = memory();
    const a = spyClient(wrap(inner, (verb, _request, next) => (verb === "create" && hooks.failCreate ? Promise.reject(new Error("no capacity")) : next())));
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy() });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "chosen", provider: "a" })).body.envId;
      const good = await fetch(`${t.url}/v1/environment/snapshot?reason=manual`, { method: "PUT", headers: { authorization: `Bearer ${tokenOf(inner)}`, "content-type": "application/gzip" }, body: "the-chosen-one" });
      const goodId = ((await good.json()) as { id: string }).id;
      await Bun.sleep(5);
      await upload(t.url, tokenOf(inner), "manual", "a-newer-one");
      // A restore of the older one whose create fails leaves it archived on that snapshot.
      hooks.failCreate = true;
      await alice("POST", `/v1/environments/${env}:restore`, { snapshot: goodId });
      hooks.failCreate = false;
      expect((await t.broker.store.getEnv(env))!.pause?.archived?.snapshot).toBe(goodId);
      const dry = await alice<MoveResult>("POST", `/v1/environments/${env}:move`, { provider: "c", dryRun: true });
      expect(dry.body.notes.join(" ")).toContain(`It moves from snapshot ${goodId}, the one it was archived with`);
      const moved = await alice<MoveResult>("POST", `/v1/environments/${env}:move`, { provider: "c" });
      expect(moved.status).toBe(200);
      expect(await restored(t.url, tokenOf(c))).toBe("the-chosen-one");
    } finally {
      await t.close();
    }
  });
});

describe("a move's old copy", () => {
  it("that could not be deleted stays recorded, shows as a problem, and recovery deletes it (E4)", async () => {
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const inner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const hook = { failDelete: false };
    const a = spyClient(wrap(inner, (verb, _request, next) => (verb === "delete" && hook.failDelete ? Promise.reject(new Error("connection reset")) : next())));
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy(), now: () => clock });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "two-homes", provider: "a" })).body.envId;
      await upload(t.url, tokenOf(a));
      await alice("POST", `/v1/environments/${env}:pause`, {});
      hook.failDelete = true;
      expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "c" })).status).toBe(200);
      expect((await inner.call("status", { envId: env })).state).toBe("paused");
      const view = await alice<Environment>("GET", `/v1/environments/${env}`);
      expect(view.body.provider).toBe("c");
      expect(view.body.problem).toMatchObject({ phase: "move", retryable: true, message: expect.stringContaining("old copy on a was not deleted yet"), detail: expect.stringContaining("connection reset") });
      // Recovery tries again once it is due; until the old copy goes, the record stays.
      clock += 10 * 60_000;
      await t.broker.recover();
      expect((await t.broker.store.getEnv(env))!.move).toMatchObject({ phase: "source_delete", attempts: 2 });
      hook.failDelete = false;
      clock += 10 * 60_000;
      await t.broker.recover();
      expect((await t.broker.store.getEnv(env))!.move).toBeUndefined();
      expect(await inner.call("status", { envId: env }).then(() => "still there", (error: { code: string }) => error.code)).toBe("not_found");
      expect((await alice<Environment>("GET", `/v1/environments/${env}`)).body.problem).toBeUndefined();
    } finally {
      await t.close();
    }
  });
});

describe("a moved environment's cost (phase 7 with 4b)", () => {
  it("is its new provider's from the move on: priced there, and the ledger's open interval names it", async () => {
    const a = memory();
    const c = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } })));
    const t = await testBroker({ providers: { a, c }, policy: policy() });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "priced-there", provider: "a" })).body.envId;
      expect((await t.broker.store.getEnv(env))!.cost).toBeUndefined();
      await upload(t.url, tokenOf(a));
      await alice("POST", `/v1/environments/${env}:pause`, {});
      expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "c" })).status).toBe(200);
      expect((await t.broker.store.getEnv(env))!.cost).toMatchObject({ currency: "USD", source: "bundled" });
      const open = await t.broker.store.db.query<{ provider: string; state: string }>("select provider, state from cost_ledger where env_id = $1 and ended_at is null", [env]);
      expect(open.rows).toEqual([{ provider: "c", state: "ready" }]);
    } finally {
      await t.close();
    }
  });
});

describe("a broker that dies mid-move", () => {
  /** Two brokers on one database: the first hangs in the move, the second's clock is past the first's lease. */
  async function twoBrokers(hangOn: "create" | "status") {
    const a = memory();
    const cInner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const hang = { on: false };
    const c = spyClient(wrap(cInner, (verb, _request, next) => (verb === hangOn && hang.on ? new Promise(() => {}) : next())));
    const db = testDb();
    const dataDir = tempDir();
    const options = { db, providers: { a, c }, policy: policy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger } as const;
    const first = await startBroker(testConfig(dataDir), options);
    const alice1 = api(first.url, TOKENS.alice);
    const env = (await alice1<{ envId: string }>("POST", "/v1/environments", { name: "crashy", provider: "a" })).body.envId;
    await upload(first.url, tokenOf(a));
    await alice1("POST", `/v1/environments/${env}:pause`, {});
    hang.on = true;
    void alice1("POST", `/v1/environments/${env}:move`, { provider: "c" }).catch(() => undefined);
    const deadline = Date.now() + 5000;
    while ((await first.broker.store.getEnv(env))!.provider !== "c" || !(hangOn === "create" ? c.calls.some((x) => x.verb === "create") : c.calls.some((x) => x.verb === "status"))) {
      if (Date.now() > deadline) throw new Error("the move did not get to its target");
      await Bun.sleep(20);
    }
    const clock = Date.now() + 5 * 60_000;
    const second = await startBroker(testConfig(dataDir), { ...options, now: () => clock });
    hang.on = false;
    return { a, c, cInner, env, first, second, alice: api(second.url, TOKENS.alice), dataDir };
  }

  it("leaves the environment where it was, never deleted, and the next lease holder rolls it back (E6)", async () => {
    const { a, cInner, env, first, second, alice, dataDir } = await twoBrokers("create");
    try {
      // The row points at c, which never got it: still the environment, moving, not deleted.
      const seen = await alice<Environment>("GET", `/v1/environments/${env}`);
      expect([seen.status, seen.body.state, seen.body.phase]).toEqual([200, "paused", "moving"]);
      const listed = await alice<{ items: { envId: string; state: string }[] }>("GET", "/v1/environments");
      expect(listed.body.items.filter((i) => i.envId === env).map((i) => i.state)).toEqual(["paused"]);
      expect((await second.broker.store.getEnv(env))!.state).toBe("paused");
      // Anything that takes the lease settles it first: back to a, where it resumes.
      const resumed = await alice<Environment>("POST", `/v1/environments/${env}:resume`, {});
      expect(resumed.status).toBe(202);
      const after = await alice<Environment>("GET", `/v1/environments/${env}`);
      expect([after.body.provider, after.body.phase]).toEqual(["a", undefined]);
      expect((await second.broker.store.getEnv(env))!.move).toBeUndefined();
      expect(verbs(a, "delete")).toEqual([]);
      expect(await cInner.call("status", { envId: env }).then(() => "there", (error: { code: string }) => error.code)).toBe("not_found");
      expect(readAudit(dataDir).filter((e) => e.action === "move.settle").map((e) => e.result)).toEqual(["rollback"]);
    } finally {
      void first.close().catch(() => undefined);
      await second.close();
    }
  }, 30_000);

  it("goes forward when the target was ready, and the old copy goes (E6)", async () => {
    const { a, env, first, second, alice, dataDir } = await twoBrokers("status");
    try {
      // Recovery's pass settles it too, with no one asking.
      await second.broker.recover();
      const after = await alice<Environment>("GET", `/v1/environments/${env}`);
      expect([after.body.provider, after.body.state, after.body.phase]).toEqual(["c", "ready", undefined]);
      expect(verbs(a, "delete")).toEqual([env]);
      expect((await second.broker.store.getEnv(env))!.move).toBeUndefined();
      expect(readAudit(dataDir).filter((e) => e.action === "move.settle").map((e) => e.result)).toEqual(["forward"]);
    } finally {
      void first.close().catch(() => undefined);
      await second.close();
    }
  }, 30_000);
});

describe("a move whose target refuses its create (r2 walk2)", () => {
  it("deletes nothing there: two providers on one backend (one docker daemon and name prefix) keep the source", async () => {
    // Two providers over one memory provider, as two docker providers with one ISLET_DOCKER_NAME_PREFIX on one
    // daemon: the target sees the source's environment under the envId, and refuses with "still exists".
    const backend = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const a = spyClient(backend);
    const b = spyClient(backend);
    const t = await testBroker({ providers: { a, b }, policy: policy() });
    try {
      const alice = t.as(TOKENS.alice);
      const env = (await alice<Environment>("POST", "/v1/environments", { name: "api", provider: "a" })).body;
      await upload(t.url, tokenOf(a));
      await alice("POST", `/v1/environments/${env.envId}:pause`, {});
      const out = await alice<{ error: { code: string; message: string } }>("POST", `/v1/environments/${env.envId}:move`, { provider: "b" });
      expect([out.status, out.body.error.message]).toEqual([409, `environment ${env.envId} still exists`]);
      // Nothing was deleted on the target, which would have deleted the source.
      expect(verbs(b, "delete")).toEqual([]);
      const status = (await a.call("status", { envId: env.envId } as never)) as { state: string };
      expect(status.state).toBe("paused");
      const after = (await alice<Environment>("GET", `/v1/environments/${env.envId}`)).body;
      expect([after.provider, after.state]).toEqual(["a", "paused"]);
      // And it resumes where it was.
      expect((await alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(202);
    } finally {
      await t.close();
    }
  });

  it("is refused up front where it can be: agent.yaml and broker.yaml take no two docker providers with one name prefix", () => {
    const docker = (env: Record<string, string> = {}) => ({ cli: ["islet", "provider", "serve", "docker"], env, inheritEnv: false });
    const same = AgentFileConfig.safeParse({ providers: { adock: docker(), adock2: docker() } });
    expect(same.success).toBe(false);
    expect(same.error?.issues[0]?.message).toContain("providers adock and adock2 are docker providers on one daemon with one name prefix (islet)");
    expect(() => testConfig(tempDir(), { providers: { a: docker({ ISLET_DOCKER_NAME_PREFIX: "x" }), b: docker({ ISLET_DOCKER_NAME_PREFIX: "x" }) } })).toThrow(/providers a and b are docker providers on one daemon with one name prefix \(x\)/);
    // Another prefix, or another daemon: fine.
    expect(AgentFileConfig.safeParse({ providers: { adock: docker(), adock2: docker({ ISLET_DOCKER_NAME_PREFIX: "islet-two" }) } }).success).toBe(true);
    expect(AgentFileConfig.safeParse({ providers: { adock: docker(), remote: docker({ DOCKER_HOST: "ssh://build" }) } }).success).toBe(true);
  });
});

describe("what a light move or fork says it carries (r2 nit)", () => {
  it("names what the snapshot holds, and warns about /workspace when there is no repository", async () => {
    const a = memory();
    const c = memory();
    const t = await testBroker({ providers: { a, c }, policy: policy() });
    try {
      const alice = t.as(TOKENS.alice);
      await alice("POST", "/v1/environments", { name: "bare", provider: "a" });
      await alice("POST", "/v1/environments", { name: "repo", provider: "a", repo: { url: "https://git.example.com/app.git" }, useRepoConfig: false });
      for (const [i, name] of ["bare", "repo"].entries()) {
        await upload(t.url, tokenOf(a, i));
        await alice("POST", `/v1/environments/${name}:pause`, {});
      }
      const bare = (await alice<MoveResult>("POST", "/v1/environments/bare:move", { provider: "c", dryRun: true })).body;
      expect(bare.carries).toBe("what its runtimes keep");
      expect(bare.notes).toContain("It has no repository, so nothing else in /workspace is carried: files written there stay behind, and are deleted with the old copy once the move is done. Copy out what you need first.");
      const repo = (await alice<MoveResult>("POST", "/v1/environments/repo:move", { provider: "c", dryRun: true })).body;
      expect(repo.carries).toStartWith("the repository's files with their uncommitted work");
      expect(repo.notes.join("\n")).not.toContain("/workspace");
      const fork = (await alice<{ carries?: string; notes: string[] }>("POST", "/v1/environments/bare:fork", { name: "bare2", provider: "c", dryRun: true })).body;
      expect(fork.carries).toBe(bare.carries);
      expect(fork.notes).toContain("It has no repository, so nothing else in /workspace is carried: files written there stay behind, in bare.");
    } finally {
      await t.close();
    }
  });
});
