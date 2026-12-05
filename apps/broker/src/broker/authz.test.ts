import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { request } from "node:http";
import { Policy, type ApiToken, type Environment, type GatewayCreated, type TokenScope } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS, type ApiBody } from "../testkit.ts";
import type { AccessRole } from "@islet/protocol";
import { API_ROUTES, routeTemplate } from "./http.ts";
import { routeAuth } from "../openapi/spec.ts";

/**
 * The authorization matrix (next.md section 17): every environment route, for every way of holding it (its
 * owner, each share role, an org's owner, maker and plain member, a stranger, an operator admin), and for
 * every API token scope. A cell is right when an allowed caller gets past authorization (whatever the
 * route then answers) and a refused one gets exactly the refusal it should: not found when it has no
 * access at all (it cannot tell the environment exists), forbidden when its role or scope is too small.
 * Every other route has a row saying who may call it. The router answers only API_ROUTES, and a route
 * there without a row here fails "has a row for every route the router answers".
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

type Action = "read" | "preview" | "connect" | "control" | "ports" | "links" | "pause" | "delete" | "snapshots" | "zones" | "network" | "move" | "share" | "rename" | "restore";
const RANK: Record<AccessRole, number> = { viewer: 1, user: 2, admin: 3, owner: 4 };
const NEEDS: Record<Action, AccessRole> = {
  read: "viewer",
  // A preview reaches what the environment serves, as the people who can run it do (round 2, N2).
  preview: "user",
  connect: "user",
  control: "user",
  ports: "user",
  links: "admin",
  pause: "admin",
  delete: "admin",
  snapshots: "admin",
  zones: "admin",
  network: "admin",
  move: "admin",
  share: "admin",
  rename: "owner",
  restore: "owner",
};

/** What a row's preparation made for its call: a snapshot of the environment. */
interface Made {
  snapshot?: string;
}

/** One environment route, as one way of calling it. */
interface Row {
  name: string;
  /** `METHOD template`, as API_ROUTES has it. */
  route: string;
  action: Action;
  /** The token scope it needs (scopes.ts). */
  scope: TokenScope;
  /** One more the broker asks for. */
  also?: TokenScope;
  call: (ref: string, made: Made) => [string, string, unknown?];
  /** Sent as an event stream or a WebSocket upgrade rather than a JSON request. */
  via?: "events" | "upgrade";
  /** What its owner does first, before each call. */
  prepare?: (envId: string) => Promise<Made>;
  /** Called on the environment once deleted: then only those with the owner role on it have any role. */
  deleted?: boolean;
  /** Who gets past authorization, when it is not by role on the environment. */
  allows?: (who: string, org: boolean) => boolean;
}

const ZONE = "z-abc123";

/** A fresh light snapshot of the environment, as its owner's (what the restore row and restoreFrom start from). */
async function snapshotOf(envId: string): Promise<Made> {
  const row = (await broker.broker.store.getEnv(envId))!;
  const id = `snap-${Math.random().toString(36).slice(2, 10)}`;
  await broker.broker.store.insertSnapshot({ id, envId, owner: row.owner, key: `${envId}/${id}.tar.gz`, size: 1, reason: "manual", createdAt: new Date().toISOString() });
  return { snapshot: id };
}

/**
 * `POST /v1/environments` with `restoreFrom` one of this environment's snapshots: a create (its row is in
 * ELSEWHERE, signed-in), which reaches the environment through its snapshot, so it has these cells too. It
 * needs `snapshots` on the snapshot's environment, as the other snapshot routes do (review r4, N1).
 */
const RESTORE_FROM: Row = {
  name: "create restoring one of its snapshots",
  route: "POST /v1/environments",
  action: "snapshots",
  scope: "envs:create",
  prepare: snapshotOf,
  call: (_ref, made) => ["POST", "/v1/environments", { template: "default", name: `r${made.snapshot!.slice(5)}`, restoreFrom: made.snapshot }],
};

/** Each environment route: what it does to it, and the token scope it needs. */
/** Ports are published to a network (review S4): alice puts the environment in one of her own, once. */
async function inANetwork(envId: string): Promise<void> {
  // An org's environment goes in a network of that org's, as frank (its owner) makes it.
  const { body } = await as("alice")<{ org?: string }>("GET", `/v1/environments/${envId}`);
  const who = body.org ? "frank" : "alice";
  const name = `p-${envId.slice(-8)}`;
  await as(who)("POST", "/v1/networks", { name, ...(body.org ? { org: body.org } : {}) });
  const added = await as(who)("POST", `/v1/networks/${body.org ? `${body.org}%2F` : ""}${name}/members`, { env: envId });
  expect([200, 409]).toContain(added.status);
}

