import { afterEach, describe, expect, it } from "bun:test";
import { IsletError, Policy, type Environment, type Me, type Org, type ShareList } from "@islet/protocol";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, readAudit, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

const CAROL = "carol-token-0123456789a";
const DAVE = "dave-token-0123456789ab";
let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(options: { policy?: Record<string, unknown>; mode?: "cloud"; provider?: ProviderClient } = {}) {
  const dataDir = tempDir();
  const clock = { now: Date.now() };
  const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), ...options.policy });
  const config = testConfig(dataDir, {
    ...(options.mode ? { mode: options.mode, agents: { custody: "broker" } } : {}),
    auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [DAVE]: { user: "dave" }, [TOKENS.root]: { user: "root", admin: true } } },
  });
  const broker = await startBroker(config, { db: testDb(), providers: { local: options.provider ?? inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy, templates: testTemplates(), eventPollMs: 20, reaper: false, now: () => clock.now });
  running.push(broker);
  const [alice, bob, carol, dave] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL), api(broker.url, DAVE)];
  for (const as of [alice, bob, carol, dave]) await as("GET", "/v1/me");
  return { ...broker, dataDir, clock, alice, bob, carol, dave };
}

/** acme: carol owns it, alice and bob are members. */
async function acme(t: Awaited<ReturnType<typeof setup>>) {
  expect((await t.carol<Org>("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
  for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/acme/members", { user })).status).toBe(200);
}

const env = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;

describe("orgs", () => {
  it("keep their slug: a static token whose user is one stops the broker from starting, naming it (round 2, N3)", async () => {
    const t = await setup();
    await acme(t);
    const config = testConfig(t.dataDir, { auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [CAROL]: { user: "acme" } } } });
    // The same database, which the broker that does not start must leave open for the one that did.
    const db = new Proxy(t.broker.store.db, { get: (target, key) => (key === "close" ? async () => undefined : Reflect.get(target, key)) });
    const started = startBroker(config, { db, logger: silentLogger, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: testPolicy(), templates: testTemplates(), reaper: false });
    const outcome = await started.then(
      (broker) => (running.push(broker), "started"),
      (error: Error) => error.message,
    );
    expect(outcome).toContain("acme");
    expect(outcome).toContain("auth.tokens");
  });

  it("are made by anyone, joined by people who signed in, and run by their owners and admins", async () => {
    const t = await setup();
    // A slug is never a user id: `alice/app` must mean one thing.
    expect((await t.carol("POST", "/v1/orgs", { slug: "alice", name: "Not alice" })).body.error).toMatchObject({ code: "conflict", message: "alice is taken; choose another" });
    await acme(t);
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Again" })).status).toBe(409);
    const view = (await t.alice<Org>("GET", "/v1/orgs/acme")).body;
    expect(view).toMatchObject({ slug: "acme", name: "Acme", role: "member" });
    expect(view.members!.map((m) => [m.user, m.role])).toEqual([["alice", "member"], ["bob", "member"], ["carol", "owner"]]);
    expect((await t.alice<Me>("GET", "/v1/me")).body.orgs).toEqual([{ slug: "acme", role: "member" }]);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "nobody" })).body.error?.message).toContain("nobody called nobody has signed in");

    // Members do not run it; admins add members and admins, never owners.
    expect((await t.alice("POST", "/v1/orgs/acme/members", { user: "dave" })).body.error?.message).toBe("that needs the admin role in acme, and you are a member");
    await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" });
    expect((await t.bob("POST", "/v1/orgs/acme/members", { user: "dave", role: "owner" })).body.error?.message).toBe("only an owner of acme can make or change owners");
    expect((await t.bob("DELETE", "/v1/orgs/acme/members/carol")).body.error?.message).toBe("only an owner of acme can remove an owner");
    // The last owner stays until there is another.
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/carol")).body.error?.message).toBe("carol is the last owner of acme; make someone else an owner first");
  });

  it("keep their environments to themselves: no listing, no access by id, no telling a slug from a missing one", async () => {
    const t = await setup();
    await acme(t);
    const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    expect([app.owner, app.org]).toEqual(["acme", "acme"]);
    // Dave is in no org: nothing about acme exists for him.
    const missing = await t.dave("GET", "/v1/orgs/nope");
    const hidden = await t.dave("GET", "/v1/orgs/acme");
    expect([hidden.status, hidden.body.error?.message.replace("acme", "nope")]).toEqual([missing.status, missing.body.error?.message]);
    expect((await t.dave<{ items: Org[] }>("GET", "/v1/orgs")).body.items).toEqual([]);
    expect((await t.dave("GET", env(app.envId))).status).toBe(404);
    expect((await t.dave("GET", env("acme/app"))).status).toBe(404);
    expect((await t.dave("POST", "/v1/environments", { template: "default", org: "acme" })).body.error).toMatchObject({ code: "not_found", message: "no org acme" });
    expect((await t.dave<{ items: Environment[] }>("GET", "/v1/environments")).body.items).toEqual([]);
    // Its maker and the org's owner own it; another member sees nothing until it is shared with the org.
    expect((await t.alice<Environment>("GET", env("acme/app"))).body.access).toBe("owner");
    expect((await t.carol<Environment>("GET", env("acme/app"))).body.access).toBe("owner");
    expect((await t.carol<{ items: Environment[] }>("GET", "/v1/environments")).body.items.map((e) => e.name)).toEqual(["app"]);
    expect((await t.bob("GET", env("acme/app"))).status).toBe(404);
    const shared = await t.alice<ShareList>("POST", env("acme/app", "/shares"), { with: "org:acme", role: "viewer" });
    expect(shared.body.notes).toEqual(["Every member of acme can see acme/app (status, logs, cost and its exposed ports), but not open its previews; nothing runs in it as them."]);
    expect((await t.bob<Environment>("GET", env("acme/app"))).body.access).toBe("viewer");
    expect((await t.bob<{ items: Environment[] }>("GET", "/v1/environments?scope=shared")).body.items.map((e) => e.name)).toEqual(["app"]);
    // Sharing into an org you are not in reads as no such org.
    const personal = (await t.dave<Environment>("POST", "/v1/environments", { template: "default", name: "mine" })).body;
    expect((await t.dave("POST", env(personal.envId, "/shares"), { with: "org:acme", role: "viewer" })).body.error?.message).toBe("no org acme");
    expect((await t.carol("DELETE", "/v1/orgs/acme")).body.error?.message).toBe("acme still owns 1 environment; delete them first");
  });

  it("pause, then archive, then delete what a member made when they leave, unless an admin takes it over", async () => {
    const t = await setup({ policy: { orgs: { offboarding: { archiveAfter: "1d", deleteAfter: "3d" } } } });
    await acme(t);
    const kept = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "kept", org: "acme" })).body;
    const gone = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "gone", org: "acme" })).body;
    const personal = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "personal" })).body;
    // While its maker is a member, it stays theirs: there is nothing to take over (admins have it anyway).
    const early = await t.carol("POST", env("acme/kept", ":takeover"));
    expect([early.status, early.body.error?.code]).toEqual([409, "conflict"]);
    expect([(await t.broker.store.getEnv(kept.envId))!.createdBy, (await t.alice<Environment>("GET", env("acme/kept"))).body.access]).toEqual(["alice", "owner"]);
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    const state = async (id: string) => (await t.broker.store.getEnv(id))!;
    expect((await state(kept.envId)).desiredState).toBe("paused");
    expect((await state(gone.envId)).offboarding).toMatchObject({ member: "alice" });
    // What alice owns herself stays hers, running; what she made in acme is no longer hers to reach.
    expect((await state(personal.envId)).desiredState).toBe("running");
    expect((await t.alice("GET", env("acme/kept"))).status).toBe(404);

    expect((await t.bob("POST", env("acme/kept", ":takeover"))).status).toBe(404);
    const taken = await t.carol<Environment>("POST", env("acme/kept", ":takeover"));
    expect([taken.status, (await state(kept.envId)).createdBy, (await state(kept.envId)).offboarding]).toEqual([200, "carol", undefined]);

    t.clock.now += 1.1 * 86_400_000;
    expect(await t.broker.offboardingTick(10)).toEqual({ archived: 1, deleted: 0 });
    t.clock.now += 2 * 86_400_000;
    expect(await t.broker.offboardingTick(10)).toEqual({ archived: 0, deleted: 1 });
    expect((await state(gone.envId)).state).toBe("deleted");
    expect((await state(kept.envId)).state).not.toBe("deleted");
    expect(readAudit(t.dataDir).filter((e) => e.action === "offboard.delete").map((e) => [e.envId, e.result])).toEqual([[gone.envId, "ok"]]);
  });

  it("retry a pause that failed when its maker left, soon and then less often, not at the archive step", async () => {
    const inner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
    const failing = { pauses: 0, failures: 2 };
    const provider: ProviderClient = {
      description: inner.description,
      call(verb, request) {
        if (verb === "pause" && (failing.pauses++, failing.failures-- > 0)) return Promise.reject(new IsletError("backend_unavailable", "the provider is down"));
        return inner.call(verb, request);
      },
    };
    const t = await setup({ provider, policy: { orgs: { offboarding: { archiveAfter: "7d", deleteAfter: "30d" } } } });
    await acme(t);
    const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    const row = async () => (await t.broker.store.getEnv(app.envId))!;
    expect([(await row()).desiredState, failing.pauses]).toEqual(["running", 1]);
    // Due again within minutes, not in seven days.
    const left = t.clock.now;
    const next = Date.parse((await row()).offboarding!.next);
    expect(next - t.clock.now).toBeLessThanOrEqual(5 * 60_000);
    t.clock.now = next;
    await t.broker.offboardingTick(10);
    expect([(await row()).desiredState, failing.pauses]).toEqual(["running", 2]);
    // Each failure waits longer before the next try.
    const later = Date.parse((await row()).offboarding!.next);
    expect(later - t.clock.now).toBeGreaterThan(next - left);
    t.clock.now = later;
    await t.broker.offboardingTick(10);
    expect([(await row()).desiredState, failing.pauses]).toEqual(["paused", 3]);
    // Paused: the next step is the archive, on its own schedule, and nothing is archived before it.
    expect((await row()).offboarding!.next).toBe((await row()).offboarding!.archiveAt);
    expect(await t.broker.offboardingTick(10)).toEqual({ archived: 0, deleted: 0 });
  });

  it("stop offboarding what a member made when they are added back before it is deleted", async () => {
    const t = await setup({ policy: { orgs: { offboarding: { archiveAfter: "1d", deleteAfter: "3d" } } } });
    await acme(t);
    const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    expect((await t.broker.store.getEnv(app.envId))!.offboarding).toMatchObject({ member: "alice" });
    // Changing someone else's role is no rejoin of hers.
    await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" });
    expect((await t.broker.store.getEnv(app.envId))!.offboarding).toMatchObject({ member: "alice" });
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" })).status).toBe(200);
    expect((await t.broker.store.getEnv(app.envId))!.offboarding).toBeUndefined();
    // Hers again (paused, as leaving left it), and nothing archives or deletes it.
    expect((await t.alice<Environment>("GET", env("acme/app"))).body.access).toBe("owner");
    t.clock.now += 4 * 86_400_000;
    expect(await t.broker.offboardingTick(10)).toEqual({ archived: 0, deleted: 0 });
    expect((await t.broker.store.getEnv(app.envId))!.state).not.toBe("deleted");
  });

  it("keep sharing within orgs when policy says so, and always in cloud mode", async () => {
    for (const options of [{ policy: { sharing: { sameOrg: true } } }, { mode: "cloud" as const }]) {
      const t = await setup(options);
      await acme(t);
      await t.alice("POST", "/v1/environments", { template: "default", name: "app" });
      expect((await t.alice("POST", env("app", "/shares"), { with: "dave", role: "viewer" })).body.error?.code).toBe("policy_denied");
      expect((await t.alice("POST", env("app", "/shares"), { with: "bob", role: "viewer" })).status).toBe(200);
    }
  });
});

