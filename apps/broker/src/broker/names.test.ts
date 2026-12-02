import { afterEach, describe, expect, it } from "bun:test";
import { EnvironmentName, Policy, ProviderInput, TemplateInput, type Environment, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, readAudit, readEvents, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS, shareEnv } from "../testkit.ts";
import { generatedName } from "./names.ts";

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup() {
  const dataDir = tempDir();
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } });
  const broker = await startBroker(testConfig(dataDir), { db: testDb(), providers: { local: provider }, policy, templates: testTemplates(), eventPollMs: 20, reaper: false });
  running.push(broker);
  const alice = api(broker.url, TOKENS.alice);
  const create = async (body: Record<string, unknown> = {}) => (await alice<Environment>("POST", "/v1/environments", { template: "default", ...body })).body;
  return { ...broker, dataDir, provider, alice, bob: api(broker.url, TOKENS.bob), root: api(broker.url, TOKENS.root), create };
}

const path = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;

describe("environment names", () => {
  it("follow the syntax: lowercase words joined by single hyphens, never shaped like an envId", () => {
    for (const ok of ["a", "my-app", "x1", "a".repeat(39), "2-fast"]) expect(EnvironmentName.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["", "-a", "a-", "a--b", "My-App", "a_b", "a".repeat(40), "env-123", "env-my-app", "snap-1", "z-abc", "a/b"]) expect(EnvironmentName.safeParse(bad).success, bad).toBe(false);
    for (let i = 0; i < 50; i++) expect(EnvironmentName.parse(generatedName(i % 10))).toMatch(/^[a-z]+-[a-z]+(-[0-9a-f]{4})?$/);
  });

  it("never let a provider or template be named like an id either", () => {
    for (const bad of ["env-legacy", "snap-1", "z-team"]) {
      expect(ProviderInput.shape.name.safeParse(bad).success, bad).toBe(false);
      expect(TemplateInput.shape.name.safeParse(bad).success, bad).toBe(false);
    }
    for (const ok of ["envoy", "zone-a", "snapshots-store", "my-cluster"]) {
      expect(ProviderInput.shape.name.safeParse(ok).success, ok).toBe(true);
      expect(TemplateInput.shape.name.safeParse(ok).success, ok).toBe(true);
    }
  });

  it("are given or generated, unique per owner, and refused when malformed", async () => {
    const t = await setup();
    const named = await t.create({ name: "my-app" });
    expect(named.name).toBe("my-app");
    const generated = await t.create();
    expect(generated.name).toMatch(/^[a-z]+-[a-z]+$/);

    const taken = await t.alice("POST", "/v1/environments", { template: "default", name: "my-app" });
    expect([taken.status, taken.body.error?.code, taken.body.error?.path]).toEqual([409, "conflict", "name"]);
    const malformed = await t.alice("POST", "/v1/environments", { template: "default", name: "env-x" });
    expect([malformed.status, malformed.body.error?.code]).toEqual([400, "invalid_spec"]);
    // The refused create made nothing on the provider.
    expect(t.provider.calls.filter((c) => c.verb === "create")).toHaveLength(2);
    // Another owner has names of their own.
    expect((await t.bob<Environment>("POST", "/v1/environments", { template: "default", name: "my-app" })).body.name).toBe("my-app");
    // Search finds names.
    expect((await t.alice<{ items: Environment[] }>("GET", "/v1/environments?q=my-a")).body.items.map((e) => e.envId)).toEqual([named.envId]);
  });

  it("address every {id} route: an envId, then the caller's name, then owner/name when shared", async () => {
    const t = await setup();
    const env = await t.create({ name: "my-app" });
    // Admin: bob pauses it below.
    await shareEnv(t.broker.store, env.envId, ["bob"], "admin");
    const other = await t.create({ name: "secret-app" });

    expect((await t.alice<Environment>("GET", path("my-app"))).body.envId).toBe(env.envId);
    expect((await t.alice<Environment>("GET", path(env.envId))).body.name).toBe("my-app");
    expect((await t.alice<Environment>("GET", path("alice/my-app"))).body.envId).toBe(env.envId);
    expect((await t.bob<Environment>("GET", path("alice/my-app"))).body.envId).toBe(env.envId);
    // A bare name is the caller's own; another owner's unshared one does not exist for them.
    expect((await t.bob("GET", path("my-app"))).status).toBe(404);
    expect((await t.bob("GET", path("alice/secret-app"))).status).toBe(404);
    expect((await t.root<Environment>("GET", path("alice/secret-app"))).body.envId).toBe(other.envId);

    expect((await t.bob<Environment>("POST", path("alice/my-app", ":pause"), {})).body.state).toMatch(/^paus/);
    expect((await t.alice<Environment>("POST", path("my-app", ":resume"), {})).body.envId).toBe(env.envId);
    expect((await t.alice("POST", path("my-app", ":connect"))).status).toBe(200);
    expect((await t.alice("GET", path("my-app", "/snapshots"))).status).toBe(200);
    expect((await t.alice("GET", path("my-app", "/zones"))).status).toBe(200);
    const events = await readEvents(`${t.url}${path("my-app", "/events")}`, TOKENS.alice, (e) => e.state === "ready");
    expect(events.at(-1)!.envId).toBe(env.envId);
    // Provider calls and the audit trail use the envId, never the name.
    expect(t.provider.calls.filter((c) => c.verb === "pause" || c.verb === "resume" || c.verb === "connect").map((c) => (c.request as { envId: string }).envId)).toEqual([env.envId, env.envId, env.envId]);
    const audit = readAudit(t.dataDir).filter((e) => ["pause", "resume", "connect"].includes(e.action));
    expect(audit.map((e) => [e.action, e.envId])).toEqual([["pause", env.envId], ["resume", env.envId], ["connect", env.envId]]);
    const missing = await t.alice("POST", path("no-such-app", ":pause"), {});
    expect(missing.status).toBe(404);
    expect(readAudit(t.dataDir).at(-1)).toMatchObject({ action: "pause", envId: null, result: "not_found" });
  });

  it("rename keeps the envId, so share links and connections keep working; only the owner renames", async () => {
    const t = await setup();
    const env = await t.create({ name: "my-app" });
    await shareEnv(t.broker.store, env.envId, ["bob"]);
    await t.create({ name: "taken" });
    const renamed = await t.alice<Environment>("PATCH", path("my-app"), { name: "new-app" });
    expect([renamed.status, renamed.body.envId, renamed.body.name]).toEqual([200, env.envId, "new-app"]);
    expect((await t.alice("GET", path("my-app"))).status).toBe(404);
    expect((await t.alice<Environment>("GET", path(env.envId))).body.name).toBe("new-app");

    const clash = await t.alice("PATCH", path("new-app"), { name: "taken" });
    expect([clash.status, clash.body.error?.code]).toEqual([409, "conflict"]);
    expect((await t.alice("PATCH", path("new-app"), { name: "Bad Name" })).status).toBe(400);
    const notOwner = await t.bob("PATCH", path("alice/new-app"), { name: "bobs" });
    expect([notOwner.status, notOwner.body.error?.code]).toEqual([403, "forbidden"]);
    expect(readAudit(t.dataDir).filter((e) => e.action === "rename").map((e) => [e.envId, e.result])).toEqual([
      [env.envId, "ok"],
      [env.envId, "conflict"],
      [env.envId, "forbidden"],
    ]);
  });

  it("are freed by delete; resume by name finds the newest deleted one with a snapshot, unless a live one has the name", async () => {
    const t = await setup();
    const first = await t.create({ name: "my-app" });
    const token = (t.provider.calls.find((c) => c.verb === "create")!.request as VerbRequest<"create">).hangar!.token;
    expect((await fetch(`${t.url}/v1/environment/snapshot?reason=pause`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: "work" })).status).toBe(201);
    await t.alice("DELETE", path("my-app"));
    expect((await t.alice("GET", path("my-app"))).status).toBe(404);

    const resumed = (await t.alice<Environment>("POST", path("my-app", ":resume"), {})).body;
    expect(resumed.envId).not.toBe(first.envId);
    expect(resumed.name).toBe("my-app");
    // Now the live one has the name: resume by name is that one.
    expect((await t.alice<Environment>("POST", path("my-app", ":resume"), {})).body.envId).toBe(resumed.envId);

    // A deleted environment's name is free for a new one, which then wins.
    await t.alice("DELETE", path("my-app"));
    const fresh = await t.create({ name: "my-app" });
    expect((await t.alice<Environment>("GET", path("my-app"))).body.envId).toBe(fresh.envId);
    // Someone else's deleted environment is never resumed by name.
    expect((await t.bob("POST", path("my-app", ":resume"), {})).status).toBe(404);
  });

  it("picks another generated name when a create took the first one meanwhile", async () => {
    const t = await setup();
    const store = t.broker.store;
    const insert = store.insertEnv.bind(store);
    let raced = false;
    store.insertEnv = async (row) => {
      // Another create takes the name between the check and this insert.
      if (!raced) {
        raced = true;
        await insert({ ...row, envId: "env-racer", requestId: "racer" });
      }
      return insert(row);
    };
    const created = await t.alice<Environment>("POST", "/v1/environments", { template: "default" });
    expect(created.status).toBe(202);
    expect(created.body.name).not.toBe((await store.getEnv("env-racer"))!.name);
  });

  it("recreates by name, the caller's newest deleted environment of that name", async () => {
    const t = await setup();
    const env = await t.create({ name: "my-app" });
    await t.alice("DELETE", path("my-app"));
    const again = await t.alice<Environment>("POST", path("my-app", ":recreate"));
    expect(again.status).toBe(202);
    expect([again.body.name, again.body.envId === env.envId]).toEqual(["my-app", false]);
    expect((await t.bob("POST", path("alice/my-app", ":recreate"))).status).toBe(404);
  });

  it("refuses an envId from a provider that does not start with env-, so it can never shadow a name", async () => {
    const t = await setup();
    const call = t.provider.call;
    t.provider.call = async (verb, request) => {
      const out = await call(verb, request);
      return verb === "create" ? ({ ...(out as object), envId: "my-app" } as never) : out;
    };
    const refused = await t.alice("POST", "/v1/environments", { template: "default" });
    expect([refused.status, refused.body.error?.code]).toEqual([500, "internal"]);
    expect(t.provider.calls.filter((c) => c.verb === "delete").map((c) => (c.request as { envId: string }).envId)).toEqual(["my-app"]);
    expect((await t.alice<{ items: Environment[] }>("GET", "/v1/environments")).body.items).toEqual([]);
  });

  it("lists with one provider lookup and one capabilities ask per provider, however many environments", async () => {
    const t = await setup();
    for (let i = 0; i < 8; i++) await t.create({ name: `app-${i}` });
    const providers = t.broker.providers;
    const forEnv = providers.forEnv.bind(providers);
    let lookups = 0;
    providers.forEnv = async (row) => (lookups++, forEnv(row));
    const before = t.provider.calls.length;
    const listed = (await t.alice<{ items: Environment[] }>("GET", "/v1/environments")).body.items;
    expect(listed).toHaveLength(8);
    expect(listed.every((e) => e.pauseLevels.length > 0)).toBe(true);
    // One provider, one lookup and one list; capabilities are cached across calls.
    expect(lookups).toBe(1);
    expect(t.provider.calls.slice(before).map((c) => c.verb)).toEqual(["list"]);
  });
});
