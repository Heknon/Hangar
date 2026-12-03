import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type EnvironmentPage } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, principal, readAudit, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS, shareEnv } from "../testkit.ts";
import { silentLogger } from "@hangar/telemetry";

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

const alice = principal("alice");
const bob = principal("bob");
const root = principal("root", { admin: true });
const DAY = 86_400_000;

async function setup(options: { policy?: Policy } = {}) {
  const clock = { now: Date.parse("2026-05-01T09:00:00Z") };
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0, now: () => clock.now })));
  const dataDir = tempDir();
  const started = await startBroker(testConfig(dataDir), {
    db: testDb(),
    providers: { local: provider },
    policy: options.policy ?? testPolicy({ running: 50, total: 50 }),
    templates: testTemplates(),
    reaper: false,
    now: () => clock.now,
    logger: silentLogger,
  });
  running.push(started);
  const { broker } = started;
  /** Each create a second apart, so created_at orders them. */
  const create = async (user = alice, body: object = {}) => {
    clock.now += 1000;
    return (await broker.create(user, body)).envId;
  };
  const ids = (page: EnvironmentPage) => page.items.map((e) => e.envId);
  return { ...started, broker, provider, clock, create, ids, dataDir };
}

describe("environment list", () => {
  it("is scoped to the caller: their own and those shared with them, never another user's; admins see all with all=1", async () => {
    const t = await setup();
    const mine = await t.create(alice);
    const shared = await t.create(alice);
    await shareEnv(t.broker.store, shared, ["carol", "bob"]);
    const bobs = await t.create(bob);
    expect(t.ids(await t.broker.list(bob))).toEqual([bobs, shared]);
    expect(t.ids(await t.broker.list(bob, { all: "1" }))).toEqual([bobs, shared]);
    expect(t.ids(await t.broker.list(principal("carol")))).toEqual([shared]);
    expect(t.ids(await t.broker.list(principal("bo")))).toEqual([]);
    expect(t.ids(await t.broker.list(root, { all: "1" }))).toEqual([bobs, shared, mine]);
    expect(t.ids(await t.broker.list(root))).toEqual([]);
  });

  it("pages newest first with an opaque cursor that stays stable while environments are added", async () => {
    const t = await setup();
    const created: string[] = [];
    for (let i = 0; i < 7; i++) created.push(await t.create());
    const newestFirst = [...created].reverse();
    const first = await t.broker.list(alice, { limit: "3" });
    expect(t.ids(first)).toEqual(newestFirst.slice(0, 3));
    expect(first.nextCursor).toBeTypeOf("string");
    await t.create();
    const second = await t.broker.list(alice, { limit: 3, cursor: first.nextCursor });
    expect(t.ids(second)).toEqual(newestFirst.slice(3, 6));
    const third = await t.broker.list(alice, { limit: 3, cursor: second.nextCursor });
    expect(t.ids(third)).toEqual(newestFirst.slice(6));
    expect(third.nextCursor).toBeUndefined();

    await expect(t.broker.list(alice, { cursor: "nope" })).rejects.toMatchObject({ code: "invalid_spec", path: "cursor" });
    await expect(t.broker.list(alice, { limit: 500 })).rejects.toMatchObject({ code: "invalid_spec" });
    expect((await t.broker.list(alice)).items).toHaveLength(8);
  });

  it("filters by state, template, provider, labels and a search over ids, labels and templates", async () => {
    const t = await setup();
    await t.broker.putCredential(alice, "gitlab", { value: "glpat" });
    const python = await t.create(alice, { template: "python", labels: { repo: "payments/billing", team: "core" } });
    const plain = await t.create(alice, { labels: { repo: "web/site", team: "core" } });
    const stopped = await t.create(alice);
    await t.broker.pause(alice, stopped);
    await t.broker.list(alice);

    expect(t.ids(await t.broker.list(alice, { state: "paused" }))).toEqual([stopped]);
    expect(t.ids(await t.broker.list(alice, { state: "ready,paused" }))).toEqual([stopped, plain, python]);
    expect(t.ids(await t.broker.list(alice, { template: "python" }))).toEqual([python]);
    expect(t.ids(await t.broker.list(alice, { provider: "local" }))).toHaveLength(3);
    expect(t.ids(await t.broker.list(alice, { provider: "elsewhere" }))).toEqual([]);
    expect(t.ids(await t.broker.list(alice, { label: "team=core" }))).toEqual([plain, python]);
    expect(t.ids(await t.broker.list(alice, { label: ["team=core", "repo=web/site"] }))).toEqual([plain]);
    expect(t.ids(await t.broker.list(alice, { q: "billing" }))).toEqual([python]);
    expect(t.ids(await t.broker.list(alice, { q: "PYTH" }))).toEqual([python]);
    expect(t.ids(await t.broker.list(alice, { q: stopped.slice(-6) }))).toEqual([stopped]);
    expect(t.ids(await t.broker.list(alice, { q: "100%" }))).toEqual([]);
    await expect(t.broker.list(alice, { state: "sleeping" })).rejects.toMatchObject({ code: "invalid_spec" });
  });

  it("serves the query over HTTP as { items, nextCursor }", async () => {
    const t = await setup();
    for (let i = 0; i < 3; i++) await t.create(alice, { labels: { team: i ? "core" : "infra" } });
    const call = api(t.url, TOKENS.alice);
    const page = await call<EnvironmentPage>("GET", "/v1/environments?limit=1&label=team%3Dcore");
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(1);
    const next = await call<EnvironmentPage>("GET", `/v1/environments?limit=1&label=team%3Dcore&cursor=${page.body.nextCursor}`);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeUndefined();
    const bad = await call("GET", "/v1/environments?state=nope");
    expect([bad.status, bad.body.error?.code]).toEqual([400, "invalid_spec"]);
  });
});

