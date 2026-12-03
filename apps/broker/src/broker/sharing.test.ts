import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type ShareList, type Spec } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, GATEWAY_SECRET, readAudit, readEvents, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

const CAROL = "carol-token-0123456789a";
let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(policyExtra: Record<string, unknown> = {}) {
  const dataDir = tempDir();
  const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" }, ...policyExtra });
  const config = testConfig(dataDir, { auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [TOKENS.root]: { user: "root", admin: true } } } });
  const broker = await startBroker(config, { db: testDb(), providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy, templates: testTemplates(), eventPollMs: 20, reaper: false });
  running.push(broker);
  const [alice, bob, carol] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL)];
  // Everyone has signed in once, so they can be shared with.
  for (const as of [alice, bob, carol]) await as("GET", "/v1/me");
  const create = async (name: string) => (await alice<Environment>("POST", "/v1/environments", { template: "default", name, spec: { remoteUser: "dev" } })).body;
  return { ...broker, dataDir, alice, bob, carol, create };
}

const env = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;

describe("revocations for the gateways (G1)", () => {
  it("say who lost access to what, to the operator's gateways, and to a registered one only for its providers", async () => {
    const t = await setup();
    const app = await t.create("app");
    for (const who of ["bob", "carol"]) await t.alice("POST", env(app.envId, "/shares"), { with: who, role: "user" });
    // Made a viewer, bob may open nothing either: a viewer opens no previews (round 2, N2); unshared, nor may carol.
    await t.alice("POST", env(app.envId, "/shares"), { with: "bob", role: "viewer" });
    await t.alice("DELETE", env(app.envId, "/shares/carol"));
    // Anyone given access, or keeping it, is in none.
    await t.alice("POST", env(app.envId, "/shares"), { with: "carol", role: "user" });
    type Revocations = { items: { envId: string; user: string; scope: string; at: string }[] };
    const asGateway = api(t.url, GATEWAY_SECRET);
    const { items } = (await asGateway<Revocations>("GET", "/v1/internal/revocations")).body;
    expect(items.map(({ envId, user, scope }) => ({ envId, user, scope }))).toEqual([
      { envId: app.envId, user: "bob", scope: "all" },
      { envId: app.envId, user: "carol", scope: "all" },
    ]);
    // Asked again from where the answer left off: nothing new.
    const { cursor } = (await asGateway<Revocations & { cursor: string }>("GET", "/v1/internal/revocations")).body;
    expect((await asGateway<Revocations>("GET", `/v1/internal/revocations?after=${cursor}`)).body.items).toEqual([]);
    expect((await asGateway("GET", "/v1/internal/revocations?after=yesterday")).status).toBe(400);
    expect((await t.bob("GET", "/v1/internal/revocations")).status).toBe(401);
    // Someone's own gateway learns nothing of environments that do not go through it.
    const gw = (await t.alice<{ token: string }>("POST", "/v1/gateways", { url: "https://gw.example.test" })).body;
    expect((await api(t.url, gw.token)<Revocations>("GET", "/v1/internal/revocations")).body.items).toEqual([]);
  });
  it("cut those an owner shared with when the owner leaves the org their shares count through (round 2, S1)", async () => {
    const t = await setup({ sharing: { enabled: true, maxRole: "admin", sameOrg: true } });
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/acme/members", { user })).status).toBe(200);
    const app = await t.create("app");
    expect((await t.alice("POST", env(app.envId, "/shares"), { with: "bob", role: "user" })).status).toBe(200);
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    // Not in an org together any more, bob's share gives him nothing: the gateways cut him.
    expect((await t.bob("GET", env(app.envId))).status).toBe(404);
    const { items } = (await api(t.url, GATEWAY_SECRET)<{ items: { envId: string; user: string; scope: string }[] }>("GET", "/v1/internal/revocations")).body;
    expect(items.filter((item) => item.envId === app.envId).map(({ user, scope }) => ({ user, scope }))).toEqual([{ user: "bob", scope: "all" }]);
  });
  it("cut an org's members from what an owner shared with the org once the owner leaves it (round 3, T6)", async () => {
    for (const sameOrg of [true, false]) {
      const t = await setup({ sharing: { enabled: true, maxRole: "admin", sameOrg } });
      expect((await t.carol("POST", "/v1/orgs", { slug: "beta", name: "Beta" })).status).toBe(201);
      for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/beta/members", { user })).status).toBe(200);
      const app = await t.create("app");
      expect((await t.alice("POST", env(app.envId, "/shares"), { with: "org:beta", role: "user" })).status).toBe(200);
      expect((await t.bob("POST", env(app.envId, ":connect"), { runtime: "control" })).status).toBe(200);
      expect((await t.carol("DELETE", "/v1/orgs/beta/members/alice")).status).toBe(200);
      const { items } = (await api(t.url, GATEWAY_SECRET)<{ items: { envId: string; user: string; scope: string }[] }>("GET", "/v1/internal/revocations")).body;
      const cut = items.filter((item) => item.envId === app.envId).map(({ user, scope }) => ({ user, scope }));
      if (sameOrg) {
        // The share stays in the table but counts only while alice is in beta: bob and carol lose it, and are cut.
        expect((await t.bob("GET", env(app.envId))).status).toBe(404);
        expect((await t.bob("POST", env(app.envId, ":connect"), { runtime: "control" })).status).toBe(404);
        expect((await t.bob<{ items: Environment[] }>("GET", "/v1/environments")).body.items).toEqual([]);
        expect(cut.sort((a, b) => a.user.localeCompare(b.user))).toEqual([{ user: "bob", scope: "all" }, { user: "carol", scope: "all" }]);
        // Back in beta, it counts again.
        expect((await t.carol("POST", "/v1/orgs/beta/members", { user: "alice" })).status).toBe(200);
        expect((await t.bob<Environment>("GET", env(app.envId))).body.access).toBe("user");
        // With an org alice stays in as well, only that one's share counts, in the list too.
        expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
        for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/acme/members", { user })).status).toBe(200);
        expect((await t.alice("POST", env(app.envId, "/shares"), { with: "org:acme", role: "viewer" })).status).toBe(200);
        expect((await t.carol("DELETE", "/v1/orgs/beta/members/alice")).status).toBe(200);
        expect((await t.bob<Environment>("GET", env(app.envId))).body.access).toBe("viewer");
        expect((await t.bob<{ items: Environment[] }>("GET", "/v1/environments")).body.items.map((each) => each.access)).toEqual(["viewer"]);
        expect((await t.bob("POST", env(app.envId, ":connect"), { runtime: "control" })).status).toBe(403);
      } else {
        // Where shares may cross orgs, a share with an org stands whoever its owner is in.
        expect((await t.bob<Environment>("GET", env(app.envId))).body.access).toBe("user");
        expect(cut).toEqual([]);
      }
    }
  });
});

