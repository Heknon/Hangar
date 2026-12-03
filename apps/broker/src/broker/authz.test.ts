import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type ApiToken, type Environment, type GatewayCreated, type TokenScope } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import type { AccessRole } from "@hangar/protocol";

/**
 * The authorization matrix (next.md section 17): every environment route, for every way of holding it (its
 * owner, each share role, an org's owner, maker and plain member, a stranger, an operator admin), and for
 * every API token scope. A cell is right when an allowed caller gets past authorization (whatever the
 * route then answers) and a refused one gets exactly the refusal it should: not found when it has no
 * access at all (it cannot tell the environment exists), forbidden when its role or scope is too small.
 */

const STATIC: Record<string, string> = {
  alice: TOKENS.alice,
  bob: TOKENS.bob,
  root: TOKENS.root,
  carol: "carol-token-0123456789a",
  dave: "dave-token-0123456789ab",
  erin: "erin-token-0123456789ab",
  frank: "frank-token-0123456789a",
  grace: "grace-token-0123456789a",
};

type Action = "read" | "preview" | "connect" | "control" | "ports" | "links" | "pause" | "delete" | "share" | "rename";
const RANK: Record<AccessRole, number> = { viewer: 1, user: 2, admin: 3, owner: 4 };
const NEEDS: Record<Action, AccessRole> = { read: "viewer", preview: "viewer", connect: "user", control: "user", ports: "user", links: "admin", pause: "admin", delete: "admin", share: "admin", rename: "owner" };

/** Each environment route: what it does to it, and the token scope it needs. */
const ROUTES: { name: string; action: Action; scope: TokenScope; call: (ref: string) => [string, string, unknown?] }[] = [
  { name: "get", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}`] },
  { name: "list shares", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/shares`] },
  { name: "connect", action: "connect", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}:connect`, {}] },
  { name: "run", action: "control", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}:run`, { argv: ["true"] }] },
  { name: "pause", action: "pause", scope: "envs:pause", call: (ref) => ["POST", `/v1/environments/${ref}:pause`, {}] },
  { name: "resume", action: "pause", scope: "envs:pause", call: (ref) => ["POST", `/v1/environments/${ref}:resume`, {}] },
  { name: "share", action: "share", scope: "admin", call: (ref) => ["POST", `/v1/environments/${ref}/shares`, { with: "grace", role: "viewer" }] },
  { name: "rename", action: "rename", scope: "admin", call: (ref) => ["PATCH", `/v1/environments/${ref}`, { name: `renamed-${Math.random().toString(36).slice(2, 8)}` }] },
  { name: "delete", action: "delete", scope: "envs:delete", call: (ref) => ["DELETE", `/v1/environments/${ref}`] },
  // Ports (every environment here has port 3000 exposed to links by its maker): a private preview's token is a
  // viewer's; exposing and closing a user's; anything to do with share links an admin's.
  { name: "list ports", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/ports`] },
  { name: "open a private preview", action: "preview", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}:connect`, { runtime: "p3000" }] },
  { name: "expose a port privately", action: "ports", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}/ports`, { port: 3001 }] },
  { name: "expose a port to links", action: "links", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}/ports`, { port: 3002, visibility: "link" }] },
  { name: "close a port", action: "ports", scope: "envs:run", call: (ref) => ["DELETE", `/v1/environments/${ref}/ports/3000`] },
  { name: "make a share link", action: "links", scope: "admin", call: (ref) => ["POST", `/v1/environments/${ref}/ports/3000/links`, {}] },
  { name: "revoke share links", action: "links", scope: "admin", call: (ref) => ["DELETE", `/v1/environments/${ref}/ports/3000/links`] },
];

let broker: RunningBroker;
const as = (who: string) => api(broker.url, STATIC[who] ?? who);