describe("recently deleted", () => {
  it("lists the owner's deletions newest first with who deleted them, until retention prunes the rows", async () => {
    const t = await setup();
    const byUser = await t.create(alice);
    const byTtl = await t.create(alice, { spec: { customizations: { hangar: { lifecycle: { idleTimeout: "1h", ttl: "1d" } } } } });
    const shared = await t.create(alice);
    await shareEnv(t.broker.store, shared, ["bob"]);
    await t.broker.delete(alice, byUser);
    // Distinct deletion times: equal ones would order by the random envId.
    t.clock.now += 1000;
    await t.broker.delete(alice, shared);
    t.clock.now += 2 * DAY;
    expect(await t.broker.reap()).toEqual([byTtl]);

    const deleted = await t.broker.list(alice, { deleted: "1" });
    expect(deleted.items.map((e) => [e.envId, e.deletedBy, e.deletedReason])).toEqual([
      [byTtl, "system", "ttl"],
      [shared, "alice", "user"],
      [byUser, "alice", "user"],
    ]);
    expect(deleted.items[0]).toMatchObject({ state: "deleted", deletedAt: new Date(t.clock.now).toISOString() });
    expect((deleted.items[0] as Environment & { spec?: unknown }).spec).toMatchObject({ image: "registry.internal/base:1" });
    expect(t.ids(await t.broker.list(bob, { deleted: "1" }))).toEqual([]);
    expect(t.ids(await t.broker.list(root, { deleted: "1", all: "1" }))).toHaveLength(3);
    expect(t.ids(await t.broker.list(alice))).toEqual([]);

    t.clock.now += 29 * DAY;
    expect(await t.broker.prune()).toEqual({ environments: 2, audit: 0, ledger: 0 });
    expect(t.ids(await t.broker.list(alice, { deleted: "1" }))).toEqual([byTtl]);
    expect(await t.broker.store.getEnv(byUser)).toBeUndefined();
    expect(readAudit(t.dataDir).at(-1)).toMatchObject({ user: "system", action: "retention.prune", result: "ok", count: 2 });
    t.clock.now += 2 * DAY;
    await t.broker.prune();
    expect(await t.broker.store.getEnv(byTtl)).toBeUndefined();
  });

  it("records an environment the provider lost as deleted by the system", async () => {
    const t = await setup();
    const envId = await t.create();
    await t.provider.call("delete", { envId });
    await t.broker.list(alice);
    expect((await t.broker.list(alice, { deleted: "1" })).items).toMatchObject([{ envId, deletedBy: "system", deletedReason: "gone" }]);
  });

  it("recreates from the resolved spec, template, runtimes and labels: a new id, today's policy, audited", async () => {
    const policy = Policy.parse({
      ...testPolicy({ running: 5, total: 5 }),
      instructions: "Operator notes v1.",
      artifactory: { url: "https://artifactory.internal/artifactory", ecosystems: { pypi: { default: "pypi-remote" } } },
    });
    const t = await setup({ policy });
    const spec = {
      customizations: {
        hangar: { instructions: "Run the tests with make.", packages: { pypi: { default: "pypi-team" } }, lifecycle: { idleTimeout: "2h" } },
      },
    };
    const original = (await t.broker.create(alice, { spec, runtimes: ["echo"], labels: { team: "core" } })).envId;
    const before = (await t.broker.store.getEnv(original))!;
    expect(before.spec.customizations.hangar.instructions).toContain("Operator notes v1.");
    await t.broker.delete(alice, original);

    policy.instructions = "Operator notes v2.";
    t.clock.now += 1000;
    const recreated = await t.broker.recreate(alice, original);
    expect(recreated.envId).not.toBe(original);
    expect(recreated).toMatchObject({ owner: "alice", labels: { team: "core" }, runtimes: [{ name: "control" }, { name: "echo" }] });
    const row = (await t.broker.store.getEnv(recreated.envId))!;
    const hangar = row.spec.customizations.hangar;
    expect(hangar.instructions).toBe("## From your operator\n\nOperator notes v2.\n\n## From the repository\n\nRun the tests with make.");
    expect(hangar.operator?.artifactory?.ecosystems.pypi).toEqual({ default: "pypi-team" });
    expect(hangar.lifecycle).toEqual({ idleTimeout: "2h" });
    expect(row.idleTimeout).toBe("2h");
    const created = t.provider.calls.filter((c) => c.verb === "create");
    expect(created).toHaveLength(2);
    expect(readAudit(t.dataDir).at(-1)).toMatchObject({ user: "alice", action: "recreate", envId: recreated.envId, from: original, result: "ok", specHash: row.specHash });

    await expect(t.broker.recreate(bob, original)).rejects.toMatchObject({ code: "not_found" });
    await expect(t.broker.recreate(alice, recreated.envId)).rejects.toMatchObject({ code: "not_found" });

    policy.images.allow = ["registry.elsewhere/**"];
    await expect(t.broker.recreate(alice, original)).rejects.toMatchObject({ code: "policy_denied", path: "image" });
    expect(readAudit(t.dataDir).at(-1)).toMatchObject({ action: "recreate", envId: original, result: "policy_denied" });
  });

  it("recreates over HTTP with POST :recreate", async () => {
    const t = await setup();
    const envId = await t.create();
    await t.broker.delete(alice, envId);
    const response = await api(t.url, TOKENS.alice)<Environment>("POST", `/v1/environments/${envId}:recreate`);
    expect(response.status).toBe(202);
    expect(response.body.envId).not.toBe(envId);
  });
});