describe("a deleted org", () => {
  it("keeps its slug from anyone else while anything of it is kept, and forgets its retention (E4)", async () => {
    const t = await setup();
    await acme(t);
    const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    expect((await t.alice("DELETE", env(app.envId))).status).toBe(200);
    await t.carol("PUT", "/v1/orgs/acme/retention", { deletedDays: 3 });
    expect((await t.carol("DELETE", "/v1/orgs/acme")).status).toBe(200);
    expect(await t.broker.store.getRetention("org:acme")).toBeUndefined();
    // Gone for its members; its deleted environment, and its audit, are still kept under org:acme.
    expect((await t.carol("GET", "/v1/orgs/acme")).status).toBe(404);
    expect((await t.alice<Me>("GET", "/v1/me")).body.orgs).toBeUndefined();
    // Nobody takes the slug meanwhile, and with it the deleted environment.
    const taken = await t.dave("POST", "/v1/orgs", { slug: "acme", name: "Mine now" });
    expect([taken.status, taken.body.error?.code]).toEqual([409, "conflict"]);
    expect((await t.dave("POST", env(app.envId, ":recreate"))).status).toBe(404);
    expect((await t.dave("GET", "/v1/environments/acme%2Fapp")).status).toBe(404);
    // Once nothing of it is kept, the slug is free again.
    t.clock.now += 401 * 86_400_000;
    await t.broker.prune();
    expect((await t.dave("POST", "/v1/orgs", { slug: "acme", name: "Mine now" })).status).toBe(201);
    expect((await t.dave("POST", env(app.envId, ":recreate"))).status).toBe(404);
  });
});