beforeAll(async () => {
  const dataDir = tempDir();
  const tokens = Object.fromEntries(Object.entries(STATIC).map(([user, token]) => [token, { user, ...(user === "root" ? { admin: true } : {}) }]));
  broker = await startBroker(testConfig(dataDir, { auth: { tokens }, gatewayUrl: "https://gw.test", gatewayHostSuffix: "envs.test" }), {
    db: testDb(),
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    policy: Policy.parse({ ...testPolicy({ running: 500, total: 500 }) }),
    templates: testTemplates(),
    eventPollMs: 20,
    reaper: false,
  });
  for (const who of Object.keys(STATIC)) await as(who)("GET", "/v1/me");
  // acme: frank owns it; alice and erin are members.
  await as("frank")("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  for (const user of ["alice", "erin"]) await as("frank")("POST", "/v1/orgs/acme/members", { user });
});
afterAll(() => broker.close());

let made = 0;
/** A fresh environment of alice's, shared with bob (viewer), carol (user) and dave (admin). */
async function personal(): Promise<string> {
  const env = (await as("alice")<Environment>("POST", "/v1/environments", { template: "default", name: `p${made++}` })).body;
  for (const [user, role] of [["bob", "viewer"], ["carol", "user"], ["dave", "admin"]] as const) {
    expect((await as("alice")("POST", `/v1/environments/${env.envId}/shares`, { with: user, role })).status).toBe(200);
  }
  await exposed(env.envId);
  return env.envId;
}

/** A fresh environment alice made in acme; with `orgRole`, shared with every member of acme at it. */
async function orgOwned(orgRole?: "viewer" | "user"): Promise<string> {
  const env = (await as("alice")<Environment>("POST", "/v1/environments", { template: "default", name: `o${made++}`, org: "acme" })).body;
  if (orgRole) expect((await as("alice")("POST", `/v1/environments/${env.envId}/shares`, { with: "org:acme", role: orgRole })).status).toBe(200);
  await exposed(env.envId);
  return env.envId;
}

/** Port 3000 of the environment, exposed to share links by its maker. */
async function exposed(envId: string) {
  expect((await as("alice")("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" })).status).toBe(200);
}

const allowed = (role: AccessRole | undefined, action: Action) => !!role && RANK[role] >= RANK[NEEDS[action]];

async function expectCell(who: string, route: (typeof ROUTES)[number], ref: string, role: AccessRole | undefined) {
  const [method, path, body] = route.call(ref);
  const response = await as(who)(method, path, body);
  const cell = `${who} (${role ?? "no access"}) ${route.name}`;
  if (allowed(role, route.action)) expect([401, 403, 404], `${cell}: ${JSON.stringify(response.body)}`).not.toContain(response.status);
  else if (!role) expect([response.status, response.body.error?.code], cell).toEqual([404, "not_found"]);
  else expect([response.status, response.body.error?.code], cell).toEqual([403, "forbidden"]);
}

