import * as P from "@islet/protocol";
import { z } from "zod";

/**
 * What the OpenAPI document says about each route beyond its method, path and scope (which come from API_ROUTES and
 * scopes.ts): its operation id, a summary, and the protocol schemas it reads and answers. Automatic, for any route in
 * API_ROUTES, with or without an entry here: its path with parameters named after the word before each (unique within
 * the path; spec.ts namedPath), who may call it (broker/route-auth.ts) and the scope it needs (scopes.ts). A route
 * missing here is still in the document, tagged Other and marked `x-islet-undocumented`, with an operation id
 * derived from its path, its method and path as the summary, an optional body and an answer of any JSON object;
 * openapi.test.ts lists such routes without failing. Its operation id, summary, tag and schemas are what an entry
 * here adds. Keys must be routes the router answers (openapi.test.ts).
 */
export interface RouteDoc {
  /** Stable: the SDKs' method names come from it. */
  operationId: string;
  summary: string;
  tag: string;
  /** The JSON body it reads. */
  body?: z.ZodType;
  /** What a successful call answers with, and how. */
  response?: z.ZodType;
  /** The success status; 200 unless it says otherwise. */
  status?: number;
  /** Another success status answering the same schema, and when (marked `x-islet-also`; SDKs keep `status`). */
  also?: { status: number; description: string };
  /** A response that is not JSON. */
  content?: "ndjson" | "event-stream" | "gzip" | "redirect" | "websocket" | "html";
  /** Query parameters, as an object schema whose properties are the parameters. */
  query?: z.ZodObject;
  description?: string;
}

/** `{ items: [...] }`: collection responses are wrapped so they can grow fields. */
const lists = new Map<z.ZodType, z.ZodType>();
const listOf = (item: z.ZodType): z.ZodType => {
  if (!lists.has(item)) lists.set(item, z.object({ items: z.array(item) }));
  return lists.get(item)!;
};