describe("sharing with roles", () => {
  it("gives each role what it may do, and says what user and admin let people do", async () => {
    const t = await setup();
    const app = await t.create("app");

    const asViewer = await t.alice<ShareList>("POST", env("app", "/shares"), { with: "bob", role: "viewer" });
    expect(asViewer.status).toBe(200);
    expect(asViewer.body.items).toEqual([{ with: "bob", kind: "user", role: "viewer", grantedBy: "alice", createdAt: expect.any(String) }]);
    expect(asViewer.body.notes).toEqual(["bob can see alice/app (status, logs, cost and its exposed ports), but not open its previews; nothing runs in it as them."]);
    // A viewer sees it, as alice/app, with its role; connects to nothing and changes nothing.
    expect((await t.bob<Environment>("GET", env("alice/app"))).body).toMatchObject({ envId: app.envId, access: "viewer" });
    expect((await t.bob<ShareList>("GET", env("alice/app", "/shares"))).body.items).toHaveLength(1);
    for (const [method, suffix, body] of [["POST", ":connect", {}], ["POST", ":pause", {}], ["DELETE", "", undefined], ["POST", "/shares", { with: "carol", role: "viewer" }], ["PATCH", "", { name: "x" }]] as const) {
      const refused = await t.bob(method, env("alice/app", suffix), body);
      expect([refused.status, refused.body.error?.code], `${method} ${suffix}`).toEqual([403, "forbidden"]);
    }
    expect((await t.bob("POST", env("alice/app", ":connect"))).body.error?.message).toBe("connecting to its runtimes needs the user role, and you have viewer access to alice/app; ask its owner to share it with you at that role");

    const asUser = await t.alice<ShareList>("POST", env("app", "/shares"), { with: "bob", role: "user" });
    expect(asUser.body.notes[0]).toBe("bob can run commands in alice/app as its Linux user (dev), the same account as its owner: they can read every file and secret there, and read, write into and stop the owner's shells. Share as viewer to let them look without that.");
    expect((await t.bob("POST", env("alice/app", ":connect"))).status).toBe(200);
    expect((await t.bob("POST", env("alice/app", ":pause"), {})).status).toBe(403);

    await t.alice("POST", env("app", "/shares"), { with: "bob", role: "admin" });
    expect((await t.bob<Environment>("GET", env("alice/app"))).body.access).toBe("admin");
    expect((await t.bob("POST", env("alice/app", ":pause"), {})).status).toBe(202);
    // An admin re-shares up to user, never admin, and cannot rename.
    expect((await t.bob("POST", env("alice/app", "/shares"), { with: "carol", role: "user" })).status).toBe(200);
    expect((await t.bob("POST", env("alice/app", "/shares"), { with: "carol", role: "admin" })).body.error?.message).toContain("you can share it up to user");
    expect((await t.bob("PATCH", env("alice/app"), { name: "bobs" })).body.error?.code).toBe("forbidden");
    expect((await t.carol<Environment>("GET", env("alice/app"))).body.access).toBe("user");

    // The audit names the environment even when a role refused.
    expect(readAudit(t.dataDir).filter((e) => e.user === "bob" && e.result === "forbidden").every((e) => e.envId === app.envId)).toBe(true);
  });

  it("shows a viewer the spec's names, never its values: env maps, commands, build args, MCP servers", async () => {
    const t = await setup({ mcp: { allowHttp: ["**"], allowStdio: ["**"] } });
    const SECRET = "sk-live-0123456789abcdef";
    const spec = {
      remoteUser: "dev",
      containerEnv: { API_KEY: SECRET, PLAIN: "info" },
      remoteEnv: { DB_URL: `postgres://app:${SECRET}@db/app` },
      postCreateCommand: `curl -H 'Authorization: Bearer ${SECRET}' https://example.test/setup | sh`,
      postStartCommand: { warm: ["sh", "-c", `echo ${SECRET}`] },
      customizations: {
        hangar: { env: { TOKEN: SECRET }, mcp: { tools: { type: "http", url: `https://mcp.example.test/v1?key=${SECRET}`, headers: { authorization: `Bearer ${SECRET}` } }, local: { type: "stdio", command: "/usr/local/bin/mcp-local", args: ["--key", SECRET], env: { KEY: SECRET } } } },
        vscode: { settings: { "tool.token": SECRET } },
      },
    };
    const made = await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "keys", spec });
    expect(made.status, JSON.stringify(made.body)).toBe(202);
    await t.alice("POST", env("keys", "/shares"), { with: "bob", role: "viewer" });
    await t.alice("POST", env("keys", "/shares"), { with: "carol", role: "user" });

    const viewed = (await t.bob<Environment>("GET", env("alice/keys"))).body;
    const listed = (await t.bob<{ items: Environment[] }>("GET", "/v1/environments?scope=shared")).body.items[0]!;
    const streamed = (await readEvents(`${t.url}${env(made.body.envId, "/events")}`, TOKENS.bob, () => true))[0]!;
    for (const [what, env] of [["get", viewed], ["list", listed], ["events", streamed]] as const) {
      const seen = env as Environment & { spec: Spec };
      expect(JSON.stringify(seen), what).not.toContain(SECRET);
      // The names stay, so a viewer still sees what the environment is given.
      expect(Object.keys(seen.spec.containerEnv ?? {}), what).toEqual(expect.arrayContaining(["API_KEY", "PLAIN"]));
      expect(Object.keys(seen.spec.remoteEnv ?? {}), what).toEqual(expect.arrayContaining(["DB_URL"]));
      expect(Object.keys((seen.spec.customizations as { hangar: { env: object } }).hangar.env), what).toEqual(expect.arrayContaining(["TOKEN"]));
      expect(seen.spec.remoteUser, what).toBe("dev");
    }
    // A user runs commands as the environment's Linux user, and could read them there anyway: they see the values.
    expect(JSON.stringify((await t.carol<Environment>("GET", env("alice/keys"))).body)).toContain(SECRET);
    expect(JSON.stringify((await t.alice<Environment>("GET", env("keys"))).body)).toContain(SECRET);
  });

  it("refuses nobody, the owner, unknown people and what policy forbids", async () => {
    const t = await setup();
    await t.create("app");
    const share = (body: unknown) => t.alice("POST", env("app", "/shares"), body);
    expect((await share({ with: "alice", role: "viewer" })).body.error).toMatchObject({ code: "invalid_spec", message: "alice owns app" });
    expect((await share({ with: "mallory", role: "viewer" })).body.error?.message).toContain("nobody called mallory has signed in to this Hangar yet");
    expect((await share({ with: "bob", role: "owner" })).status).toBe(400);
    // Not shared with you reads as not found, by id or by name.
    expect((await t.bob("GET", env("alice/app"))).status).toBe(404);
    expect((await t.bob("POST", env("alice/app", "/shares"), { with: "bob", role: "admin" })).status).toBe(404);

    const capped = await setup({ sharing: { maxRole: "user" } });
    await capped.create("app");
    expect((await capped.alice("POST", env("app", "/shares"), { with: "bob", role: "admin" })).body.error).toMatchObject({ code: "policy_denied", message: "policy lets environments be shared up to user (sharing.maxRole)" });
    const off = await setup({ sharing: { enabled: false } });
    await off.create("app");
    expect((await off.alice("POST", env("app", "/shares"), { with: "bob", role: "viewer" })).body.error?.code).toBe("policy_denied");
  });

  it("lists the caller's own, shared, or both, with each one's role; deleted ones are the owner's alone", async () => {
    const t = await setup();
    const app = await t.create("app");
    const mine = (await t.bob<Environment>("POST", "/v1/environments", { template: "default", name: "bobs" })).body;
    await t.alice("POST", env("app", "/shares"), { with: "bob", role: "user" });
    const ids = async (query: string) => (await t.bob<{ items: Environment[] }>("GET", `/v1/environments${query}`)).body.items.map((e) => [e.name, e.access]);
    expect(await ids("")).toEqual([["bobs", "owner"], ["app", "user"]]);
    expect(await ids("?scope=own")).toEqual([["bobs", "owner"]]);
    expect(await ids("?scope=shared")).toEqual([["app", "user"]]);
    expect(mine.name).toBe("bobs");

    await t.alice("DELETE", env("app"));
    expect(await ids("?scope=shared")).toEqual([]);
    // Bringing it back is the owner's: a sharee's resume finds nothing.
    expect((await t.bob("POST", env(app.envId, ":resume"), {})).status).toBe(404);
    expect((await t.bob("GET", env(app.envId, "/snapshots"))).status).toBe(404);
  });

  it("lets the owner remove anyone, an admin those up to user, and anyone leave", async () => {
    const t = await setup();
    await t.create("app");
    await t.alice("POST", env("app", "/shares"), { with: "bob", role: "admin" });
    await t.alice("POST", env("app", "/shares"), { with: "carol", role: "admin" });
    // An admin cannot remove another admin, nor lower them.
    expect((await t.bob("DELETE", env("alice/app", "/shares/carol"))).body.error?.message).toBe("carol is an admin of alice/app; only its owner can remove that");
    expect((await t.bob("POST", env("alice/app", "/shares"), { with: "carol", role: "viewer" })).body.error?.message).toBe("carol is an admin of alice/app; only its owner can change that");
    // Anyone can leave.
    expect((await t.carol<ShareList>("DELETE", env("alice/app", "/shares/carol"))).body.items.map((s) => s.with)).toEqual(["bob"]);
    expect((await t.carol("GET", env("alice/app"))).status).toBe(404);
    expect((await t.alice<ShareList>("DELETE", env("app", "/shares/bob"))).body.items).toEqual([]);
    expect((await t.alice("DELETE", env("app", "/shares/bob"))).status).toBe(404);
  });
});