describe("the authorization matrix", () => {
  const holders: [string, AccessRole | undefined][] = [
    ["alice", "owner"],
    ["dave", "admin"],
    ["carol", "user"],
    ["bob", "viewer"],
    ["erin", undefined],
    ["root", "owner"],
  ];
  for (const route of ROUTES) {
    it(`${route.name}: an owner, each share role, a stranger and an operator admin`, async () => {
      for (const [who, role] of holders) await expectCell(who, route, await personal(), role);
    });
  }

  for (const route of ROUTES) {
    it(`${route.name}: an org's owner, the member who made it, other members (with and without an org share), outsiders`, async () => {
      // frank owns acme; alice made it; erin is a plain member; bob is outside acme.
      for (const [who, role] of [["frank", "owner"], ["alice", "owner"], ["erin", undefined], ["bob", undefined]] as const) await expectCell(who, route, await orgOwned(), role);
      for (const shared of ["viewer", "user"] as const) {
        await expectCell("erin", route, await orgOwned(shared), shared);
        await expectCell("bob", route, await orgOwned(shared), undefined);
      }
    });
  }

  const scopes: TokenScope[] = ["envs:read", "envs:create", "envs:run", "envs:pause", "envs:delete", "snapshots:write", "zones:request", "admin"];
  /** Acting scopes see what they act on: `envs:read` comes with them. */
  const covers = (scope: TokenScope, needed: TokenScope) => scope === "admin" || scope === needed || (needed === "envs:read" && scope !== "envs:read" ? true : false);
  for (const scope of scopes) {
    it(`a token with ${scope} only, on its owner's environment and a viewer's`, async () => {
      const made = await as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `t-${scope}`, scopes: [scope] });
      const viewerToken = await as("bob")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `t-${scope}`, scopes: [scope] });
      for (const route of ROUTES) {
        for (const [token, role] of [[made.body.token, "owner"], [viewerToken.body.token, "viewer"]] as const) {
          const [method, path, body] = route.call(await personal());
          const response = await api(broker.url, token)(method, path, body);
          const cell = `${scope} token of a ${role}: ${route.name}`;
          if (!covers(scope, route.scope)) {
            expect([response.status, response.body.error?.message], cell).toEqual([403, expect.stringContaining(`do not include ${route.scope}`)]);
          } else if (allowed(role, route.action)) {
            expect([401, 403, 404], `${cell}: ${JSON.stringify(response.body)}`).not.toContain(response.status);
          } else {
            // The scope passes; the role still decides.
            expect([response.status, response.body.error?.code], cell).toEqual([403, "forbidden"]);
          }
        }
      }
      // A narrow token mints no tokens, and runs no orgs, gateways or retention.
      if (scope !== "admin") {
        const narrow = api(broker.url, made.body.token);
        for (const [method, path, body] of [
          ["POST", "/v1/me/tokens", { name: "wider", scopes: ["admin"] }],
          ["POST", "/v1/orgs", { slug: `x${made.body.id.slice(-6).toLowerCase()}`, name: "X" }],
          ["POST", "/v1/orgs/acme/members", { user: "grace" }],
          ["POST", "/v1/gateways", { url: "https://gw.example.test" }],
          ["PUT", "/v1/me/retention", { deletedDays: 5 }],
          ["DELETE", "/v1/me/tokens/whatever", undefined],
        ] as const) {
          const response = await narrow(method, path, body);
          expect([response.status, response.body.error?.code], `${scope} token: ${method} ${path}`).toEqual([403, "forbidden"]);
        }
      }
    });
  }

  it("orgs, their retention and gateways: members read, admins run, outsiders learn nothing", async () => {
    const cases: [string, string, string, unknown, number][] = [
      ["bob", "GET", "/v1/orgs/acme", undefined, 404],
      ["erin", "GET", "/v1/orgs/acme", undefined, 200],
      ["erin", "PATCH", "/v1/orgs/acme", { name: "Mine now" }, 403],
      ["alice", "DELETE", "/v1/orgs/acme", undefined, 403],
      ["erin", "POST", "/v1/orgs/acme/members", { user: "grace" }, 403],
      ["bob", "POST", "/v1/orgs/acme/members", { user: "grace" }, 404],
      ["erin", "DELETE", "/v1/orgs/acme/members/alice", undefined, 403],
      ["bob", "GET", "/v1/orgs/acme/retention", undefined, 404],
      ["erin", "GET", "/v1/orgs/acme/retention", undefined, 200],
      ["erin", "PUT", "/v1/orgs/acme/retention", { deletedDays: 5 }, 403],
      ["erin", "POST", "/v1/gateways", { url: "https://gw.example.test", org: "acme" }, 403],
      ["bob", "POST", "/v1/gateways", { url: "https://gw.example.test", org: "acme" }, 404],
      ["root", "GET", "/v1/orgs/acme", undefined, 200],
    ];
    for (const [who, method, path, body, status] of cases) expect((await as(who)(method, path, body)).status, `${who} ${method} ${path}`).toBe(status);
    // A gateway is its owner's (or its org admins') to check and remove.
    const gw = (await as("frank")<GatewayCreated>("POST", "/v1/gateways", { url: "https://gw.example.test", org: "acme" })).body;
    for (const [who, status] of [["bob", 404], ["erin", 403]] as const) {
      expect((await as(who)("DELETE", `/v1/gateways/${gw.id}`)).status, who).toBe(status);
    }
    expect((await as("frank")("DELETE", `/v1/gateways/${gw.id}`)).status).toBe(200);
    // Takeover is an org admin's, never a sharer's or a plain member's.
    const env = await orgOwned("user");
    expect((await as("erin")("POST", `/v1/environments/${env}:takeover`)).status).toBe(403);
    expect((await as("bob")("POST", `/v1/environments/${env}:takeover`)).status).toBe(404);
    // An admin is let through, and told there is nothing to take over while its maker is a member.
    expect((await as("frank")("POST", `/v1/environments/${env}:takeover`)).status).toBe(409);
  });

  it("nothing answers without credentials but what is public, and internal routes want their own secret", async () => {
    const anonymous = api(broker.url, undefined);
    for (const [method, path] of [
      ["GET", "/v1/me"],
      ["GET", "/v1/environments"],
      ["POST", "/v1/environments"],
      ["GET", "/v1/environments/env-00000000"],
      ["POST", "/v1/environments/env-00000000:connect"],
      ["GET", "/v1/environments/env-00000000/shares"],
      ["GET", "/v1/orgs"],
      ["GET", "/v1/orgs/acme"],
      ["GET", "/v1/gateways"],
      ["GET", "/v1/me/retention"],
      ["GET", "/v1/me/tokens"],
      ["POST", "/v1/auth/invites"],
      ["GET", "/v1/providers"],
      ["GET", "/v1/templates"],
      ["GET", "/v1/zone-requests"],
    ] as const) {
      expect((await anonymous(method, path)).status, `${method} ${path}`).toBe(401);
    }
    for (const path of ["/healthz", "/.well-known/hangar", "/.well-known/jwks.json", "/v1/auth/providers"]) expect((await anonymous("GET", path)).status, path).toBe(200);
    for (const [method, path, token] of [
      ["POST", "/internal/tick/reap", "not-the-cron-secret-at-all"],
      ["POST", "/v1/internal/activity", TOKENS.alice],
      ["GET", "/v1/internal/telemetry-key", TOKENS.root],
      ["GET", "/v1/gateway/self", TOKENS.alice],
    ] as const) {
      expect((await api(broker.url, token)(method, path, method === "GET" ? undefined : {})).status, `${method} ${path}`).toBeOneOf([401, 404]);
    }
  });
});
