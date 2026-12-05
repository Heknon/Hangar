/**
 * Who may call each route, for the router (http.ts), the OpenAPI document (openapi/spec.ts) and the authorization
 * matrix (authz.test.ts). The router answers every route that is not `signed-in` before it asks who is calling, and
 * refuses to go on if one of them reaches that point; authz.test.ts calls each route with no credentials and with
 * the wrong ones, so a route answered without credentials that this table does not call public fails there, named.
 */

/**
 * Who may call a route. `agent`: an agent's own credential (or, to enroll, its one-time token). `payment-provider`: no credential, but the payment provider's signature on the body, which
 * the billing module checks (cloud mode with payments on; without them the route is not found).
 */
export type RouteAuth = "public" | "signed-in" | "gateway" | "cron" | "environment" | "payment-provider" | "agent";

/** Routes anyone may call that the rules below do not already cover: sign-in flows, health, this API's description. */
const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  "GET /healthz",
  "GET /readyz",
  "GET /v1/openapi.json",
  // The exchange rates in force, for the public site's cost calculator (no one is signed in there).
  "GET /v1/exchange-rates",
  "GET /v1/auth/providers",
  "POST /v1/auth/login",
  "POST /v1/auth/session",
  "POST /v1/auth/invites:accept",
  "GET /v1/auth/oidc/{id}/start",
  "GET /v1/auth/oidc/callback",
  "GET /api/auth/callback/{id}",
  "GET /v1/oauth/callback",
  // Paddle's default payment link: a page of its own that the payer's browser opens (cloud mode with payments).
  "GET /v1/billing/paddle/pay",
]);

/** Routes a payment provider calls with its webhooks, signed. */
const PAYMENT_PROVIDER_ROUTES: ReadonlySet<string> = new Set(["POST /v1/billing/paddle"]);

/** Who may call `METHOD template`. */
export function routeAuth(route: string): RouteAuth {
  const [method, path = ""] = route.split(" ") as [string, string?];
  if (PUBLIC_ROUTES.has(route)) return "public";
  if (PAYMENT_PROVIDER_ROUTES.has(route)) return "payment-provider";
  // Discovery documents (RFC 8615) are read before anyone has credentials: GET under /.well-known/ is public.
  if (method === "GET" && path.startsWith("/.well-known/")) return "public";
  if (path.startsWith("/internal/tick/")) return "cron";
  if (path.startsWith("/v1/internal/") || path === "/v1/gateway/self") return "gateway";
  if (path.startsWith("/v1/environment/")) return "environment";
  // An agent's own calls: its enrollment token (enroll), then its `isla_` credential (docs/agent.md).
  if (path.startsWith("/v1/agent/")) return "agent";
  return "signed-in";
}