const ROUTES: Row[] = [
  { name: "get", route: "GET /v1/environments/{id}", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}`] },
  { name: "follow events", route: "GET /v1/environments/{id}/events", action: "read", scope: "envs:read", via: "events", call: (ref) => ["GET", `/v1/environments/${ref}/events`] },
  { name: "list snapshots", route: "GET /v1/environments/{id}/snapshots", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/snapshots`] },
  { name: "list shares", route: "GET /v1/environments/{id}/shares", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/shares`] },
  // Its cost is seen with it: status, logs and cost are a viewer's (next.md section 17).
  { name: "read its cost", route: "GET /v1/environments/{id}/cost", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/cost`] },
  { name: "connect", route: "POST /v1/environments/{id}:connect", action: "connect", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}:connect`, {}] },
  { name: "run", route: "POST /v1/environments/{id}:run", action: "control", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}:run`, { argv: ["true"] }] },
  { name: "run over a WebSocket", route: "GET /v1/environments/{id}:run", action: "control", scope: "envs:run", via: "upgrade", call: (ref) => ["GET", `/v1/environments/${ref}:run`] },
  { name: "pause", route: "POST /v1/environments/{id}:pause", action: "pause", scope: "envs:pause", call: (ref) => ["POST", `/v1/environments/${ref}:pause`, {}] },
  { name: "resume", route: "POST /v1/environments/{id}:resume", action: "pause", scope: "envs:pause", call: (ref) => ["POST", `/v1/environments/${ref}:resume`, {}] },
  { name: "share", route: "POST /v1/environments/{id}/shares", action: "share", scope: "admin", call: (ref) => ["POST", `/v1/environments/${ref}/shares`, { with: "grace", role: "viewer" }] },
  {
    name: "unshare someone else",
    route: "DELETE /v1/environments/{id}/shares/{id}",
    action: "share",
    scope: "admin",
    prepare: async (envId) => (expect((await as("alice")("POST", `/v1/environments/${envId}/shares`, { with: "grace", role: "viewer" })).status).toBe(200), {}),
    call: (ref) => ["DELETE", `/v1/environments/${ref}/shares/grace`],
  },
  { name: "rename", route: "PATCH /v1/environments/{id}", action: "rename", scope: "admin", call: (ref) => ["PATCH", `/v1/environments/${ref}`, { name: `renamed-${Math.random().toString(36).slice(2, 8)}` }] },
  { name: "delete", route: "DELETE /v1/environments/{id}", action: "delete", scope: "envs:delete", call: (ref) => ["DELETE", `/v1/environments/${ref}`] },
  {
    name: "recreate once deleted",
    route: "POST /v1/environments/{id}:recreate",
    action: "restore",
    scope: "envs:create",
    deleted: true,
    prepare: async (envId) => (expect((await as("alice")("DELETE", `/v1/environments/${envId}`)).status).toBe(200), {}),
    call: (ref) => ["POST", `/v1/environments/${ref}:recreate`],
  },
  {
    name: "resume once deleted",
    route: "POST /v1/environments/{id}:resume",
    action: "restore",
    scope: "envs:pause",
    also: "envs:create",
    deleted: true,
    prepare: async (envId) => (expect((await as("alice")("DELETE", `/v1/environments/${envId}`)).status).toBe(200), {}),
    call: (ref) => ["POST", `/v1/environments/${ref}:resume`, {}],
  },
  // An org's admins take over what a member who left made: nobody's role on the environment lets them.
  { name: "take over", route: "POST /v1/environments/{id}:takeover", action: "restore", scope: "admin", allows: (who, org) => org && who === "frank", call: (ref) => ["POST", `/v1/environments/${ref}:takeover`] },
  // Ports (every environment here has port 3000 exposed to links by its maker): a private preview's token is a
  // viewer's; exposing and closing a user's; anything to do with share links an admin's.
  { name: "list ports", route: "GET /v1/environments/{id}/ports", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/ports`] },
  { name: "open a private preview", route: "POST /v1/environments/{id}:connect", action: "preview", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}:connect`, { runtime: "p3000" }] },
  { name: "expose a port privately", route: "POST /v1/environments/{id}/ports", action: "ports", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}/ports`, { port: 3001 }] },
  { name: "expose a port to links", route: "POST /v1/environments/{id}/ports", action: "links", scope: "envs:run", call: (ref) => ["POST", `/v1/environments/${ref}/ports`, { port: 3002, visibility: "link" }] },
  { name: "close a port", route: "DELETE /v1/environments/{id}/ports/{port}", action: "ports", scope: "envs:run", call: (ref) => ["DELETE", `/v1/environments/${ref}/ports/3000`] },
  { name: "make a share link", route: "POST /v1/environments/{id}/ports/{port}/links", action: "links", scope: "admin", call: (ref) => ["POST", `/v1/environments/${ref}/ports/3000/links`, {}] },
  { name: "revoke share links", route: "DELETE /v1/environments/{id}/ports/{port}/links", action: "links", scope: "admin", call: (ref) => ["DELETE", `/v1/environments/${ref}/ports/3000/links`] },
  // Zones and their apps (the zone does not exist: past authorization, its holder learns that).
  { name: "list zones", route: "GET /v1/environments/{id}/zones", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/zones`] },
  { name: "release a zone", route: "DELETE /v1/environments/{id}/zones/{id}", action: "zones", scope: "zones:request", call: (ref) => ["DELETE", `/v1/environments/${ref}/zones/${ZONE}`] },
  { name: "extend a zone", route: "POST /v1/environments/{id}/zones/{id}:extend", action: "zones", scope: "zones:request", call: (ref) => ["POST", `/v1/environments/${ref}/zones/${ZONE}:extend`, {}] },
  { name: "touch a zone", route: "POST /v1/environments/{id}/zones/{id}:touch", action: "zones", scope: "zones:request", call: (ref) => ["POST", `/v1/environments/${ref}/zones/${ZONE}:touch`, {}] },
  { name: "list a zone's apps", route: "GET /v1/environments/{id}/zones/{id}/apps", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/zones/${ZONE}/apps`] },
  { name: "read an app's logs", route: "GET /v1/environments/{id}/zones/{id}/apps/{id}/logs", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/zones/${ZONE}/apps/web/logs`] },
  { name: "deploy an app", route: "POST /v1/environments/{id}/zones/{id}/apps", action: "zones", scope: "zones:request", call: (ref) => ["POST", `/v1/environments/${ref}/zones/${ZONE}/apps`, {}] },
  { name: "remove an app", route: "DELETE /v1/environments/{id}/zones/{id}/apps/{id}", action: "zones", scope: "zones:request", call: (ref) => ["DELETE", `/v1/environments/${ref}/zones/${ZONE}/apps/web`] },
  {
    name: "delete a snapshot",
    route: "DELETE /v1/snapshots/{id}",
    action: "snapshots",
    scope: "snapshots:write",
    prepare: async (envId) => {
      const row = (await broker.broker.store.getEnv(envId))!;
      const id = `snap-${Math.random().toString(36).slice(2, 10)}`;
      await broker.broker.store.insertSnapshot({ id, envId, owner: row.owner, key: `${envId}/${id}.tar.gz`, size: 1, reason: "manual", createdAt: new Date().toISOString() });
      return { snapshot: id };
    },
    call: (_ref, made) => ["DELETE", `/v1/snapshots/${made.snapshot}`],
  },
  // Named snapshots and fork (phase 3): saving, restoring and forking are managing its snapshots (admin); a
  // viewer and a user get none of them. A fork is the forker's own environment, so it also needs envs:create.
  {
    name: "save a named snapshot",
    route: "POST /v1/environments/{id}/snapshots",
    action: "snapshots",
    scope: "snapshots:write",
    call: (ref) => ["POST", `/v1/environments/${ref}/snapshots`, { name: `s-${Math.random().toString(36).slice(2, 8)}` }],
  },
  {
    name: "restore a snapshot",
    route: "POST /v1/environments/{id}:restore",
    action: "snapshots",
    scope: "snapshots:write",
    prepare: snapshotOf,
    call: (ref, made) => ["POST", `/v1/environments/${ref}:restore`, { snapshot: made.snapshot }],
  },
  // Networks (phase 4b): seeing what it publishes is a viewer's; publishing to its networks and moving it an admin's.
  { name: "list network ports", route: "GET /v1/environments/{id}/network-ports", action: "read", scope: "envs:read", call: (ref) => ["GET", `/v1/environments/${ref}/network-ports`] },
  {
    name: "publish a port to its network",
    route: "POST /v1/environments/{id}/network-ports",
    action: "network",
    scope: "admin",
    prepare: async (envId) => (await inANetwork(envId), {}),
    call: (ref) => ["POST", `/v1/environments/${ref}/network-ports`, { port: 5432 }],
  },
  {
    name: "unpublish a port",
    route: "DELETE /v1/environments/{id}/network-ports/{port}",
    action: "network",
    scope: "admin",
    prepare: async (envId) => {
      await inANetwork(envId);
      expect((await as("alice")("POST", `/v1/environments/${envId}/network-ports`, { port: 6379 })).status).toBe(200);
      return {};
    },
    call: (ref) => ["DELETE", `/v1/environments/${ref}/network-ports/6379`],
  },
  { name: "move (dry run)", route: "POST /v1/environments/{id}:move", action: "move", scope: "admin", call: (ref) => ["POST", `/v1/environments/${ref}:move`, { provider: "local", dryRun: true }] },
  {
    name: "fork",
    route: "POST /v1/environments/{id}:fork",
    action: "snapshots",
    scope: "envs:create",
    call: (ref) => ["POST", `/v1/environments/${ref}:fork`, { name: `f-${Math.random().toString(36).slice(2, 8)}`, dryRun: true }],
  },
];

