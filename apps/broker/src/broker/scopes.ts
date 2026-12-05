import { IsletError, type TokenLimits, type TokenScope } from "@islet/protocol";
import type { Principal } from "./auth.ts";

/**
 * The scope each route needs from an API token (next.md section 17), by method and route template. A
 * session, a static token or an OIDC token can do everything its user can; an API token only what its
 * scopes say. `admin` is everything the user can do. A route missing here needs `admin`: new routes are
 * closed to narrow tokens until someone decides otherwise.
 */
const ROUTES: Record<string, TokenScope | "any"> = {
  "POST /v1/auth/logout": "any",
  "GET /v1/auth/session": "any",
  "DELETE /v1/auth/session": "any",
  "GET /v1/me": "any",
  "POST /v1/hello": "any",

  "GET /v1/forges": "envs:read",
  "GET /v1/artifactory": "envs:read",
  "GET /v1/artifactory/repositories": "envs:read",
  "GET /v1/secrets": "envs:read",
  "GET /v1/network-profiles": "envs:read",
  "GET /v1/storage-volumes": "envs:read",
  "GET /v1/environments/events": "envs:read",
  "POST /v1/specs:preview": "envs:read",
  "POST /v1/specs:check": "envs:read",
  "GET /v1/templates": "envs:read",
  "GET /v1/templates/{id}": "envs:read",
  "GET /v1/catalog/templates": "envs:read",
  "GET /v1/catalog/templates/{id}/{id}": "envs:read",
  "GET /v1/images": "envs:read",
  "GET /v1/provider-kinds": "envs:read",
  "GET /v1/storage": "envs:read",
  "GET /v1/stores": "envs:read",
  "GET /v1/providers": "envs:read",
  "GET /v1/providers/{id}": "envs:read",
  "GET /v1/me/overrides": "envs:read",
  "GET /v1/me/credentials": "envs:read",

  "GET /v1/environments": "envs:read",
  "GET /v1/environments:resumable": "envs:read",
  // With restoreFrom too: the snapshot is reached by the caller's role on its environment (`snapshots`), not a scope.
  "POST /v1/environments": "envs:create",
  "GET /v1/environments/{id}": "envs:read",
  "GET /v1/environments/{id}/events": "envs:read",
  "GET /v1/environments/{id}/snapshots": "envs:read",
  "GET /v1/environments/{id}/shares": "envs:read",
  "POST /v1/environments/{id}:pause": "envs:pause",
  // Bringing back a deleted one also needs envs:create (the broker checks).
  "POST /v1/environments/{id}:resume": "envs:pause",
  "POST /v1/environments/{id}:connect": "envs:run",
  "POST /v1/environments/{id}:run": "envs:run",
  "GET /v1/environments/{id}:run": "envs:run",
  "POST /v1/environments/{id}:recreate": "envs:create",
  "DELETE /v1/environments/{id}": "envs:delete",
  "DELETE /v1/snapshots/{id}": "snapshots:write",
  // Named snapshots (phase 3): saving and restoring are snapshot writes; a fork makes an environment (envs:create).
  "POST /v1/environments/{id}/snapshots": "snapshots:write",
  "POST /v1/environments/{id}:restore": "snapshots:write",
  // An envs:create token can fork, given the `snapshots` role on the source. A light fork of a running source takes
  // a fresh light snapshot of it first (an unnamed one of the source's, under its retention), without
  // snapshots:write: that snapshot is the fork's way of copying, not a snapshot the caller keeps. The role and
  // scope are checked when the fork starts, not during it: one already under way finishes if they are revoked.
  "POST /v1/environments/{id}:fork": "envs:create",
  // Probing a provider again: only a token that may do everything its user may.
  "POST /v1/providers/{id}:check": "admin",

  // Ports: exposing and closing work in the environment (envs:run); a share link puts it in front of anyone
  // with the link, so only a token that may do everything its user may (admin) makes or revokes one.
  "GET /v1/environments/{id}/ports": "envs:read",
  "POST /v1/environments/{id}/ports": "envs:run",
  "DELETE /v1/environments/{id}/ports/{port}": "envs:run",
  "POST /v1/environments/{id}/ports/{port}/links": "admin",
  "DELETE /v1/environments/{id}/ports/{port}/links": "admin",

  // Networks (phase 4b): seeing them is a read; making them, changing who is in one, publishing a port to them and
  // moving an environment to another provider reach other environments or other infrastructure: admin.
  "GET /v1/networks": "envs:read",
  "GET /v1/networks/{id}": "envs:read",
  "POST /v1/networks": "admin",
  "DELETE /v1/networks/{id}": "admin",
  "POST /v1/networks/{id}/members": "admin",
  "DELETE /v1/networks/{id}/members/{id}": "admin",
  "GET /v1/environments/{id}/network-ports": "envs:read",
  "POST /v1/environments/{id}/network-ports": "admin",
  "DELETE /v1/environments/{id}/network-ports/{port}": "admin",
  "POST /v1/environments/{id}:move": "admin",

  "GET /v1/environments/{id}/zones": "envs:read",
  "DELETE /v1/environments/{id}/zones/{id}": "zones:request",
  "POST /v1/environments/{id}/zones/{id}:extend": "zones:request",
  "POST /v1/environments/{id}/zones/{id}:touch": "zones:request",
  "GET /v1/environments/{id}/zones/{id}/apps": "envs:read",
  "GET /v1/environments/{id}/zones/{id}/apps/{id}/logs": "envs:read",
  "POST /v1/environments/{id}/zones/{id}/apps": "zones:request",
  "DELETE /v1/environments/{id}/zones/{id}/apps/{id}": "zones:request",

  "GET /v1/orgs": "envs:read",
  "GET /v1/orgs/{id}": "envs:read",
  "GET /v1/me/retention": "envs:read",
  // What amounts are shown in: reading it is reading costs; choosing one is the account's (admin, by being absent).
  "GET /v1/currency": "envs:read",
  "GET /v1/orgs/{id}/retention": "envs:read",
  "GET /v1/gateways": "envs:read",
  // Agents: seeing them is reading; enrolling and revoking one is the account's (admin, by being absent).
  "GET /v1/agents": "envs:read",
  "GET /v1/agents/{id}": "envs:read",

  // Webhooks: their URLs, secrets and delivery logs are all a webhooks:manage token's (reading too: a URL is a secret's
  // neighbour, often carrying the receiver's own token in its query).
  "GET /v1/webhooks": "webhooks:manage",
  "POST /v1/webhooks": "webhooks:manage",
  "GET /v1/webhooks/{id}": "webhooks:manage",
  "PATCH /v1/webhooks/{id}": "webhooks:manage",
  "DELETE /v1/webhooks/{id}": "webhooks:manage",
  "POST /v1/webhooks/{id}:test": "webhooks:manage",
  "POST /v1/webhooks/{id}:rotate": "webhooks:manage",
  "GET /v1/webhooks/{id}/deliveries": "webhooks:manage",
  "POST /v1/webhooks/{id}/deliveries/{id}:redeliver": "webhooks:manage",
  // Cost: reading it is reading environments; setting a budget is not, so only a token that may do everything
  // its user may (admin, by being absent here) sets or removes one.
  "GET /v1/costs": "envs:read",
  "GET /v1/budgets": "envs:read",
  "GET /v1/environments/{id}/cost": "envs:read",
};