describe("leaving an org", () => {
  it("ends the leaver's own shares on the org's environments, and an org's deletion ends every share on them", async () => {
    for (const options of [{}, { mode: "cloud" as const }]) {
      const t = await setup(options);
      await acme(t);
      const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
      expect((await t.alice("POST", env(app.envId, "/shares"), { with: "bob", role: "user" })).status).toBe(200);
      expect((await t.carol("DELETE", "/v1/orgs/acme/members/bob")).status).toBe(200);
      expect((await t.bob("GET", env(app.envId))).status).toBe(404);
      expect((await t.bob("POST", env(app.envId, ":connect"), { runtime: "control" })).status).toBe(404);
      expect((await t.broker.store.db.query("select subject from shares where env_id = $1", [app.envId])).rows).toEqual([]);

      // Deleted, then the org: nothing on its environments outlives it.
      expect((await t.alice("POST", env(app.envId, "/shares"), { with: "carol", role: "viewer" })).status).toBe(200);
      expect((await t.carol("DELETE", env(app.envId))).status).toBe(200);
      expect((await t.carol("DELETE", "/v1/orgs/acme")).status).toBe(200);
      expect((await t.broker.store.db.query("select subject from shares where env_id = $1", [app.envId])).rows).toEqual([]);
    }
  });

  it("under sameOrg, a direct share works only while its holder and the owner share an org", async () => {
    const t = await setup({ mode: "cloud" });
    await acme(t);
    const own = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "mine" })).body;
    expect((await t.alice("POST", env(own.envId, "/shares"), { with: "bob", role: "viewer" })).status).toBe(200);
    expect((await t.bob("GET", env(own.envId))).status).toBe(200);
    // bob leaves acme by himself: alice's personal share with him stays in the table, and gives nothing.
    expect((await t.bob("DELETE", "/v1/orgs/acme/members/bob")).status).toBe(200);
    expect((await t.bob("GET", env(own.envId))).status).toBe(404);
    expect((await t.bob<{ items: Environment[] }>("GET", "/v1/environments?scope=any")).body.items.map((e) => e.envId)).not.toContain(own.envId);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob" })).status).toBe(200);
    expect((await t.bob("GET", env(own.envId))).status).toBe(200);
  });
});