/**
 * Every other route: who may call it. `public`: anyone (a sign-in flow, discovery, health); `signed-in`: anyone
 * signed in, each route then deciding by what it touches (orgs, gateways, tokens: the tests below and its own);
 * `gateway`: the deployment's gateway secret or a registered gateway's token; `cron`: the scheduler's secret;
 * `environment`: an environment's own credential; `agent`: an agent's own credential (enroll: its one-time token); `payment-provider`: no credential but the payment provider's
 * signature on the body (cloud mode with payments on; billing.test.ts has its cells).
 */
type Who = "public" | "signed-in" | "gateway" | "cron" | "environment" | "payment-provider" | "agent";
const ELSEWHERE: Record<string, Who> = {
  "GET /.well-known/islet": "public",
  "GET /.well-known/jwks.json": "public",
  "GET /healthz": "public",
  "GET /readyz": "public",
  "GET /v1/openapi.json": "public",
  "GET /v1/exchange-rates": "public",
  "GET /v1/auth/providers": "public",
  "POST /v1/auth/login": "public",
  "POST /v1/auth/session": "public",
  "POST /v1/auth/invites:accept": "public",
  "GET /v1/auth/oidc/{id}/start": "public",
  "GET /v1/auth/oidc/callback": "public",
  "GET /api/auth/callback/{id}": "public",
  "GET /v1/oauth/callback": "public",
  "GET /internal/tick/{id}": "cron",
  "POST /internal/tick/{id}": "cron",
  "POST /v1/internal/activity": "gateway",
  "GET /v1/internal/revocations": "gateway",
  "GET /v1/gateway/self": "gateway",
  "GET /v1/internal/telemetry-key": "gateway",
  "POST /v1/internal/preview-links": "gateway",
  "GET /v1/environment/credentials": "environment",
  "GET /v1/environment/snapshot": "environment",
  "PUT /v1/environment/snapshot": "environment",
  "GET /v1/environment/forge-tokens": "environment",
  "GET /v1/environment/zones:kinds": "environment",
  "GET /v1/environment/zones": "environment",
  "POST /v1/environment/zones": "environment",
  "GET /v1/environment/zones/{id}": "environment",
  "DELETE /v1/environment/zones/{id}": "environment",
  "GET /v1/environment/zones/{id}/credentials": "environment",
  "POST /v1/environment/zones/{id}:resize": "environment",
  "POST /v1/environment/zones/{id}:extend": "environment",
  "POST /v1/environment/zones/{id}:touch": "environment",
  "GET /v1/environment/zones/{id}/apps": "environment",
  "POST /v1/environment/zones/{id}/apps": "environment",
  "DELETE /v1/environment/zones/{id}/apps/{id}": "environment",
  "GET /v1/environment/zones/{id}/apps/{id}/logs": "environment",
  "GET /v1/environment/network": "environment",
  "PUT /v1/environment/network": "environment",
  "POST /v1/environment/network/paths": "environment",
  "POST /v1/environment/identity-token": "environment",
  // The workload identity issuer's discovery and keys: what clouds fetch, unauthenticated.
  "GET /.well-known/openid-configuration": "public",
  "GET /.well-known/identity-jwks.json": "public",
  "POST /v1/auth/logout": "signed-in",
  "GET /v1/auth/session": "signed-in",
  "DELETE /v1/auth/session": "signed-in",
  "POST /v1/auth/invites": "signed-in",
  "PUT /v1/me/password": "signed-in",
  "GET /v1/me": "signed-in",
  "GET /v1/me/retention": "signed-in",
  "PUT /v1/me/retention": "signed-in",
  "GET /v1/me/tokens": "signed-in",
  "POST /v1/me/tokens": "signed-in",
  "DELETE /v1/me/tokens/{id}": "signed-in",
  "GET /v1/me/overrides": "signed-in",
  "PUT /v1/me/overrides": "signed-in",
  "DELETE /v1/me/overrides": "signed-in",
  "GET /v1/me/credentials": "signed-in",
  "PUT /v1/me/credentials/{id}": "signed-in",
  "DELETE /v1/me/credentials/{id}": "signed-in",
  "GET /v1/gateways": "signed-in",
  "POST /v1/gateways": "signed-in",
  "GET /v1/agents": "signed-in",
  "POST /v1/agents/enrollments": "signed-in",
  "GET /v1/agents/{id}": "signed-in",
  "DELETE /v1/agents/{id}": "signed-in",
  // An agent: enrolling takes its one-time token (in the body), everything else its own credential.
  "POST /v1/agent/enroll": "agent",
  "POST /v1/agent/register": "agent",
  "POST /v1/agent/poll": "agent",
  "POST /v1/agent/calls/{id}/result": "agent",
  "POST /v1/agent/credential:rotate": "agent",
  "POST /v1/agent/snapshots:begin": "agent",
  "POST /v1/agent/snapshots": "agent",
  "POST /v1/agent/snapshots:restore": "agent",
  "POST /v1/agent/snapshots:restored": "agent",
  "DELETE /v1/gateways/{id}": "signed-in",
  "POST /v1/gateways/{id}:check": "signed-in",
  "GET /v1/orgs": "signed-in",
  "POST /v1/orgs": "signed-in",
  "GET /v1/orgs/{id}": "signed-in",
  "PATCH /v1/orgs/{id}": "signed-in",
  "DELETE /v1/orgs/{id}": "signed-in",
  "GET /v1/orgs/{id}/retention": "signed-in",
  "PUT /v1/orgs/{id}/retention": "signed-in",
  // Currencies: one's own choice, an org's by its admins (currency.test.ts).
  "GET /v1/currency": "signed-in",
  "PUT /v1/me/currency": "signed-in",
  "PUT /v1/orgs/{id}/currency": "signed-in",
  // Cost: each decides by whose it is (one's own, an org's admins, operator admins), costs.test.ts and below.
  "GET /v1/costs": "signed-in",
  "GET /v1/budgets": "signed-in",
  "PUT /v1/budgets/{id}/{id}": "signed-in",
  "DELETE /v1/budgets/{id}/{id}": "signed-in",
  "POST /v1/orgs/{id}/members": "signed-in",
  "DELETE /v1/orgs/{id}/members/{id}": "signed-in",
  // A network is its owner's (or its org's): each route decides by the network, and adding an environment by the
  // admin role on it (networks.test.ts).
  "GET /v1/networks": "signed-in",
  "POST /v1/networks": "signed-in",
  "GET /v1/networks/{id}": "signed-in",
  "DELETE /v1/networks/{id}": "signed-in",
  "POST /v1/networks/{id}/members": "signed-in",
  "DELETE /v1/networks/{id}/members/{id}": "signed-in",
  // Cloud mode only (not found here): the org's owners and admins, cells in billing.test.ts.
  "GET /v1/orgs/{id}/billing": "signed-in",
  "POST /v1/orgs/{id}/billing:checkout": "signed-in",
  "POST /v1/orgs/{id}/billing:portal": "signed-in",
  "GET /v1/orgs/{id}/billing/invoices": "signed-in",
  "GET /v1/orgs/{id}/billing/invoices/{id}": "signed-in",
  "POST /v1/billing/paddle": "payment-provider",
  // Paddle's default payment link: a static page, public (the payer's browser), not found without Paddle.
  "GET /v1/billing/paddle/pay": "public",
  // Cloud mode with payments only: operator admins, cells in binding.test.ts.
  "GET /v1/billing/conflicts": "signed-in",
  "POST /v1/billing/conflicts/{id}:resolve": "signed-in",
  "POST /v1/billing/subscriptions/{id}:bind": "signed-in",
  "GET /v1/forges": "signed-in",
  "POST /v1/forges/{id}/oauth:start": "signed-in",
  "PUT /v1/forges/{id}/token": "signed-in",
  "DELETE /v1/forges/{id}": "signed-in",
  "GET /v1/artifactory": "signed-in",
  "DELETE /v1/artifactory": "signed-in",
  "PUT /v1/artifactory/token": "signed-in",
  "GET /v1/artifactory/repositories": "signed-in",
  "GET /v1/secrets": "signed-in",
  "GET /v1/network-profiles": "signed-in",
  "GET /v1/storage-volumes": "signed-in",
  "GET /v1/environments/events": "signed-in",
  "GET /v1/zone-requests/events": "signed-in",
  "POST /v1/hello": "signed-in",
  "POST /v1/specs:preview": "signed-in",
  "POST /v1/specs:check": "signed-in",
  "GET /v1/templates": "signed-in",
  "POST /v1/templates": "signed-in",
  "GET /v1/templates/{id}": "signed-in",
  "PUT /v1/templates/{id}": "signed-in",
  "DELETE /v1/templates/{id}": "signed-in",
  "GET /v1/catalog/templates": "signed-in",
  "GET /v1/catalog/templates/{id}/{id}": "signed-in",
  "POST /v1/catalog/templates/{id}/{id}:copy": "signed-in",
  "GET /v1/images": "signed-in",
  "POST /v1/images": "signed-in",
  "DELETE /v1/images/{id}": "signed-in",
  "GET /v1/provider-kinds": "signed-in",
  "GET /v1/stores": "signed-in",
  "POST /v1/stores": "signed-in",
  "POST /v1/stores:test": "signed-in",
  "DELETE /v1/stores/{id}": "signed-in",
  "PATCH /v1/stores/{id}": "signed-in",
  "GET /v1/storage": "signed-in",
  "GET /v1/providers": "signed-in",
  "POST /v1/providers": "signed-in",
  "POST /v1/providers:test": "signed-in",
  "GET /v1/providers/{id}": "signed-in",
  "PUT /v1/providers/{id}": "signed-in",
  "DELETE /v1/providers/{id}": "signed-in",
  "POST /v1/providers/{id}:test": "signed-in",
  // A user's own provider is its owner's to probe again; a shared one an operator admin's (fork.test.ts).
  "POST /v1/providers/{id}:check": "signed-in",
  "GET /v1/zone-requests": "signed-in",
  "POST /v1/zone-requests/{id}:approve": "signed-in",
  "POST /v1/zone-requests/{id}:deny": "signed-in",
  "GET /v1/environments": "signed-in",
  "POST /v1/environments": "signed-in",
  "GET /v1/environments:resumable": "signed-in",
  // Webhooks: the caller's own, an org's admins' (webhooks.test.ts).
  "GET /v1/webhooks": "signed-in",
  "POST /v1/webhooks": "signed-in",
  "GET /v1/webhooks/{id}": "signed-in",
  "PATCH /v1/webhooks/{id}": "signed-in",
  "DELETE /v1/webhooks/{id}": "signed-in",
  "POST /v1/webhooks/{id}:test": "signed-in",
  "POST /v1/webhooks/{id}:rotate": "signed-in",
  "GET /v1/webhooks/{id}/deliveries": "signed-in",
  "POST /v1/webhooks/{id}/deliveries/{id}:redeliver": "signed-in",
};

