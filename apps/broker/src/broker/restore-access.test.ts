import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type Org, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

const CAROL = "carol-token-0123456789a";
const DAVE = "dave-token-0123456789ab";
let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup() {
  const dataDir = tempDir();
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 5, maxSize: "1mb" } });
  const config = testConfig(dataDir, {
    auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [DAVE]: { user: "dave" }, [TOKENS.root]: { user: "root", admin: true } } },
  });
  const broker = await startBroker(config, { db: testDb(), providers: { local: provider }, policy, templates: testTemplates(), eventPollMs: 20, reaper: false });
  running.push(broker);
  const [alice, bob, carol, dave] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL), api(broker.url, DAVE)];
  for (const as of [alice, bob, carol, dave]) await as("GET", "/v1/me");
  /** Uploads a snapshot with the credential of the environment created last. */
  const snapshot = async () => {
    const token = (provider.calls.filter((c) => c.verb === "create").at(-1)!.request as VerbRequest<"create">).hangar!.token;
    const response = await fetch(`${broker.url}/v1/environment/snapshot?reason=manual`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/gzip" }, body: new Uint8Array(Buffer.from("disk")) });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  return { ...broker, alice, bob, carol, dave, snapshot };
}

const env = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;

describe("snapshots and bringing environments back go by role, not by who the owner is", () => {
  it("an admin share manages snapshots; a viewer's does not", async () => {
    const t = await setup();
    const solo = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "solo" })).body;
    await t.alice("POST", env(solo.envId, "/shares"), { with: "dave", role: "admin" });
    await t.alice("POST", env(solo.envId, "/shares"), { with: "bob", role: "viewer" });
    const first = await t.snapshot();
    expect((await t.bob("DELETE", `/v1/snapshots/${first}`)).status).toBe(403);
    expect((await t.carol("DELETE", `/v1/snapshots/${first}`)).status).toBe(404);
    expect((await t.dave("DELETE", `/v1/snapshots/${first}`)).status).toBe(200);
  });

  it("an org's admins resume and recreate its deleted environments, as the org's; a member who did not make them cannot", async () => {
    const t = await setup();
    expect((await t.carol<Org>("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" });
    await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" });
    await t.carol("POST", "/v1/orgs/acme/members", { user: "dave" });

    const app = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    await t.snapshot();
    expect((await t.alice("DELETE", env(app.envId))).status).toBe(200);
    expect((await t.dave("POST", env(app.envId, ":resume"), {})).status).toBe(404);
    const resumed = await t.bob<Environment>("POST", env(app.envId, ":resume"), {});
    expect([resumed.status, resumed.body.owner, resumed.body.name], JSON.stringify(resumed.body)).toEqual([202, "acme", "app"]);

    const web = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "web", org: "acme" })).body;
    expect((await t.alice("DELETE", env(web.envId))).status).toBe(200);
    expect((await t.dave("POST", env(web.envId, ":recreate"), {})).status).toBe(404);
    const recreated = await t.bob<Environment>("POST", env(web.envId, ":recreate"), {});
    expect([recreated.status, recreated.body.owner, recreated.body.name], JSON.stringify(recreated.body)).toEqual([202, "acme", "web"]);
  });

  it("a token's limits reach recreate: a deleted environment outside them reads as not there", async () => {
    const t = await setup();
    const solo = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "solo" })).body;
    expect((await t.alice("DELETE", env(solo.envId))).status).toBe(200);
    const made = await t.alice<{ token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:create"], limits: { name: "ci-*" } });
    const ci = api(t.url, made.body.token);
    expect((await ci("POST", env(solo.envId, ":recreate"), {})).status).toBe(404);
    expect((await ci("POST", env("solo", ":recreate"), {})).status).toBe(404);
    expect((await t.alice("POST", env(solo.envId, ":recreate"), {})).status).toBe(202);
  });
});