/** The scope `method` on `route` (a route template) needs; `any`: every authenticated caller. */
export function requiredScope(method: string, route: string): TokenScope | "any" {
  return ROUTES[`${method} ${route}`] ?? "admin";
}

/** Scopes that act on environments: each lets its token see them too, since nothing acts blind (`islet run --temporary` waits for ready). */
const SEES: readonly TokenScope[] = ["envs:create", "envs:run", "envs:pause", "envs:delete", "snapshots:write", "zones:request"];

/** Whether the principal's scopes cover `scope`. */
export function hasScope(user: Principal, scope: TokenScope | "any"): boolean {
  if (scope === "any" || !user.scopes || user.scopes.includes("admin") || user.scopes.includes(scope)) return true;
  return scope === "envs:read" && user.scopes.some((each) => SEES.includes(each));
}

export function requireScope(user: Principal, scope: TokenScope | "any", what: string): void {
  if (hasScope(user, scope)) return;
  throw new IsletError("forbidden", `this token's scopes (${user.scopes!.join(", ")}) do not include ${scope}, which ${what} needs; create a token with it: islet token create --scope ${scope}`);
}

/** Whether an environment is within a token's limits: its template, provider and name prefix. */
export function withinLimits(limits: TokenLimits | undefined, env: { template?: string | undefined; provider: string; name: string }): boolean {
  if (!limits) return true;
  if (limits.template && env.template !== limits.template) return false;
  if (limits.provider && env.provider !== limits.provider) return false;
  if (limits.name && !env.name.startsWith(limits.name.slice(0, -1))) return false;
  return true;
}

/** A new token's scopes and limits may only narrow its maker's. */
export function narrower(maker: Principal, scopes: TokenScope[], limits: TokenLimits | undefined): void {
  if (maker.scopes && !maker.scopes.includes("admin")) {
    const extra = scopes.filter((scope) => !maker.scopes!.includes(scope));
    if (extra.length) throw new IsletError("forbidden", `a token cannot make a token with scopes it does not have (${extra.join(", ")})`, { path: "scopes" });
  }
  const from = maker.limits;
  if (!from) return;
  const keeps = (key: "template" | "provider") => !from[key] || limits?.[key] === from[key];
  const prefix = !from.name || (limits?.name !== undefined && limits.name.slice(0, -1).startsWith(from.name.slice(0, -1)));
  if (!keeps("template") || !keeps("provider") || !prefix) {
    throw new IsletError("forbidden", "a token cannot make a token with wider limits than its own (template, provider, name)", { path: "limits" });
  }
}