/** A path the route template stands for. */
const sample = (template: string) => template.replaceAll("{id}", ZONE).replaceAll("{port}", "3000");

let broker: RunningBroker;
const as = (who: string) => api(broker.url, STATIC[who] ?? who);

beforeAll(async () => {
  const dataDir = tempDir();
  const tokens = Object.fromEntries(Object.entries(STATIC).map(([user, token]) => [token, { user, ...(user === "root" ? { admin: true } : {}) }]));
  broker = await startBroker(testConfig(dataDir, { auth: { tokens }, gatewayUrl: "https://gw.test", gatewayHostSuffix: "envs.test" }), {
    db: testDb(),
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    policy: Policy.parse({ ...testPolicy({ running: 2000, total: 2000 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } }),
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

/** A WebSocket upgrade's answer: 101, or the refusal and its body. */
function upgrade(path: string, token: string): Promise<{ status: number; body: ApiBody }> {
  return new Promise((resolve, reject) => {
    const req = request(`${broker.url}${path}`, {
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13", authorization: `Bearer ${token}` },
    });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => (text += chunk.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: (text ? JSON.parse(text) : {}) as ApiBody }));
    });
    req.on("upgrade", (res, socket) => (socket.destroy(), resolve({ status: res.statusCode ?? 101, body: {} as ApiBody })));
    req.on("error", reject);
    req.end();
  });
}

/** The row's call on environment `ref`, with `token`, after what its owner does first. */
async function send(row: Row, ref: string, token: string): Promise<{ status: number; body: ApiBody }> {
  const [method, path, body] = row.call(ref, row.prepare ? await row.prepare(ref) : {});
  if (row.via === "upgrade") return upgrade(path, token);
  if (row.via === "events") {
    const response = await fetch(`${broker.url}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (response.ok) return (await response.body?.cancel(), { status: response.status, body: {} as ApiBody });
    return { status: response.status, body: (await response.json()) as ApiBody };
  }
  return api(broker.url, token)(method, path, body);
}

const allowed = (role: AccessRole | undefined, action: Action) => !!role && RANK[role] >= RANK[NEEDS[action]];

/**
 * One cell: `role` is what the caller holds on the environment before the row's preparation (on a deleted one
 * only the owner role counts). Let through means anything but 401, 403 and the environment's not found.
 */
async function expectCell(who: string, row: Row, ref: string, role: AccessRole | undefined, org: boolean, token = STATIC[who]!) {
  const response = await send(row, ref, token);
  const held = row.deleted && role !== "owner" ? undefined : role;
  const cell = `${who} (${held ?? "no access"}) ${row.name}`;
  const through = row.allows ? row.allows(who, org) : allowed(held, row.action);
  if (through) {
    expect([401, 403], `${cell}: ${JSON.stringify(response.body)}`).not.toContain(response.status);
    expect(response.body.error?.message, cell).not.toBe(`environment ${ref} not found`);
  } else if (!held) expect([response.status, response.body.error?.code], cell).toEqual([404, "not_found"]);
  else expect([response.status, response.body.error?.code], cell).toEqual([403, "forbidden"]);
}

describe("the authorization matrix", () => {
  it("has a row for every route the router answers, and each row calls the route it names", () => {
    const rows = new Set([...ROUTES.map((row) => row.route), ...Object.keys(ELSEWHERE)]);
    expect([...API_ROUTES].filter((route) => !rows.has(route)), "routes with no row").toEqual([]);
    expect([...rows].filter((route) => !API_ROUTES.has(route)), "rows for no route").toEqual([]);
    expect(ROUTES.map((row) => row.route).filter((route) => ELSEWHERE[route]), "rows in both").toEqual([]);
    for (const row of ROUTES) {
      const [method, path] = row.call("env-0000aaaa", { snapshot: "snap-0000aaaa" });
      expect(`${method} ${routeTemplate(path)}`, row.name).toBe(row.route);
    }
    for (const route of Object.keys(ELSEWHERE)) {
      const [method, template] = route.split(" ") as [string, string];
      expect(`${method} ${routeTemplate(sample(template))}`).toBe(route);
    }
  });

  it("says who may call each route as the OpenAPI document does", () => {
    const rows: Record<string, Who> = { ...Object.fromEntries(ROUTES.map((row) => [row.route, "signed-in" as const])), ...ELSEWHERE };
    for (const [route, who] of Object.entries(rows)) expect(routeAuth(route), `${route} is ${who} here but ${routeAuth(route)} in route-auth.ts, which the router and the OpenAPI document follow`).toBe(who);
  });

  it("answers nothing outside its routes, before asking who is calling", async () => {
    for (const [method, path] of [["PUT", "/v1/me"], ["POST", "/v1/environments/env-0000aaaa"], ["GET", "/v1/nothing-here"], ["PATCH", "/v1/snapshots/snap-0000aaaa"]] as const) {
      const response = await api(broker.url, undefined)(method, path, method === "GET" ? undefined : {});
      expect([response.status, response.body.error?.message], `${method} ${path}`).toEqual([404, `no route ${method} ${path}`]);
    }
  });

  it("each route that is not one environment's lets in only who its row says", async () => {
    // Sign-in flows answer with redirects, to identity providers among others: they are not followed.
    const call = async (method: string, path: string, token: string | undefined) => {
      const body = method === "GET" || method === "DELETE" ? undefined : "{}";
      const response = await fetch(`${broker.url}${path}`, {
        method,
        redirect: "manual",
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
      });
      const text = await response.text();
      return { status: response.status, body: (response.headers.get("content-type")?.includes("json") && text ? JSON.parse(text) : {}) as ApiBody };
    };
    for (const [route, who] of Object.entries(ELSEWHERE)) {
      const [method, template] = route.split(" ") as [string, string];
      const path = sample(template);
      const nobody = await call(method, path, undefined);
      // (Signed in, an event stream would stay open: only routes that take other credentials are asked so.)
      const asAlice = who === "public" || who === "signed-in" ? nobody : await call(method, path, STATIC.alice);
      if (who === "public") expect([401, 500], `${route} answers without credentials: ${JSON.stringify(nobody.body)}`).not.toContain(nobody.status);
      else if (who === "signed-in") expect([nobody.status, nobody.body.error?.code], route).toEqual([401, "unauthorized"]);
      // A user's own token is not what these take; the scheduler's tick is not there at all without its secret.
      else if (who === "cron") expect([401, 404], route).toContain(asAlice.status);
      // Self-hosted: no payment provider, so no webhook route; a user's token is no signature either way.
      else if (who === "payment-provider") for (const response of [nobody, asAlice]) expect([response.status, response.body.error?.code], route).toEqual([404, "not_found"]);
      else for (const response of [nobody, asAlice]) expect([response.status, response.body.error?.code], `${route} (${who})`).toEqual([401, "unauthorized"]);
    }
  }, 30_000);

  const holders: [string, AccessRole | undefined][] = [
    ["alice", "owner"],
    ["dave", "admin"],
    ["carol", "user"],
    ["bob", "viewer"],
    ["erin", undefined],
    ["root", "owner"],
  ];
  for (const row of ROUTES) {
    it(`${row.name}: an owner, each share role, a stranger and an operator admin`, async () => {
      for (const [who, role] of holders) await expectCell(who, row, await personal(), role, false);
    }, 30_000);
  }

  for (const row of ROUTES) {
    it(`${row.name}: an org's owner, the member who made it, other members (with and without an org share), outsiders`, async () => {
      // frank owns acme; alice made it; erin is a plain member; bob is outside acme.
      for (const [who, role] of [["frank", "owner"], ["alice", "owner"], ["erin", undefined], ["bob", undefined]] as const) await expectCell(who, row, await orgOwned(), role, true);
      for (const shared of ["viewer", "user"] as const) {
        await expectCell("erin", row, await orgOwned(shared), shared, true);
        await expectCell("bob", row, await orgOwned(shared), undefined, true);
      }
    }, 30_000);
  }

  it(`${RESTORE_FROM.name}: an owner, each share role, a stranger and an operator admin; an org's owner, maker, members and outsiders`, async () => {
    for (const [who, role] of holders) await expectCell(who, RESTORE_FROM, await personal(), role, false);
    for (const [who, role] of [["frank", "owner"], ["alice", "owner"], ["erin", undefined], ["bob", undefined]] as const) await expectCell(who, RESTORE_FROM, await orgOwned(), role, true);
    for (const shared of ["viewer", "user"] as const) {
      await expectCell("erin", RESTORE_FROM, await orgOwned(shared), shared, true);
      await expectCell("bob", RESTORE_FROM, await orgOwned(shared), undefined, true);
    }
  }, 60_000);

  it(`${RESTORE_FROM.name}: tokens by scope, and one whose limits leave its environment out`, async () => {
    for (const scope of ["envs:read", "envs:create", "snapshots:write", "admin"] as const) {
      const token = (await as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `rf-${scope}`, scopes: [scope] })).body.token;
      const viewer = (await as("bob")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `rf-${scope}`, scopes: [scope] })).body.token;
      for (const [who, held, role] of [["alice", token, "owner"], ["bob", viewer, "viewer"]] as const) {
        const ref = await personal();
        if (scope === "envs:create" || scope === "admin") await expectCell(who, RESTORE_FROM, ref, role, false, held);
        else expect((await send(RESTORE_FROM, ref, held)).body.error?.message, `${scope} token of a ${role}`).toContain("do not include envs:create");
      }
    }
    // Its owner's, but outside the token's limits: not there, as with every environment route.
    const limited = (await as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "rf-limited", scopes: ["envs:create"], limits: { name: "r*" } })).body.token;
    const response = await send(RESTORE_FROM, await personal(), limited);
    expect([response.status, response.body.error?.code, response.body.error?.path]).toEqual([404, "not_found", "restoreFrom"]);
  }, 60_000);

  const scopes: TokenScope[] = ["envs:read", "envs:create", "envs:run", "envs:pause", "envs:delete", "snapshots:write", "zones:request", "admin"];
  /** Acting scopes see what they act on: `envs:read` comes with them. */
  const covers = (scope: TokenScope, needed: TokenScope) => scope === "admin" || scope === needed || (needed === "envs:read" && scope !== "envs:read" ? true : false);
  for (const scope of scopes) {
    it(`a token with ${scope} only, on its owner's environment and a viewer's`, async () => {
      const made = await as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `t-${scope}`, scopes: [scope] });
      const viewerToken = await as("bob")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `t-${scope}`, scopes: [scope] });
      for (const row of ROUTES) {
        for (const [who, token, role] of [["alice", made.body.token, "owner"], ["bob", viewerToken.body.token, "viewer"]] as const) {
          const ref = await personal();
          const missing = [row.scope, ...(row.also ? [row.also] : [])].find((needed) => !covers(scope, needed));
          if (!missing) {
            // The scope passes; the role still decides.
            await expectCell(who, row, ref, role, false, token);
            continue;
          }
          const response = await send(row, ref, token);
          const cell = `${scope} token of a ${role}: ${row.name}`;
          // The router asks for the route's scope; the broker for one more only once it has found the environment
          // (it does not tell someone with no role on it that it exists).
          if (missing === row.also && row.deleted && role !== "owner") expect([response.status, response.body.error?.code], cell).toEqual([404, "not_found"]);
          else expect([response.status, response.body.error?.message], cell).toEqual([403, expect.stringContaining(`do not include ${missing}`)]);
        }
      }
      // A narrow token mints no tokens, and runs no orgs, gateways, retention or budgets.
      if (scope !== "admin") {
        const narrow = api(broker.url, made.body.token);
        for (const [method, path, body] of [
          ["POST", "/v1/me/tokens", { name: "wider", scopes: ["admin"] }],
          ["POST", "/v1/orgs", { slug: `x${made.body.id.slice(-6).toLowerCase()}`, name: "X" }],
          ["POST", "/v1/orgs/acme/members", { user: "grace" }],
          ["POST", "/v1/gateways", { url: "https://gw.example.test" }],
          ["POST", "/v1/webhooks", { url: "https://hooks.example.test", events: ["env.ready"] }],
          ["GET", "/v1/webhooks", undefined],
          ["PUT", "/v1/me/retention", { deletedDays: 5 }],
          ["PUT", "/v1/budgets/user/alice", { amount: 5 }],
          ["DELETE", "/v1/budgets/user/alice", undefined],
          ["DELETE", "/v1/me/tokens/whatever", undefined],
        ] as const) {
          const response = await narrow(method, path, body);
          expect([response.status, response.body.error?.code], `${scope} token: ${method} ${path}`).toEqual([403, "forbidden"]);
        }
      }
    }, 120_000);
  }

  it("orgs, their retention, cost and budgets, and gateways: members read, admins run, outsiders learn nothing", async () => {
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
      // An org's cost is its owners' and admins' (next.md section 17), not every member's.
      ["frank", "GET", "/v1/costs?org=acme", undefined, 200],
      ["erin", "GET", "/v1/costs?org=acme", undefined, 403],
      ["bob", "GET", "/v1/costs?org=acme", undefined, 404],
      ["root", "GET", "/v1/costs?org=acme", undefined, 200],
      ["bob", "GET", "/v1/costs?owner=alice", undefined, 404],
      ["erin", "PUT", "/v1/budgets/org/acme", { amount: 5 }, 403],
      ["bob", "PUT", "/v1/budgets/org/acme", { amount: 5 }, 404],
      ["erin", "PUT", "/v1/budgets/user/alice", { amount: 5 }, 403],
      ["erin", "PUT", "/v1/budgets/template/default", { amount: 5 }, 403],
      ["frank", "PUT", "/v1/budgets/org/acme", { amount: 5000 }, 200],
      ["frank", "DELETE", "/v1/budgets/org/acme", undefined, 200],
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
      ["GET", "/v1/costs"],
      ["GET", "/v1/budgets"],
      ["GET", "/v1/environments/env-00000000/cost"],
      ["GET", "/v1/me/tokens"],
      ["POST", "/v1/auth/invites"],
      ["GET", "/v1/providers"],
      ["GET", "/v1/templates"],
      ["GET", "/v1/zone-requests"],
    ] as const) {
      expect((await anonymous(method, path)).status, `${method} ${path}`).toBe(401);
    }
    for (const path of ["/healthz", "/.well-known/islet", "/.well-known/jwks.json", "/v1/auth/providers"]) expect((await anonymous("GET", path)).status, path).toBe(200);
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