/** Responses the routes build in place rather than from a protocol schema. */
const Ok = z.object({ ok: z.literal(true) });
const Empty = z.object({});
const NamedCredential = z.object({ name: z.string() });
const Revoked = z.object({ revoked: z.number().int() });
const ProbeAnswer = z.object({ probe: P.ProbeResult.nullable() });
const TelemetryKey = z.object({ key: z.string() });
const TickResult = z.object({}).catchall(z.unknown());
const Readiness = z.object({ ready: z.boolean(), checks: z.record(z.string(), z.unknown()) }).catchall(z.unknown());
const Catalog = z.object({ items: z.array(P.TemplateView), nextOffset: z.number().int().optional() });
const RemovedApps = z.object({ removed: z.array(z.string()).describe("The names of the apps removed.") });
const AppLogs = z.object({ sources: z.array(z.object({ source: z.string(), lines: z.array(z.string()) })).describe("Each source's last lines (pods, containers).") });
const GatewaySelf = z.object({ id: z.string(), issuer: z.string(), jwksUrl: z.string(), hostSuffix: z.string().optional() });
const SecretSource = z.object({ name: z.string(), from: z.string().describe("Where the broker reads it (env, file, vault, ...).") });
const StorageVolume = z.object({ name: z.string(), scope: z.string(), access: z.string(), size: z.string().optional() });
const NetworkProfile = z.object({ name: z.string(), default: z.boolean() });
const ZoneDecision = z.object({ note: z.string().max(500).optional().describe("Why, shown to the requester.") });
const CatalogQuery = z.object({
  q: z.string().max(100).optional(),
  tag: z.string().max(30).optional(),
  sort: z.enum(["uses", "newest"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});
const DeleteQuery = z.object({
  keepDisk: z.boolean().optional().describe("Keep the environment's disk (where the provider keeps disks)."),
  keepSnapshots: z.boolean().optional().describe("Keep its snapshots, so it can be resumed or restored later."),
});
const UploadQuery = z.object({ reason: z.string().optional() });
const RevocationsQuery = z.object({ after: z.string().optional() });
const RepositoriesQuery = z.object({ type: z.string().optional() });
const LogsQuery = z.object({ tail: z.number().int().optional() });
const ZoneWaitQuery = z.object({
  wait: z.number().int().max(30).optional().describe("Seconds to wait while the zone is in `state`."),
  state: z.string().optional(),
});
const OidcStartQuery = z.object({ return: z.string().optional(), remember: z.boolean().optional() });
const Credential = z.object({}).catchall(z.unknown()).describe("The credential's fields (CredentialBody).");
const Activity = P.ActivityReport;
const Jwks = z.object({ keys: z.array(z.record(z.string(), z.unknown())) });
const PaymentAck = z.object({ ok: z.literal(true), duplicate: z.boolean().optional().describe("The event was applied already.") });
const BoundSubscription = z.object({ org: z.string(), subscription: z.string(), status: z.string() });
const CurrencyQuery = z.object({
  org: z.string().optional().describe("An org's choice, for its amounts (its members)."),
});
const CostQuery = z.object({
  owner: z.string().optional().describe("Someone else's (operator admins)."),
  org: z.string().optional().describe("An org's (its admins)."),
  month: z.string().optional().describe("YYYY-MM (UTC); this month by default."),
});
const StorageQuery = z.object({ sort: P.StorageSort.optional(), limit: z.number().int().optional(), cursor: z.string().optional() });
const OrgQuery = z.object({ org: z.string().optional().describe("The org whose store it is.") });
const NetworkQuery = z.object({ network: z.string().optional().describe("Only from this network.") });
const ConflictsQuery = z.object({ all: z.boolean().optional().describe("Also the ones looked into already.") });

/** Schemas the document names although they are not protocol exports. */
export const LOCAL_SCHEMAS: Record<string, z.ZodType> = {
  Ok,
  Empty,
  NamedCredential,
  Revoked,
  ProbeAnswer,
  TelemetryKey,
  TickResult,
  Readiness,
  TemplateCatalog: Catalog,
  Credential,
  RemovedApps,
  AppLogs,
  GatewaySelf,
  SecretSource,
  StorageVolume,
  NetworkProfile,
  ZoneDecision,
  Jwks,
  PaymentAck,
  BoundSubscription,
};

const env = "Environments";
const snap = "Snapshots";
const zone = "Zones";
const hook = "Webhooks";
const acct = "Account";
const auth = "Auth";
const org = "Orgs";
const tmpl = "Templates";
const prov = "Providers";
const ports = "Ports";
const gw = "Gateways";
const conn = "Connections";
const sys = "System";
const inside = "Inside an environment";
const internal = "Internal";
const cost = "Cost";
const net = "Networks";
const billing = "Billing";
const storage = "Storage";
const agents = "Agents";

export const ROUTE_DOCS: Record<string, RouteDoc> = {
  "GET /.well-known/islet": { operationId: "discover", summary: "What this broker is and how to sign in", tag: sys, response: P.WellKnown },
  "GET /.well-known/jwks.json": { operationId: "jwks", summary: "The keys gateways verify the broker's tokens with", tag: sys, response: Jwks },
  "GET /.well-known/openid-configuration": { operationId: "identityDiscovery", summary: "The workload identity issuer's discovery document", tag: sys, response: P.OpenIdConfiguration },
  "GET /.well-known/identity-jwks.json": { operationId: "identityJwks", summary: "The keys clouds verify environments' identity tokens with", tag: sys, response: Jwks },
  "GET /healthz": { operationId: "health", summary: "Whether the process is up", tag: sys, response: Ok },
  "GET /readyz": { operationId: "ready", summary: "Whether the broker can serve (503 when not)", tag: sys, response: Readiness },
  "GET /v1/openapi.json": { operationId: "openapi", summary: "This document", tag: sys, response: z.object({}).catchall(z.unknown()) },
  "GET /v1/exchange-rates": { operationId: "exchangeRates", summary: "The exchange rates amounts are converted with, for anyone (none when no rates are at hand)", tag: cost, response: z.object({ rates: P.ExchangeRatesView.optional() }) },
  "GET /internal/tick/{id}": { operationId: "tickGet", summary: "Run one background job now (Vercel Cron calls with GET)", tag: internal, response: TickResult },
  "POST /internal/tick/{id}": { operationId: "tick", summary: "Run one background job now", tag: internal, response: TickResult },
  "POST /v1/internal/activity": { operationId: "reportActivity", summary: "A gateway reports which environments had traffic", tag: internal, body: Activity, response: Ok },
  "GET /v1/internal/revocations": { operationId: "revocations", summary: "Whose access was taken away since `after`", tag: internal, query: RevocationsQuery },
  "GET /v1/gateway/self": { operationId: "gatewaySelf", summary: "A registered gateway: who it is and whose keys to trust", tag: internal, response: GatewaySelf },
  "GET /v1/internal/telemetry-key": { operationId: "telemetryKey", summary: "The deployment's telemetry key, for its own gateway", tag: internal, response: TelemetryKey },
  "POST /v1/internal/preview-links": { operationId: "redeemPreviewLink", summary: "A gateway redeems a preview link", tag: internal, body: P.RedeemPreviewLinkRequest, response: P.RedeemPreviewLinkResponse },

  "GET /v1/environment/credentials": { operationId: "environmentCredentials", summary: "The owner's forge and Artifactory credentials", tag: inside, response: P.EnvironmentCredentials },
  "GET /v1/environment/snapshot": { operationId: "environmentSnapshot", summary: "The snapshot to restore at start (204 when none, 410 when gone)", tag: inside, content: "gzip" },
  "PUT /v1/environment/snapshot": { operationId: "uploadEnvironmentSnapshot", summary: "Upload the environment's snapshot (a gzip archive)", tag: inside, status: 201, query: UploadQuery, response: P.Snapshot },
  "GET /v1/environment/forge-tokens": { operationId: "environmentForgeTokens", summary: "The owner's forge tokens", tag: inside, response: P.EnvironmentForgeTokens },
  "GET /v1/environment/zones:kinds": { operationId: "environmentZoneKinds", summary: "Zone kinds this environment may ask for", tag: inside, response: listOf(P.ZoneKindInfo) },
  "GET /v1/environment/zones": { operationId: "environmentZones", summary: "This environment's zones", tag: inside, response: listOf(P.Zone) },
  "POST /v1/environment/zones": { operationId: "environmentRequestZone", summary: "Ask for a zone", tag: inside, body: P.ZoneRequest, response: P.Zone, status: 201 },
  "GET /v1/environment/zones/{id}": { operationId: "environmentZone", summary: "One zone, optionally waiting while it is in a state", tag: inside, response: P.Zone, query: ZoneWaitQuery },
  "DELETE /v1/environment/zones/{id}": { operationId: "environmentReleaseZone", summary: "Release a zone", tag: inside, response: P.Zone },
  "GET /v1/environment/zones/{id}/credentials": { operationId: "environmentZoneCredentials", summary: "A ready zone's credentials", tag: inside, response: P.ZoneCredentials },
  "POST /v1/environment/zones/{id}:resize": { operationId: "environmentResizeZone", summary: "Resize a zone", tag: inside, response: P.Zone },
  "POST /v1/environment/zones/{id}:extend": { operationId: "environmentExtendZone", summary: "Answer a zone's checkpoint", tag: inside, response: P.Zone },
  "POST /v1/environment/zones/{id}:touch": { operationId: "environmentTouchZone", summary: "Keep a zone past the environment going idle", tag: inside, response: P.Zone },
  "GET /v1/environment/zones/{id}/apps": { operationId: "environmentZoneApps", summary: "A zone's apps", tag: inside, response: listOf(P.ZoneApp) },
  "POST /v1/environment/zones/{id}/apps": { operationId: "environmentDeployZoneApp", summary: "Deploy an app into a zone", tag: inside, body: P.ZoneDeploy, response: P.ZoneApp },
  "DELETE /v1/environment/zones/{id}/apps/{id}": { operationId: "environmentRemoveZoneApp", summary: "Remove an app from a zone", tag: inside, response: RemovedApps },
  "GET /v1/environment/zones/{id}/apps/{id}/logs": { operationId: "environmentZoneAppLogs", summary: "An app's logs", tag: inside, query: LogsQuery, response: AppLogs },
  "GET /v1/environment/network": { operationId: "environmentNetwork", summary: "This environment's networks, peers and routes", tag: inside, response: P.EnvironmentNetwork },
  "PUT /v1/environment/network": { operationId: "environmentJoinNetwork", summary: "Report this environment's network key and addresses", tag: inside, body: P.EnvironmentNetworkJoin, response: Ok },
  "POST /v1/environment/network/paths": { operationId: "environmentReportPaths", summary: "Report how this environment reaches its peers", tag: inside, body: P.EnvironmentPathReport, response: Ok },
  "POST /v1/environment/identity-token": { operationId: "environmentIdentityToken", summary: "A workload identity token for a cloud", tag: inside, body: P.IdentityTokenRequest, response: P.IdentityTokenResponse },

  "GET /v1/costs": { operationId: "costReport", summary: "A month's cost: your own, an org's or someone else's", tag: cost, query: CostQuery, response: P.CostReport },
  "GET /v1/budgets": { operationId: "listBudgets", summary: "The budgets you may read, with this month's spend", tag: cost, response: listOf(P.BudgetStatus) },
  "PUT /v1/budgets/{id}/{id}": { operationId: "putBudget", summary: "Set a user's, org's or template's monthly budget", tag: cost, body: P.BudgetRequest, response: P.BudgetStatus },
  "DELETE /v1/budgets/{id}/{id}": { operationId: "deleteBudget", summary: "Remove a budget", tag: cost, response: Empty },
  "GET /v1/environments/{id}/cost": { operationId: "environmentCost", summary: "An environment's estimated cost and its ledger", tag: cost, response: P.EnvironmentCostDetail },
  "GET /v1/currency": { operationId: "currency", summary: "The currency amounts are shown in, and the rates to convert US dollars to it", tag: cost, query: CurrencyQuery, response: P.CurrencyView },
  "PUT /v1/me/currency": { operationId: "setMyCurrency", summary: "Choose the currency you see amounts in (null: the org's, else US dollars)", tag: cost, body: P.DisplayCurrencyRequest, response: P.CurrencyView },
  "PUT /v1/orgs/{id}/currency": { operationId: "setOrgCurrency", summary: "Choose the currency an org's amounts are shown in (its admins)", tag: org, body: P.DisplayCurrencyRequest, response: P.CurrencyView },

  "GET /v1/networks": { operationId: "listNetworks", summary: "Your networks and your orgs'", tag: net, response: P.NetworkList },
  "POST /v1/networks": { operationId: "createNetwork", summary: "Create a network", tag: net, body: P.CreateNetworkRequest, response: P.Network, status: 201 },
  "GET /v1/networks/{id}": { operationId: "getNetwork", summary: "One network and its members", tag: net, response: P.Network },
  "DELETE /v1/networks/{id}": { operationId: "deleteNetwork", summary: "Delete a network", tag: net, response: Empty },
  "POST /v1/networks/{id}/members": { operationId: "addNetworkMember", summary: "Add an environment to a network", tag: net, body: P.AddNetworkMemberRequest, response: P.Network },
  "DELETE /v1/networks/{id}/members/{id}": { operationId: "removeNetworkMember", summary: "Take an environment out of a network", tag: net, response: Empty },
  "GET /v1/environments/{id}/network-ports": { operationId: "listNetworkPorts", summary: "The ports an environment publishes to its networks", tag: net, response: P.NetworkPortList },
  "POST /v1/environments/{id}/network-ports": { operationId: "publishNetworkPort", summary: "Publish a port to a network", tag: net, body: P.PublishNetworkPortRequest, response: P.NetworkPortList },
  "DELETE /v1/environments/{id}/network-ports/{port}": { operationId: "unpublishNetworkPort", summary: "Stop publishing a port", tag: net, query: NetworkQuery, response: P.NetworkPortList },
  "POST /v1/environments/{id}:move": { operationId: "moveEnvironment", summary: "Move an environment to another provider (its workspace)", tag: env, body: P.MoveRequest, response: P.MoveResult },

  "GET /v1/orgs/{id}/billing": { operationId: "orgBilling", summary: "An org's plan, seats and status (cloud mode)", tag: billing, response: P.BillingView },
  "POST /v1/orgs/{id}/billing:checkout": { operationId: "orgBillingCheckout", summary: "The payment provider's checkout for an org's plan", tag: billing, body: P.CheckoutRequest, response: P.BillingRedirect },
  "POST /v1/orgs/{id}/billing:portal": { operationId: "orgBillingPortal", summary: "The payment provider's portal for an org's subscription", tag: billing, response: P.BillingRedirect },
  "GET /v1/orgs/{id}/billing/invoices": { operationId: "orgInvoices", summary: "An org's invoices", tag: billing, response: listOf(P.BillingInvoice) },
  "GET /v1/orgs/{id}/billing/invoices/{id}": { operationId: "orgInvoice", summary: "Where one invoice's PDF is", tag: billing, response: P.BillingRedirect },
  "POST /v1/billing/paddle": { operationId: "paddleWebhook", summary: "Paddle's webhooks, checked by their signature", tag: billing, response: PaymentAck },
  "GET /v1/billing/paddle/pay": { operationId: "paddlePayPage", summary: "Paddle's default payment link: the page that opens a checkout", tag: billing, content: "html" },
  "GET /v1/billing/conflicts": { operationId: "billingConflicts", summary: "Subscriptions Islet's records refused (operator admins)", tag: billing, query: ConflictsQuery, response: listOf(P.BillingConflict) },
  "POST /v1/billing/conflicts/{id}:resolve": { operationId: "resolveBillingConflict", summary: "Mark a conflict looked into", tag: billing, response: P.BillingConflict },
  "POST /v1/billing/subscriptions/{id}:bind": { operationId: "bindSubscription", summary: "Bind a subscription to an org", tag: billing, body: P.BindSubscriptionRequest, response: BoundSubscription },

  "GET /v1/provider-kinds": { operationId: "listProviderKinds", summary: "The kinds of provider you can add, with their forms", tag: prov, response: P.ProviderKindList },
  "GET /v1/stores": { operationId: "listStores", summary: "Your snapshot stores and your orgs'", tag: storage, response: listOf(P.StoreView) },
  "POST /v1/stores": { operationId: "createStore", summary: "Add a snapshot store (a bucket of your own)", tag: storage, body: P.StoreInput, response: P.StoreView, status: 201 },
  "POST /v1/stores:test": { operationId: "testStore", summary: "Check a store can be reached and written, without saving it", tag: storage, body: P.StoreInput, response: P.StoreTestResult },
  "DELETE /v1/stores/{id}": { operationId: "deleteStore", summary: "Remove a snapshot store", tag: storage, query: OrgQuery, response: Empty },
  "PATCH /v1/stores/{id}": { operationId: "updateStore", summary: "Change a snapshot store", tag: storage, query: OrgQuery, body: P.StoreUpdate, response: P.StoreView },
  "GET /v1/storage": { operationId: "storageUsage", summary: "What your snapshots take, against your quota", tag: storage, query: StorageQuery, response: P.StorageUsage },

  "GET /v1/oauth/callback": { operationId: "forgeOAuthCallback", summary: "Where a forge sends the browser back after Connect", tag: conn, content: "redirect" },
  "POST /v1/auth/login": { operationId: "login", summary: "Sign in with a password; answers an API session token", tag: auth, body: P.LoginRequest, response: P.LoginResponse },
  "GET /v1/auth/providers": { operationId: "authProviders", summary: "The ways to sign in", tag: auth, response: listOf(P.AuthProviderInfo) },
  "POST /v1/auth/session": { operationId: "createConsoleSession", summary: "Sign in to the console; sets the session cookie", tag: auth, body: P.SessionRequest, response: P.ConsoleSession },
  "POST /v1/auth/invites:accept": { operationId: "acceptInvite", summary: "Accept an invite and set a password; sets the session cookie", tag: auth, body: P.AcceptInviteRequest, response: P.ConsoleSession },
  "GET /v1/auth/oidc/{id}/start": { operationId: "oidcStart", summary: "Start signing in with an identity provider", tag: auth, content: "redirect", query: OidcStartQuery },
  "GET /v1/auth/oidc/callback": { operationId: "oidcCallback", summary: "Where the identity provider sends the browser back", tag: auth, content: "redirect" },
  "GET /api/auth/callback/{id}": { operationId: "authjsCallback", summary: "Where the identity provider sends the browser back with auth.authjs (the project-kit contract); a redirect proxy forwards previews' sign-ins", tag: auth, content: "redirect" },
  "POST /v1/auth/logout": { operationId: "logout", summary: "End this session", tag: auth, response: Empty },
  "GET /v1/auth/session": { operationId: "consoleSession", summary: "The console session and its CSRF token", tag: auth, response: P.ConsoleSession },
  "DELETE /v1/auth/session": { operationId: "deleteConsoleSession", summary: "Sign out of the console", tag: auth, response: Empty },
  "POST /v1/auth/invites": { operationId: "createInvite", summary: "Invite someone, or reset a local account's password (admins)", tag: auth, body: P.CreateInviteRequest, response: P.Invite, status: 201 },

  "PUT /v1/me/password": { operationId: "changePassword", summary: "Change your password", tag: acct, body: P.ChangePasswordRequest, response: Empty },
  "GET /v1/me": { operationId: "me", summary: "Who you are", tag: acct, response: P.Me },
  "GET /v1/me/retention": { operationId: "myRetention", summary: "Your snapshot retention", tag: acct, response: P.RetentionView },
  "PUT /v1/me/retention": { operationId: "setMyRetention", summary: "Set your snapshot retention", tag: acct, body: P.RetentionSettings, response: P.RetentionView },
  "GET /v1/me/tokens": { operationId: "listTokens", summary: "Your API tokens", tag: acct, response: listOf(P.ApiToken) },
  "POST /v1/me/tokens": { operationId: "createToken", summary: "Create an API token; its secret is shown once", tag: acct, body: P.CreateApiTokenRequest, response: P.CreateApiTokenResponse, status: 201 },
  "DELETE /v1/me/tokens/{id}": { operationId: "deleteToken", summary: "Revoke an API token", tag: acct, response: Empty },
  "GET /v1/me/overrides": { operationId: "myOverrides", summary: "Your spec overrides", tag: acct, response: P.Spec },
  "PUT /v1/me/overrides": { operationId: "setMyOverrides", summary: "Set your spec overrides", tag: acct, body: P.Spec, response: P.Spec },
  "DELETE /v1/me/overrides": { operationId: "deleteMyOverrides", summary: "Remove your spec overrides", tag: acct, response: Empty },
  "GET /v1/me/credentials": { operationId: "listCredentials", summary: "The names of your stored credentials", tag: acct, response: listOf(NamedCredential) },
  "PUT /v1/me/credentials/{id}": { operationId: "putCredential", summary: "Store a credential", tag: acct, body: Credential, response: NamedCredential },
  "DELETE /v1/me/credentials/{id}": { operationId: "deleteCredential", summary: "Remove a stored credential", tag: acct, response: NamedCredential },

  "GET /v1/gateways": { operationId: "listGateways", summary: "Gateways you registered", tag: gw, response: listOf(P.GatewayView) },
  "POST /v1/gateways": { operationId: "createGateway", summary: "Register a gateway; its token is shown once", tag: gw, body: P.GatewayRequest, response: P.GatewayCreated, status: 201 },
  "DELETE /v1/gateways/{id}": { operationId: "deleteGateway", summary: "Remove a gateway", tag: gw, response: Empty },
  "POST /v1/gateways/{id}:check": { operationId: "checkGateway", summary: "Check a gateway can be reached", tag: gw, response: P.GatewayView },

  "GET /v1/agents": { operationId: "listAgents", summary: "Your agents: last seen, version, providers and gateway", tag: agents, response: listOf(P.AgentView) },
  "POST /v1/agents/enrollments": { operationId: "createAgentEnrollment", summary: "A one-time token to start an agent with; shown once", tag: agents, body: P.AgentEnrollmentRequest, response: P.AgentEnrollment, status: 201 },
  "GET /v1/agents/{id}": { operationId: "getAgent", summary: "One of your agents", tag: agents, response: P.AgentView },
  "DELETE /v1/agents/{id}": { operationId: "revokeAgent", summary: "Revoke an agent: its credential stops working and its waiting calls expire", tag: agents, response: Empty },
  "POST /v1/agent/enroll": { operationId: "agentEnroll", summary: "An agent trades its enrollment token for its credential", tag: agents, body: P.AgentEnrollRequest, response: P.AgentEnrolled, status: 201 },
  "POST /v1/agent/register": { operationId: "agentRegister", summary: "An agent registers its providers and gateway", tag: agents, body: P.AgentRegisterRequest, response: P.AgentRegistered },
  "POST /v1/agent/poll": { operationId: "agentPoll", summary: "An agent waits for calls (a bounded long poll)", tag: agents, body: P.AgentPollRequest, response: P.AgentPollResponse },
  "POST /v1/agent/calls/{id}/result": { operationId: "agentResult", summary: "An agent answers one call; repeats are accepted and change nothing", tag: agents, body: P.AgentCallResult, response: z.object({ accepted: z.boolean() }) },
  "POST /v1/agent/credential:rotate": { operationId: "agentRotate", summary: "An agent replaces its credential", tag: agents, response: P.AgentCredentialRotated },
  "POST /v1/agent/snapshots:begin": { operationId: "agentSnapshotBegin", summary: "An agent asks where an environment's snapshot goes in its store", tag: agents, body: P.AgentSnapshotBegin, response: P.AgentSnapshotBegun },
  "POST /v1/agent/snapshots": { operationId: "agentSnapshotRecord", summary: "An agent records a snapshot it stored: id, size and digest", tag: agents, body: P.AgentSnapshotRecord, response: P.Snapshot, status: 201 },
  "POST /v1/agent/snapshots:restore": { operationId: "agentSnapshotRestore", summary: "An agent asks what an environment restores (410 when gone)", tag: agents, body: P.AgentSnapshotRestore, response: P.AgentSnapshotRestoring },
  "POST /v1/agent/snapshots:restored": { operationId: "agentSnapshotRestored", summary: "An agent says an environment has its whole archive", tag: agents, body: P.AgentSnapshotRestored, response: Empty },

  "GET /v1/orgs": { operationId: "listOrgs", summary: "Orgs you belong to", tag: org, response: listOf(P.Org) },
  "POST /v1/orgs": { operationId: "createOrg", summary: "Create an org", tag: org, body: P.CreateOrgRequest, response: P.Org, status: 201 },
  "GET /v1/orgs/{id}": { operationId: "getOrg", summary: "One org and its members", tag: org, response: P.Org },
  "PATCH /v1/orgs/{id}": { operationId: "renameOrg", summary: "Rename an org", tag: org, body: P.CreateOrgRequest, response: P.Org },
  "DELETE /v1/orgs/{id}": { operationId: "deleteOrg", summary: "Delete an org", tag: org, response: Empty },
  "GET /v1/orgs/{id}/retention": { operationId: "orgRetention", summary: "An org's snapshot retention", tag: org, response: P.RetentionView },
  "PUT /v1/orgs/{id}/retention": { operationId: "setOrgRetention", summary: "Set an org's snapshot retention (its admins)", tag: org, body: P.RetentionSettings, response: P.RetentionView },
  "POST /v1/orgs/{id}/members": { operationId: "putOrgMember", summary: "Add a member or change their role", tag: org, body: P.OrgMemberRequest, response: P.Org },
  "DELETE /v1/orgs/{id}/members/{id}": { operationId: "removeOrgMember", summary: "Remove a member", tag: org, response: Empty },

  "GET /v1/forges": { operationId: "listForges", summary: "Forges and whether you are connected", tag: conn, response: listOf(P.ForgeView) },
  "POST /v1/forges/{id}/oauth:start": { operationId: "startForgeOAuth", summary: "Start connecting a forge with OAuth", tag: conn, response: P.OAuthStartResponse },
  "PUT /v1/forges/{id}/token": { operationId: "putForgeToken", summary: "Connect a forge with a token", tag: conn, body: P.ForgeTokenRequest, response: P.ForgeView },
  "DELETE /v1/forges/{id}": { operationId: "disconnectForge", summary: "Disconnect a forge", tag: conn, response: Empty },
  "GET /v1/artifactory": { operationId: "artifactory", summary: "Your Artifactory connection", tag: conn, response: P.ArtifactoryView },
  "DELETE /v1/artifactory": { operationId: "disconnectArtifactory", summary: "Disconnect Artifactory", tag: conn, response: Empty },
  "PUT /v1/artifactory/token": { operationId: "putArtifactoryToken", summary: "Connect Artifactory with a token", tag: conn, body: P.ArtifactoryTokenRequest, response: P.ArtifactoryView },
  "GET /v1/artifactory/repositories": { operationId: "artifactoryRepositories", summary: "Artifactory repositories you can reach", tag: conn, response: listOf(P.ArtifactoryRepository), query: RepositoriesQuery },

  "GET /v1/secrets": { operationId: "listSecrets", summary: "Secrets environments can be given", tag: sys, response: listOf(SecretSource) },
  "GET /v1/network-profiles": { operationId: "listNetworkProfiles", summary: "Network profiles", tag: sys, response: listOf(NetworkProfile) },
  "GET /v1/storage-volumes": { operationId: "listStorageVolumes", summary: "Storage volumes you can mount", tag: sys, response: listOf(StorageVolume) },
  "GET /v1/environments/events": { operationId: "watchEnvironments", summary: "Every visible environment's changes, as server-sent events", tag: env, content: "event-stream", response: P.EnvironmentEvent },
  "GET /v1/zone-requests/events": { operationId: "watchZoneRequests", summary: "Zone requests waiting for you, as server-sent events", tag: zone, content: "event-stream" },
  "POST /v1/hello": { operationId: "hello", summary: "Who you are, the protocol and your quotas", tag: sys, body: P.HelloRequest, response: P.HelloResponse },
  "POST /v1/specs:preview": { operationId: "previewSpec", summary: "The spec an environment would get", tag: env, body: P.SpecPreviewRequest, response: P.SpecPreviewResponse },
  "POST /v1/specs:check": { operationId: "checkSpec", summary: "Which providers could run a spec", tag: env, body: P.SpecCheckRequest, response: P.SpecCheckResponse },

  "GET /v1/templates": { operationId: "listTemplates", summary: "Templates you can use", tag: tmpl, response: listOf(P.TemplateView) },
  "POST /v1/templates": { operationId: "createTemplate", summary: "Create a template", tag: tmpl, body: P.TemplateInput, response: P.TemplateView, status: 201 },
  "GET /v1/templates/{id}": { operationId: "getTemplate", summary: "One template", tag: tmpl, response: P.TemplateView },
  "PUT /v1/templates/{id}": { operationId: "updateTemplate", summary: "Change a template", tag: tmpl, body: P.TemplateInput, response: P.TemplateView },
  "DELETE /v1/templates/{id}": { operationId: "deleteTemplate", summary: "Delete a template", tag: tmpl, response: Empty },
  "GET /v1/catalog/templates": { operationId: "templateCatalog", summary: "Published templates", tag: tmpl, response: Catalog, query: CatalogQuery },
  "GET /v1/catalog/templates/{id}/{id}": { operationId: "getPublishedTemplate", summary: "One published template", tag: tmpl, response: P.TemplateView },
  "POST /v1/catalog/templates/{id}/{id}:copy": { operationId: "copyPublishedTemplate", summary: "Copy a published template into yours", tag: tmpl, response: P.TemplateView, status: 201 },
  "GET /v1/images": { operationId: "listImages", summary: "Images you can use", tag: tmpl, response: listOf(P.ImageView) },
  "POST /v1/images": { operationId: "createImage", summary: "Add an image", tag: tmpl, body: P.ImageInput, response: P.ImageView, status: 201 },
  "DELETE /v1/images/{id}": { operationId: "deleteImage", summary: "Remove an image", tag: tmpl, response: Empty },

  "GET /v1/providers": { operationId: "listProviders", summary: "Providers you can use", tag: prov, response: listOf(P.ProviderView) },
  "POST /v1/providers": { operationId: "createProvider", summary: "Add a provider", tag: prov, body: P.ProviderInput, response: P.ProviderView, status: 201 },
  "POST /v1/providers:test": { operationId: "testProviderInput", summary: "Test a provider before adding it", tag: prov, body: P.ProviderInput, response: P.ProviderTestResult },
  "GET /v1/providers/{id}": { operationId: "getProvider", summary: "One provider", tag: prov, response: P.ProviderView },
  "PUT /v1/providers/{id}": { operationId: "updateProvider", summary: "Change a provider", tag: prov, body: P.ProviderUpdate, response: P.ProviderView },
  "DELETE /v1/providers/{id}": { operationId: "deleteProvider", summary: "Remove a provider", tag: prov, response: Empty },
  "POST /v1/providers/{id}:test": { operationId: "testProvider", summary: "Test a provider", tag: prov, body: P.ProviderUpdate, response: P.ProviderTestResult },
  "POST /v1/providers/{id}:check": { operationId: "probeProvider", summary: "Probe what a provider can snapshot and fork", tag: prov, response: ProbeAnswer },

  "GET /v1/zone-requests": { operationId: "listZoneRequests", summary: "Zone requests waiting for your approval", tag: zone, response: listOf(P.ZoneApproval) },
  "POST /v1/zone-requests/{id}:approve": { operationId: "approveZoneRequest", summary: "Approve a zone request", tag: zone, body: ZoneDecision, response: P.ZoneApproval },
  "POST /v1/zone-requests/{id}:deny": { operationId: "denyZoneRequest", summary: "Deny a zone request", tag: zone, body: ZoneDecision, response: P.ZoneApproval },

  "GET /v1/environments": { operationId: "listEnvironments", summary: "Environments you can see, a page at a time", tag: env, response: P.EnvironmentPage, query: P.ListEnvironmentsQuery },
  "POST /v1/environments": { operationId: "createEnvironment", summary: "Create an environment; it starts in the background", tag: env, body: P.CreateEnvironmentRequest, response: P.Environment, status: 202 },
  "GET /v1/environments:resumable": { operationId: "listResumable", summary: "Deleted environments that can be brought back", tag: env, response: listOf(P.Resumable) },
  "GET /v1/environments/{id}": { operationId: "getEnvironment", summary: "One environment, by envId, name or owner/name", tag: env, response: P.Environment },
  "PATCH /v1/environments/{id}": { operationId: "renameEnvironment", summary: "Rename an environment", tag: env, body: P.RenameEnvironmentRequest, response: P.Environment },
  "DELETE /v1/environments/{id}": { operationId: "deleteEnvironment", summary: "Delete an environment", tag: env, response: P.Environment, query: DeleteQuery },
  "GET /v1/environments/{id}/events": { operationId: "watchEnvironment", summary: "An environment's changes, as server-sent events", tag: env, content: "event-stream", response: P.EnvironmentEvent },
  "GET /v1/environments/{id}/snapshots": { operationId: "listSnapshots", summary: "An environment's snapshots", tag: snap, response: listOf(P.Snapshot) },
  "POST /v1/environments/{id}/snapshots": { operationId: "saveSnapshot", summary: "Save a named snapshot", tag: snap, body: P.SaveSnapshotRequest, response: P.Snapshot, status: 201 },
  "GET /v1/environments/{id}/shares": { operationId: "listShares", summary: "Who an environment is shared with", tag: env, response: P.ShareList },
  "POST /v1/environments/{id}/shares": { operationId: "share", summary: "Share an environment", tag: env, body: P.ShareRequest, response: P.ShareList },
  "DELETE /v1/environments/{id}/shares/{id}": { operationId: "unshare", summary: "Stop sharing an environment with someone", tag: env, response: P.ShareList },
  "POST /v1/environments/{id}:pause": { operationId: "pauseEnvironment", summary: "Pause an environment", tag: env, body: P.PauseRequest, response: P.Environment, status: 202 },
  "POST /v1/environments/{id}:resume": { operationId: "resumeEnvironment", summary: "Resume a paused environment, or bring back a deleted one", tag: env, body: Empty, response: P.Environment, status: 202 },
  "POST /v1/environments/{id}:connect": { operationId: "connectEnvironment", summary: "Gateway tokens for an environment's runtimes", tag: env, body: P.ConnectRequest, response: P.ConnectResponse },
  "POST /v1/environments/{id}:run": {
    operationId: "runCommand",
    summary: "Run a command; its output streams back as newline-delimited JSON events",
    tag: env,
    body: P.RunRequest,
    response: P.RunEvent,
    content: "ndjson",
  },
  "GET /v1/environments/{id}:run": { operationId: "runCommandSocket", summary: "Run a command over a WebSocket (an upgrade; a plain GET finds nothing)", tag: env, content: "websocket" },
  "POST /v1/environments/{id}:recreate": { operationId: "recreateEnvironment", summary: "Make a deleted environment again from its spec", tag: env, body: P.RecreateRequest, response: P.Environment, status: 202 },
  "POST /v1/environments/{id}:takeover": { operationId: "takeoverEnvironment", summary: "Take over what a member who left made (org admins)", tag: env, response: P.Environment },
  "POST /v1/environments/{id}:fork": { operationId: "forkEnvironment", summary: "Fork an environment (202; 200 for a dry run)", tag: snap, body: P.ForkRequest, response: P.ForkResponse, status: 202, also: { status: 200, description: "A dry run (`dryRun: true`): the plan, nothing made." } },
  "POST /v1/environments/{id}:restore": { operationId: "restoreSnapshot", summary: "Restore one of an environment's snapshots into it", tag: snap, body: P.RestoreSnapshotRequest, response: P.Environment, status: 202 },
  "GET /v1/environments/{id}/ports": { operationId: "listPorts", summary: "An environment's exposed ports", tag: ports, response: P.PortList },
  "POST /v1/environments/{id}/ports": { operationId: "exposePort", summary: "Expose a port", tag: ports, body: P.ExposePortRequest, response: P.ExposedPort },
  "DELETE /v1/environments/{id}/ports/{port}": { operationId: "closePort", summary: "Close a port", tag: ports, response: Empty },
  "POST /v1/environments/{id}/ports/{port}/links": { operationId: "createPreviewLink", summary: "Make a share link for a port", tag: ports, body: P.CreatePreviewLinkRequest, response: P.PreviewLink, status: 201 },
  "DELETE /v1/environments/{id}/ports/{port}/links": { operationId: "revokePreviewLinks", summary: "Revoke a port's share links", tag: ports, response: Revoked },
  "GET /v1/environments/{id}/zones": { operationId: "listZones", summary: "An environment's zones", tag: zone, response: listOf(P.Zone) },
  "DELETE /v1/environments/{id}/zones/{id}": { operationId: "releaseZone", summary: "Release a zone", tag: zone, response: P.Zone },
  "POST /v1/environments/{id}/zones/{id}:extend": { operationId: "extendZone", summary: "Answer a zone's checkpoint", tag: zone, response: P.Zone },
  "POST /v1/environments/{id}/zones/{id}:touch": { operationId: "touchZone", summary: "Keep a zone past the environment going idle", tag: zone, response: P.Zone },
  "GET /v1/environments/{id}/zones/{id}/apps": { operationId: "listZoneApps", summary: "A zone's apps", tag: zone, response: listOf(P.ZoneApp) },
  "POST /v1/environments/{id}/zones/{id}/apps": { operationId: "deployZoneApp", summary: "Deploy an app into a zone", tag: zone, body: P.ZoneDeploy, response: P.ZoneApp },
  "DELETE /v1/environments/{id}/zones/{id}/apps/{id}": { operationId: "removeZoneApp", summary: "Remove an app from a zone", tag: zone, response: RemovedApps },
  "GET /v1/environments/{id}/zones/{id}/apps/{id}/logs": { operationId: "zoneAppLogs", summary: "An app's logs", tag: zone, query: LogsQuery, response: AppLogs },
  "DELETE /v1/snapshots/{id}": { operationId: "deleteSnapshot", summary: "Delete a snapshot", tag: snap, response: Empty },

  "GET /v1/webhooks": { operationId: "listWebhooks", summary: "Your webhooks and those of orgs you administer", tag: hook, response: P.WebhookList },
  "POST /v1/webhooks": { operationId: "createWebhook", summary: "Create a webhook; its signing secret is shown once", tag: hook, body: P.WebhookRequest, response: P.WebhookCreated, status: 201 },
  "GET /v1/webhooks/{id}": { operationId: "getWebhook", summary: "One webhook", tag: hook, response: P.Webhook },
  "PATCH /v1/webhooks/{id}": { operationId: "updateWebhook", summary: "Change a webhook", tag: hook, body: P.WebhookUpdate, response: P.Webhook },
  "DELETE /v1/webhooks/{id}": { operationId: "deleteWebhook", summary: "Delete a webhook and its delivery log", tag: hook, response: Empty },
  "POST /v1/webhooks/{id}:test": { operationId: "testWebhook", summary: "Send a webhook.test event now, once, and answer what came of it", tag: hook, response: P.WebhookDelivery },
  "POST /v1/webhooks/{id}:rotate": { operationId: "rotateWebhookSecret", summary: "Replace a webhook's signing secret; the new one is shown once", tag: hook, response: P.WebhookCreated },
  "GET /v1/webhooks/{id}/deliveries": { operationId: "listWebhookDeliveries", summary: "A webhook's recent deliveries, newest first", tag: hook, response: P.WebhookDeliveryList },
  "POST /v1/webhooks/{id}/deliveries/{id}:redeliver": { operationId: "redeliverWebhook", summary: "Send a failed or waiting delivery again now", tag: hook, response: P.WebhookDelivery },
};