describe("reaper and recovery candidates", () => {
  it("ask the provider only about environments past a deadline, or meant to be running", async () => {
    const t = await setup();
    const lifecycle = (idleTimeout: string, ttl?: string) => ({ spec: { customizations: { hangar: { lifecycle: { idleTimeout, ...(ttl ? { ttl } : {}) } } } } });
    const soon = await t.create(alice, lifecycle("1h"));
    const later = await t.create(alice, lifecycle("1d"));
    const stopped = await t.create(alice, lifecycle("1h", "7d"));
    await t.broker.pause(alice, stopped);
    const statusFor = () => t.provider.calls.filter((c) => c.verb === "status").map((c) => (c.request as { envId: string }).envId);

    t.clock.now += 2 * 3_600_000;
    t.provider.calls.length = 0;
    expect(await t.broker.reap()).toEqual([soon]);
    expect(statusFor()).toEqual([soon]);

    t.provider.calls.length = 0;
    await t.broker.reap();
    expect(statusFor()).toEqual([]);

    // Activity moves the deadline.
    t.clock.now += 23 * 3_600_000;
    await t.broker.recordActivity([later]);
    t.clock.now += 2 * 3_600_000;
    t.provider.calls.length = 0;
    expect(await t.broker.reap()).toEqual([]);
    expect(statusFor()).toEqual([]);

    t.provider.calls.length = 0;
    await t.broker.recover();
    expect(statusFor()).toEqual([later]);
  });
});
