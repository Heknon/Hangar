import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type RetentionView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

const CAROL = "carol-token-0123456789a";
const DAY = 86_400_000;
let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(policy: Record<string, unknown> = {}) {
  const dataDir = tempDir();
  const clock = { now: Date.now() };
  const config = testConfig(dataDir, {
    audit: { sinks: [{ kind: "postgres" }, { kind: "file" }] },
    auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [TOKENS.root]: { user: "root", admin: true } } },
  });
  const broker = await startBroker(config, {
    db: testDb(),
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), ...policy }),
    templates: testTemplates(),
    eventPollMs: 20,
    reaper: false,
    now: () => clock.now,
  });
  running.push(broker);
  const [alice, bob, carol] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL)];
  for (const as of [alice, bob, carol]) await as("GET", "/v1/me");
  return { ...broker, clock, alice, bob, carol };
}

/** Waits until each is recorded deleted (a delete finishes after its answer), and the postgres sink has written. */
async function gone(t: Awaited<ReturnType<typeof setup>>, ...envIds: string[]) {
  for (let i = 0; i < 100; i++) {
    const rows = await Promise.all(envIds.map((id) => t.broker.store.getEnv(id)));
    if (rows.every((row) => row?.state === "deleted")) return void (await Bun.sleep(50));
    await Bun.sleep(20);
  }
  throw new Error(`not deleted: ${envIds.join(", ")}`);
}

describe("retention", () => {
  it("is each owner's choice within policy's floor and ceiling", async () => {
    const t = await setup({ retention: { deletedDays: { min: 2, max: 60, default: 14 } } });
    const view = (await t.alice<RetentionView>("GET", "/v1/me/retention")).body;
    expect(view).toEqual({
      settings: {},
      effective: { deletedDays: 14, costLedgerDays: 400, auditDays: 400 },
      bounds: { deletedDays: { min: 2, max: 60, default: 14 }, costLedgerDays: { default: 400 }, auditDays: { default: 400 } },
    });
    const refused = await t.alice("PUT", "/v1/me/retention", { deletedDays: 90 });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "policy_denied", message: "policy keeps deletedDays between 2 and 60 days (retention.deletedDays)", path: "deletedDays" });
    expect((await t.alice("PUT", "/v1/me/retention", { deletedDays: 3, unknown: 1 })).status).toBe(400);
    const chosen = (await t.alice<RetentionView>("PUT", "/v1/me/retention", { deletedDays: 3, auditDays: 30 })).body;
    expect([chosen.settings, chosen.effective]).toEqual([{ deletedDays: 3, auditDays: 30 }, { deletedDays: 3, costLedgerDays: 400, auditDays: 30 }]);
    // Someone else's choice is theirs alone.
    expect((await t.bob<RetentionView>("GET", "/v1/me/retention")).body.effective.deletedDays).toBe(14);
  });

  it("forgets each owner's deleted environments, and their audit entries, when that owner says", async () => {
    const t = await setup();
    await t.alice("PUT", "/v1/me/retention", { deletedDays: 2, auditDays: 1 });
    const mine = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "short" })).body;
    const theirs = (await t.bob<Environment>("POST", "/v1/environments", { template: "default", name: "long" })).body;
    await t.alice("DELETE", `/v1/environments/${mine.envId}`);
    await t.bob("DELETE", `/v1/environments/${theirs.envId}`);
    await gone(t, mine.envId, theirs.envId);
    expect((await t.broker.store.auditOf("alice", 50)).length).toBeGreaterThan(0);

    t.clock.now += 3 * DAY;
    // Past alice's window: neither listed nor resumable, even before the job runs.
    expect((await t.alice<{ items: Environment[] }>("GET", "/v1/environments?deleted=1")).body.items).toEqual([]);
    expect((await t.alice("POST", `/v1/environments/${mine.envId}:recreate`)).status).toBe(404);
    expect((await t.bob<{ items: Environment[] }>("GET", "/v1/environments?deleted=1")).body.items.map((e) => e.envId)).toEqual([theirs.envId]);

    const pruned = await t.broker.prune();
    expect(pruned.environments).toBe(1);
    expect(pruned.audit).toBeGreaterThan(0);
    expect(await t.broker.store.getEnv(mine.envId)).toBeUndefined();
    expect(await t.broker.store.getEnv(theirs.envId)).toBeDefined();
    // What she did a day ago and more is gone; the refused recreate just now stays.
    expect((await t.broker.store.auditOf("alice", 50)).map((e) => (e as { action: string }).action)).toEqual(["recreate"]);
    expect((await t.broker.store.auditOf("bob", 50)).map((e) => (e as { action: string }).action)).toContain("delete");
  });

  it("is chosen for an org's environments by its admins, and read by its members only", async () => {
    const t = await setup();
    await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" });
    expect((await t.alice<RetentionView>("GET", "/v1/orgs/acme/retention")).body.effective.deletedDays).toBe(30);
    expect((await t.alice("PUT", "/v1/orgs/acme/retention", { deletedDays: 5 })).status).toBe(403);
    expect((await t.bob("GET", "/v1/orgs/acme/retention")).status).toBe(404);
    expect((await t.carol<RetentionView>("PUT", "/v1/orgs/acme/retention", { deletedDays: 5 })).body.effective.deletedDays).toBe(5);
    // The org's choice governs the org's environments, not its members' own.
    expect((await t.alice<RetentionView>("GET", "/v1/me/retention")).body.effective.deletedDays).toBe(30);
    const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    await t.alice("DELETE", `/v1/environments/${app.envId}`);
    await gone(t, app.envId);
    t.clock.now += 6 * DAY;
    expect((await t.broker.prune()).environments).toBe(1);
  });

  it("keeps what is done to an org in the org's audit, kept as long as the org says; an outsider's refused try stays theirs", async () => {
    const t = await setup();
    await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" });
    await t.carol("PATCH", "/v1/orgs/acme", { name: "Acme Inc" });
    await t.carol("PUT", "/v1/orgs/acme/retention", { auditDays: 1 });
    await t.carol("POST", "/v1/gateways", { url: "https://gw.acme.example", hostSuffix: "acme.example", org: "acme" });
    expect((await t.bob("POST", "/v1/orgs/acme/members", { user: "bob" })).status).toBe(404);
    await t.alice("DELETE", "/v1/orgs/acme/members/alice");
    await Bun.sleep(100);
    const actions = async (owner: string) => (await t.broker.store.auditOf(owner, 50)).map((e) => (e as { action: string }).action).sort();
    expect(await actions("org:acme")).toEqual(["gateways.create", "orgs.create:acme", "orgs.member:acme", "orgs.remove:acme", "orgs.rename:acme", "retention.set"]);
    expect(await actions("carol")).toEqual([]);
    expect(await actions("alice")).toEqual([]);
    expect(await actions("bob")).toEqual(["orgs.member:acme"]);
    // The org's own window, not carol's (400 days by default), forgets them.
    t.clock.now += 2 * DAY;
    await t.broker.prune();
    expect(await actions("org:acme")).toEqual([]);
  });
});
