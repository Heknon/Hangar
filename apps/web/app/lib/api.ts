import { z } from "zod";
import {
  ProviderKindView,
  StorageUsage,
  StoreTestResult,
  StoreView,
  type StorageSort,
  type StoreInput,
  type StoreUpdate,
  ApiToken,
  AuthProviderInfo,
  ConsoleSession,
  GatewayView,
  AgentEnrollment,
  AgentView,
  Invite,
  MoveResult,
  Network,
  NetworkList,
  Org,
  RetentionView,
  ShareList,
  type CreateInviteRequest,
  type RetentionSettings,
  type ShareRole,
  type TokenLimits,
  type TokenScope,
  ArtifactoryRepository,
  BillingInvoice,
  BillingRedirect,
  BillingView,
  type BillingInterval,
  ArtifactoryView,
  ConnectResponse,
  CreateApiTokenResponse,
  Environment,
  environmentsQueryString,
  ForkResponse,
  ErrorResponse,
  ExposedPort,
  ForgeView,
  HelloResponse,
  ImageView,
  Me,
  OAuthStartResponse,
  PortList,
  PreviewLink,
  ProbeResult,
  ProviderTestResult,
  ProviderView,
  Resumable,
  Snapshot,
  SpecPreviewResponse,
  Zone,
  ZoneApp,
  ZoneApproval,
  TemplateView,
  WellKnown,
  type CreateEnvironmentRequest,
  type ListEnvironmentsQuery,
  type ErrorCode,
  type ImageInput,
  type ProviderInput,
  type ProviderUpdate,
  type TemplateInput,
  SpecCheckResponse,
  BudgetStatus,
  CostReport,
  CurrencyView,
  EnvironmentCostDetail,
  type BudgetKind,
  type BudgetRequest,
  type SpecCheckRequest,
  type PauseLevel,
  type PortVisibility,
  type SnapshotKind,
  Webhook,
  WebhookCreated,
  WebhookDelivery,
  type WebhookRequest,
  type WebhookUpdate,
  PendingAnswer,
} from "@islet/protocol";
import { csrfToken } from "./session.ts";

const PortItems = z.object({ items: z.array(z.number().int()) });

/** Codes the broker sends, plus two the client produces when there is no usable response. */
export type ApiErrorCode = ErrorCode | "network" | "bad_response";

/** Every failed call becomes one of these, so views can show `path` next to a field or a toast otherwise. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly path: string | undefined;
  readonly retryable: boolean;
  /** Seconds, from a Retry-After header (rate limits). */
  readonly retryAfter: number | undefined;

  constructor(code: ApiErrorCode, message: string, options: { status?: number; path?: string; retryable?: boolean; retryAfter?: number } = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = options.status ?? 0;
    this.path = options.path;
    this.retryable = options.retryable ?? (code === "network" || code === "backend_unavailable");
    this.retryAfter = options.retryAfter;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/** A short sentence for a toast. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "network") return "Can't reach the broker. Check your connection and try again.";
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** fetch's call signature only: runtimes add statics of their own (Bun's fetch.preconnect) that a stand-in need not have. */
export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  fetch?: Fetch;
  /** Called on any 401 from an authenticated call (the session expired or was revoked). */
  onUnauthorized?: () => void;
  /** A bearer token instead of the console's cookie (tests, and scripts using the client). */
  token?: () => string | undefined;
  /** The CSRF token the session cookie needs on every change; default: the signed-in session's. */
  csrf?: () => string | undefined;
}

/** How long a pending operation is asked after before the console gives up on it (the control plane carries on). */
const PENDING_LIMIT_MS = 60 * 60_000;

export interface RequestOptions<S extends z.ZodType | undefined> {
  body?: unknown;
  schema?: S;
  signal?: AbortSignal;
  /** Sent without credentials' consequences: a 401 is the answer, not a lost session (sign-in). */
  anonymous?: boolean;
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.round((at - Date.now()) / 1000));
}

/** Map a non-2xx response onto an ApiError, using the broker's `{error}` body when there is one. */
export async function errorFromResponse(response: Response): Promise<ApiError> {
  const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const parsed = ErrorResponse.safeParse(body);
  if (parsed.success) {
    const { code, message, path, retryable } = parsed.data.error;
    return new ApiError(code, message, { status: response.status, retryable, ...(path ? { path } : {}), ...(retryAfter !== undefined ? { retryAfter } : {}) });
  }
  const fallback: ErrorCode =
    response.status === 401 ? "unauthorized"
    : response.status === 403 ? "forbidden"
    : response.status === 404 ? "not_found"
    : response.status === 409 ? "conflict"
    : response.status === 429 ? "quota_exceeded"
    : response.status === 502 || response.status === 503 || response.status === 504 ? "backend_unavailable"
    : "internal";
  return new ApiError(fallback, `The broker answered ${response.status} ${response.statusText}`.trim(), {
    status: response.status,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

export function createClient(options: ClientOptions = {}) {
  const fetchImpl: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const token = options.token ?? (() => undefined);
  const csrf = options.csrf ?? csrfToken;

  // The session is the HttpOnly cookie the browser sends on its own (same origin); a change also carries the
  // CSRF token, which a page on another origin cannot read, so a forged form or fetch is refused.
  function headers(method: string, anonymous: boolean | undefined, hasBody: boolean): Record<string, string> {
    const out: Record<string, string> = { accept: "application/json" };
    if (hasBody) out["content-type"] = "application/json";
    const value = anonymous ? undefined : token();
    if (value) out.authorization = `Bearer ${value}`;
    const check = method === "GET" || method === "HEAD" ? undefined : csrf();
    if (check) out["x-islet-csrf"] = check;
    return out;
  }

  /**
   * One request. An operation the control plane answers as pending (202 with `pending`: a control plane with
   * bounded requests, the hosted one) is asked again until it is done: the same request, a create with the
   * requestId the answer names (a recreate's and a fork's too).
   */
  async function call<S extends z.ZodType | undefined = undefined>(
    method: string,
    path: string,
    opts: RequestOptions<S> = {},
  ): Promise<S extends z.ZodType ? z.output<S> : unknown> {
    for (const until = Date.now() + PENDING_LIMIT_MS; ; ) {
      const response = await once(method, path, opts);
      if (response.status !== 202) return read(method, path, opts, response);
      const json: unknown = await response.clone().json().catch(() => undefined);
      const pending = PendingAnswer.safeParse(json);
      if (!pending.success) return read(method, path, opts, response);
      if (Date.now() >= until) throw new ApiError("backend_unavailable", pending.data.pending.message, { status: 202 });
      const { requestId, retryAfterSeconds: wait } = pending.data.pending;
      if (requestId && (opts.body === undefined || (opts.body && typeof opts.body === "object"))) opts = { ...opts, body: { ...((opts.body as object | undefined) ?? {}), requestId } };
      await new Promise<void>((resolve, reject) => {
        if (opts.signal?.aborted) return reject(opts.signal.reason);
        const timer = setTimeout(resolve, wait * 1000);
        opts.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(opts.signal?.reason)), { once: true });
      });
    }
  }

  async function once<S extends z.ZodType | undefined>(method: string, path: string, opts: RequestOptions<S>): Promise<Response> {
    let response: Response;
    try {
      response = await fetchImpl(path, {
        method,
        credentials: "same-origin",
        headers: headers(method, opts.anonymous, opts.body !== undefined),
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
      throw new ApiError("network", cause instanceof Error ? cause.message : "network error");
    }
    if (!response.ok) {
      const error = await errorFromResponse(response);
      if (error.status === 401 && !opts.anonymous) options.onUnauthorized?.();
      throw error;
    }
    return response;
  }

  async function read<S extends z.ZodType | undefined>(method: string, path: string, opts: RequestOptions<S>, response: Response): Promise<S extends z.ZodType ? z.output<S> : unknown> {
    if (!opts.schema) return (await response.json().catch(() => ({}))) as never;
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new ApiError("bad_response", `${method} ${path} did not return JSON`, { status: response.status });
    }
    const result = opts.schema.safeParse(json);
    if (!result.success) {
      const issue = result.error.issues[0];
      const where = issue?.path.length ? issue.path.join(".") : "(root)";
      throw new ApiError("bad_response", `Unexpected response from ${method} ${path}: ${where}: ${issue?.message ?? "invalid"}`, {
        status: response.status,
      });
    }
    return result.data as never;
  }

  const list = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });
  const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().optional() });
  const seg = encodeURIComponent;
  /** One page of GET /v1/storage. */
  const storagePage = (sort?: StorageSort, cursor?: string) => {
    const query = new URLSearchParams({ ...(sort ? { sort } : {}), ...(cursor ? { cursor } : {}) }).toString();
    return call("GET", `/v1/storage${query ? `?${query}` : ""}`, { schema: StorageUsage });
  };

  return {
    call,
    wellKnown: () => call("GET", "/.well-known/islet", { schema: WellKnown, anonymous: true }),
    /** The sign-in methods this broker offers. */
    signInProviders: () => call("GET", "/v1/auth/providers", { schema: list(AuthProviderInfo), anonymous: true }).then((r) => r.items),
    /** Signs in with a password (LDAP or a local account): the broker sets the session cookie and answers with the CSRF token. */
    login: (username: string, password: string, options: { provider?: string | undefined; remember?: boolean } = {}) =>
      call("POST", "/v1/auth/session", { body: { username, password, remember: options.remember ?? false, ...(options.provider ? { provider: options.provider } : {}) }, schema: ConsoleSession, anonymous: true }),
    /** Who the session cookie belongs to, if anyone: a reload starts here. */
    session: () => call("GET", "/v1/auth/session", { schema: ConsoleSession, anonymous: true }),
    /** Ends the session server side and clears the cookie. Failures are ignored by the caller. */
    logout: () => call("DELETE", "/v1/auth/session"),
    /** Where the browser goes to sign in with an identity provider; it comes back to `returnTo`. */
    oidcStartUrl: (provider: string, returnTo: string, remember: boolean) => `/v1/auth/oidc/${seg(provider)}/start?return=${seg(returnTo)}${remember ? "&remember=1" : ""}`,
    acceptInvite: (token: string, password: string, remember = false) =>
      call("POST", "/v1/auth/invites:accept", { body: { token, password, remember }, schema: ConsoleSession, anonymous: true }),
    invite: (request: CreateInviteRequest) => call("POST", "/v1/auth/invites", { body: request, schema: Invite }),
    changePassword: (current: string, password: string, revokeTokens = false) => call("PUT", "/v1/me/password", { body: { current, password, revokeTokens } }),
    me: () => call("GET", "/v1/me", { schema: Me }),
    hello: (runtimes: string[] = []) =>
      call("POST", "/v1/hello", {
        body: { client: { name: "islet-console", version: "0.1.0" }, protocols: ["islet/1"], runtimes },
        schema: HelloResponse,
      }),

    tokens: {
      list: () => call("GET", "/v1/me/tokens", { schema: list(ApiToken) }).then((r) => r.items),
      create: (name: string, options: { expiresInDays?: number | undefined; scopes?: TokenScope[]; limits?: TokenLimits } = {}) =>
        call("POST", "/v1/me/tokens", {
          body: {
            name,
            ...(options.expiresInDays ? { expiresInDays: options.expiresInDays } : {}),
            ...(options.scopes?.length ? { scopes: options.scopes } : {}),
            ...(options.limits && Object.keys(options.limits).length ? { limits: options.limits } : {}),
          },
          schema: CreateApiTokenResponse,
        }),
      revoke: (id: string) => call("DELETE", `/v1/me/tokens/${seg(id)}`),
    },
    credentials: {
      list: () => call("GET", "/v1/me/credentials", { schema: list(z.object({ name: z.string() })) }).then((r) => r.items.map((c) => c.name)),
      put: (name: string, value: string) => call("PUT", `/v1/me/credentials/${seg(name)}`, { body: { value } }),
      remove: (name: string) => call("DELETE", `/v1/me/credentials/${seg(name)}`),
    },
    forges: {
      list: () => call("GET", "/v1/forges", { schema: list(ForgeView) }).then((r) => r.items),
      /** The broker also sets a cookie that ties the flow to this browser, so the page then navigates to `authorizeUrl`. */
      startOAuth: (host: string) => call("POST", `/v1/forges/${seg(host)}/oauth:start`, { schema: OAuthStartResponse }),
      putToken: (host: string, token: string) => call("PUT", `/v1/forges/${seg(host)}/token`, { body: { token }, schema: ForgeView }),
      disconnect: (host: string) => call("DELETE", `/v1/forges/${seg(host)}`),
    },
    artifactory: {
      get: () => call("GET", "/v1/artifactory", { schema: ArtifactoryView }),
      putToken: (token: string, username?: string) => call("PUT", "/v1/artifactory/token", { body: { token, ...(username ? { username } : {}) }, schema: ArtifactoryView }),
      disconnect: () => call("DELETE", "/v1/artifactory"),
      repositories: (ecosystem: string, signal?: AbortSignal) =>
        call("GET", `/v1/artifactory/repositories?type=${seg(ecosystem)}`, { schema: list(ArtifactoryRepository), ...(signal ? { signal } : {}) }).then((r) => r.items),
    },
    overrides: {
      get: () => call("GET", "/v1/me/overrides", { schema: z.record(z.string(), z.unknown()) }),
      put: (spec: unknown) => call("PUT", "/v1/me/overrides", { body: spec, schema: z.record(z.string(), z.unknown()) }),
      remove: () => call("DELETE", "/v1/me/overrides"),
    },

    environments: {
      /** One page; pass the previous page's `nextCursor` as `cursor` for the next. */
      list: (query: Partial<ListEnvironmentsQuery> = {}, signal?: AbortSignal) =>
        call("GET", `/v1/environments${environmentsQueryString(query)}`, { schema: page(Environment), ...(signal ? { signal } : {}) }),
      /** Recently deleted, with the resolved spec each was created from. */
      deleted: (query: Partial<ListEnvironmentsQuery> = {}) =>
        call("GET", `/v1/environments${environmentsQueryString({ ...query, deleted: true })}`, { schema: page(EnvironmentDetail) }),
      recreate: (envId: string) => call("POST", `/v1/environments/${seg(envId)}:recreate`, { schema: Environment }),
      get: (envId: string) => call("GET", `/v1/environments/${seg(envId)}`, { schema: EnvironmentDetail }),
      create: (request: CreateEnvironmentRequest) => call("POST", "/v1/environments", { body: request, schema: Environment }),
      pause: (envId: string, level?: PauseLevel) => call("POST", `/v1/environments/${seg(envId)}:pause`, { body: level ? { level } : {}, schema: Environment }),
      rename: (envId: string, name: string) => call("PATCH", `/v1/environments/${seg(envId)}`, { body: { name }, schema: Environment }),
      /** Every runtime's endpoint, or with `runtime` that one's only (a preview is `p<port>`). */
      connect: (envId: string, runtime?: string) => call("POST", `/v1/environments/${seg(envId)}:connect`, { ...(runtime ? { body: { runtime } } : {}), schema: ConnectResponse }),
      /** `keepSnapshots` keeps its named snapshots, to fork from later; otherwise they go with it. */
      remove: (envId: string, options: { keepSnapshots?: boolean } = {}) => call("DELETE", `/v1/environments/${seg(envId)}${options.keepSnapshots ? "?keepSnapshots=1" : ""}`),
      resumable: () => call("GET", "/v1/environments:resumable", { schema: list(Resumable) }).then((r) => r.items),
      resume: (envId: string, snapshot?: string) => call("POST", `/v1/environments/${seg(envId)}:resume`, { body: snapshot ? { snapshot } : {}, schema: Environment }),
      snapshots: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/snapshots`, { schema: list(Snapshot) }).then((r) => r.items),
      /** A named snapshot, kept until it is deleted. */
      saveSnapshot: (envId: string, name: string, kind: SnapshotKind = "light") => call("POST", `/v1/environments/${seg(envId)}/snapshots`, { body: { name, kind }, schema: Snapshot }),
      /** Back to one of its snapshots, by name or id. */
      restore: (envId: string, snapshot: string) => call("POST", `/v1/environments/${seg(envId)}:restore`, { body: { snapshot }, schema: Environment }),
      /**
       * A new environment from this one (or from one of its snapshots). `dryRun` only says how it would be copied
       * and whose it would be; `personal` makes a fork of an org's environment the caller's (the org's admins only).
       */
      fork: (envId: string, name: string, options: { snapshot?: string | undefined; dryRun?: boolean; personal?: boolean } = {}) =>
        call("POST", `/v1/environments/${seg(envId)}:fork`, {
          body: { name, ...(options.snapshot ? { snapshot: options.snapshot } : {}), ...(options.dryRun ? { dryRun: true } : {}), ...(options.personal ? { personal: true } : {}) },
          schema: ForkResponse,
        }),
      /** To another provider, keeping its envId, name, shares and networks. `dryRun` says what it carries. */
      move: (envId: string, provider: string, options: { region?: string | undefined; dryRun?: boolean } = {}) =>
        call("POST", `/v1/environments/${seg(envId)}:move`, {
          body: { provider, ...(options.region ? { overrides: { region: options.region } } : {}), ...(options.dryRun ? { dryRun: true } : {}) },
          schema: MoveResult,
        }),
      /** The ports its network peers may reach. */
      networkPorts: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/network-ports`, { schema: PortItems }).then((r) => r.items),
      /** A port is exposed to one network: the members of the environment's other networks cannot reach it. */
      exposeToNetworks: (envId: string, port: number, network?: string) =>
        call("POST", `/v1/environments/${seg(envId)}/network-ports`, { body: { port, ...(network !== undefined ? { network } : {}) }, schema: PortItems }).then((r) => r.items),
      unexposeFromNetworks: (envId: string, port: number, network?: string) =>
        call("DELETE", `/v1/environments/${seg(envId)}/network-ports/${port}${network !== undefined ? `?network=${encodeURIComponent(network)}` : ""}`, { schema: PortItems }).then((r) => r.items),
    },
    networks: {
      list: () => call("GET", "/v1/networks", { schema: NetworkList }).then((r) => r.items),
      get: (ref: string) => call("GET", `/v1/networks/${seg(ref)}`, { schema: Network }),
      create: (name: string, org?: string) => call("POST", "/v1/networks", { body: { name, ...(org ? { org } : {}) }, schema: Network }),
      remove: (ref: string) => call("DELETE", `/v1/networks/${seg(ref)}`),
      addMember: (ref: string, env: string) => call("POST", `/v1/networks/${seg(ref)}/members`, { body: { env }, schema: Network }),
      removeMember: (ref: string, env: string) => call("DELETE", `/v1/networks/${seg(ref)}/members/${seg(env)}`),
    },
    snapshots: {
      remove: (id: string) => call("DELETE", `/v1/snapshots/${seg(id)}`),
      /** Forgets one without reaching its store (one kept because its store could not be reached): its archive may remain there. */
      forget: (id: string) => call("DELETE", `/v1/snapshots/${seg(id)}?forget=true`, { schema: z.object({ message: z.string().optional() }) }),
    },
    costs: {
      /** A month of the caller's own cost, or an org's (`org`, its admins); the current month by default. */
      report: (query: { month?: string | undefined; org?: string | undefined } = {}) => {
        const params = new URLSearchParams();
        if (query.month) params.set("month", query.month);
        if (query.org) params.set("org", query.org);
        return call("GET", `/v1/costs${params.size ? `?${params}` : ""}`, { schema: CostReport });
      },
      /** An environment's ledger: each state it was in, its rate and what it came to. */
      environment: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/cost`, { schema: EnvironmentCostDetail }),
    },
    currency: {
      /** What amounts are shown in for the caller (an org's choice with `org`), and the rates to convert US dollars with. */
      get: (org?: string) => call("GET", `/v1/currency${org ? `?org=${encodeURIComponent(org)}` : ""}`, { schema: CurrencyView }),
      /** The caller's own display currency; null: the org's, else US dollars. */
      putMine: (currency: string | null) => call("PUT", "/v1/me/currency", { body: { currency }, schema: CurrencyView }),
      /** An org's display currency (its admins). */
      putOrg: (slug: string, currency: string | null) => call("PUT", `/v1/orgs/${seg(slug)}/currency`, { body: { currency }, schema: CurrencyView }),
    },
    budgets: {
      list: () => call("GET", "/v1/budgets", { schema: list(BudgetStatus) }).then((r) => r.items),
      put: (kind: BudgetKind, subject: string, budget: BudgetRequest) => call("PUT", `/v1/budgets/${kind}/${seg(subject)}`, { body: budget, schema: BudgetStatus }),
      remove: (kind: BudgetKind, subject: string) => call("DELETE", `/v1/budgets/${kind}/${seg(subject)}`),
    },
    shares: {
      list: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/shares`, { schema: ShareList }),
      add: (envId: string, user: string, role: ShareRole) => call("POST", `/v1/environments/${seg(envId)}/shares`, { body: { with: user, role }, schema: ShareList }),
      remove: (envId: string, user: string) => call("DELETE", `/v1/environments/${seg(envId)}/shares/${seg(user)}`),
    },
    orgs: {
      list: () => call("GET", "/v1/orgs", { schema: list(Org) }).then((r) => r.items),
      get: (slug: string) => call("GET", `/v1/orgs/${seg(slug)}`, { schema: Org }),
      create: (slug: string, name: string) => call("POST", "/v1/orgs", { body: { slug, name }, schema: Org }),
      remove: (slug: string) => call("DELETE", `/v1/orgs/${seg(slug)}`),
      putMember: (slug: string, user: string, role: "owner" | "admin" | "member") => call("POST", `/v1/orgs/${seg(slug)}/members`, { body: { user, role }, schema: Org }),
      removeMember: (slug: string, user: string) => call("DELETE", `/v1/orgs/${seg(slug)}/members/${seg(user)}`),
      retention: (slug: string) => call("GET", `/v1/orgs/${seg(slug)}/retention`, { schema: RetentionView }),
      putRetention: (slug: string, settings: RetentionSettings) => call("PUT", `/v1/orgs/${seg(slug)}/retention`, { body: settings, schema: RetentionView }),
    },
    webhooks: {
      list: () => call("GET", "/v1/webhooks", { schema: list(Webhook) }).then((r) => r.items),
      /** Answers the webhook with its signing secret, which is shown this once. */
      create: (request: WebhookRequest) => call("POST", "/v1/webhooks", { body: request, schema: WebhookCreated }),
      update: (id: string, update: WebhookUpdate) => call("PATCH", `/v1/webhooks/${seg(id)}`, { body: update, schema: Webhook }),
      remove: (id: string) => call("DELETE", `/v1/webhooks/${seg(id)}`),
      /** Sends a webhook.test event now and answers how it went. */
      test: (id: string) => call("POST", `/v1/webhooks/${seg(id)}:test`, { body: {}, schema: WebhookDelivery }),
      rotate: (id: string) => call("POST", `/v1/webhooks/${seg(id)}:rotate`, { body: {}, schema: WebhookCreated }),
      deliveries: (id: string) => call("GET", `/v1/webhooks/${seg(id)}/deliveries`, { schema: list(WebhookDelivery) }).then((r) => r.items),
      redeliver: (id: string, delivery: string) => call("POST", `/v1/webhooks/${seg(id)}/deliveries/${seg(delivery)}:redeliver`, { body: {}, schema: WebhookDelivery }),
    },
    /** An org's plan, seats and invoices (cloud mode, its owners and admins); checkout and portal are Paddle's pages. */
    billing: {
      get: (slug: string) => call("GET", `/v1/orgs/${seg(slug)}/billing`, { schema: BillingView }),
      checkout: (slug: string, interval: BillingInterval) => call("POST", `/v1/orgs/${seg(slug)}/billing:checkout`, { body: { interval }, schema: BillingRedirect }),
      portal: (slug: string) => call("POST", `/v1/orgs/${seg(slug)}/billing:portal`, { schema: BillingRedirect }),
      invoices: (slug: string) => call("GET", `/v1/orgs/${seg(slug)}/billing/invoices`, { schema: list(BillingInvoice) }).then((r) => r.items),
      invoice: (slug: string, id: string) => call("GET", `/v1/orgs/${seg(slug)}/billing/invoices/${seg(id)}`, { schema: BillingRedirect }),
    },
    retention: {
      get: () => call("GET", "/v1/me/retention", { schema: RetentionView }),
      put: (settings: RetentionSettings) => call("PUT", "/v1/me/retention", { body: settings, schema: RetentionView }),
    },
    gateways: {
      list: () => call("GET", "/v1/gateways", { schema: list(GatewayView) }).then((r) => r.items),
    },
    agents: {
      list: () => call("GET", "/v1/agents", { schema: list(AgentView) }).then((r) => r.items),
      enroll: () => call("POST", "/v1/agents/enrollments", { body: {}, schema: AgentEnrollment }),
      revoke: (id: string) => call("DELETE", `/v1/agents/${seg(id)}`),
    },
    ports: {
      list: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/ports`, { schema: PortList }).then((r) => r.items),
      /** Without a visibility, a port already exposed keeps its own (and its links); a new one is private. */
      expose: (envId: string, port: number, visibility?: PortVisibility) =>
        call("POST", `/v1/environments/${seg(envId)}/ports`, { body: { port, protocol: "http", ...(visibility ? { visibility } : {}) }, schema: ExposedPort }),
      close: (envId: string, port: number) => call("DELETE", `/v1/environments/${seg(envId)}/ports/${port}`),
      link: (envId: string, port: number, expiresIn: string) => call("POST", `/v1/environments/${seg(envId)}/ports/${port}/links`, { body: { expiresIn }, schema: PreviewLink }),
      revokeLinks: (envId: string, port: number) => call("DELETE", `/v1/environments/${seg(envId)}/ports/${port}/links`, { schema: z.object({ revoked: z.number() }) }),
    },
    zones: {
      list: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/zones`, { schema: list(Zone) }).then((r) => r.items),
      release: (envId: string, zoneId: string) => call("DELETE", `/v1/environments/${seg(envId)}/zones/${seg(zoneId)}`, { schema: Zone }),
      extend: (envId: string, zoneId: string, by: string, reason: string) =>
        call("POST", `/v1/environments/${seg(envId)}/zones/${seg(zoneId)}:extend`, { body: { by, reason }, schema: Zone }),
      keep: (envId: string, zoneId: string, span: string) => call("POST", `/v1/environments/${seg(envId)}/zones/${seg(zoneId)}:touch`, { body: { for: span }, schema: Zone }),
      apps: (envId: string, zoneId: string) => call("GET", `/v1/environments/${seg(envId)}/zones/${seg(zoneId)}/apps`, { schema: list(ZoneApp) }).then((r) => r.items),
      logs: (envId: string, zoneId: string, app: string) =>
        call("GET", `/v1/environments/${seg(envId)}/zones/${seg(zoneId)}/apps/${seg(app)}/logs?tail=200`, { schema: z.object({ sources: z.array(z.object({ source: z.string(), lines: z.array(z.string()) })) }) }),
      removeApp: (envId: string, zoneId: string, app: string) =>
        call("DELETE", `/v1/environments/${seg(envId)}/zones/${seg(zoneId)}/apps/${seg(app)}`, { schema: z.object({ removed: z.array(z.string()) }) }),
    },
    approvals: {
      list: () => call("GET", "/v1/zone-requests", { schema: z.object({ items: z.array(ZoneApproval), approver: z.boolean() }) }),
      decide: (id: string, approve: boolean, note?: string) => call("POST", `/v1/zone-requests/${seg(id)}:${approve ? "approve" : "deny"}`, { body: note ? { note } : {}, schema: ZoneApproval }),
    },

    templates: {
      list: () => call("GET", "/v1/templates", { schema: list(TemplateView) }).then((r) => r.items),
      create: (input: TemplateInput) => call("POST", "/v1/templates", { body: input, schema: TemplateView }),
      update: (name: string, input: TemplateInput) => call("PUT", `/v1/templates/${seg(name)}`, { body: input, schema: TemplateView }),
      remove: (name: string) => call("DELETE", `/v1/templates/${seg(name)}`),
    },
    catalog: {
      list: (q = "", tag = "") => {
        const params = new URLSearchParams();
        if (q) params.set("q", q);
        if (tag) params.set("tag", tag);
        const query = params.size ? `?${params}` : "";
        return call("GET", `/v1/catalog/templates${query}`, { schema: list(TemplateView) }).then((r) => r.items);
      },
      copy: (ref: string, name?: string) => {
        const [author = "", template = ""] = ref.split("/");
        return call("POST", `/v1/catalog/templates/${seg(author)}/${seg(template)}:copy`, { body: name ? { name } : {}, schema: TemplateView });
      },
    },
    images: {
      list: () => call("GET", "/v1/images", { schema: list(ImageView) }).then((r) => r.items),
      create: (input: ImageInput) => call("POST", "/v1/images", { body: input, schema: ImageView }),
      remove: (id: string) => call("DELETE", `/v1/images/${seg(id)}`),
    },
    providers: {
      /** The kinds a user may add here, each with its form and setup steps (rendered from data: no kind is built in). */
      kinds: () => call("GET", "/v1/provider-kinds", { schema: list(ProviderKindView) }).then((r) => r.items),
      list: () => call("GET", "/v1/providers", { schema: list(ProviderView) }).then((r) => r.items),
      create: (input: ProviderInput) => call("POST", "/v1/providers", { body: input, schema: ProviderView }),
      update: (name: string, input: ProviderUpdate) => call("PUT", `/v1/providers/${seg(name)}`, { body: input, schema: ProviderView }),
      remove: (name: string) => call("DELETE", `/v1/providers/${seg(name)}`),
      /** Tests the saved provider, or with `edits`, its unsaved edits (with the stored credentials when they have none). */
      testSaved: (name: string, edits?: ProviderUpdate) => call("POST", `/v1/providers/${seg(name)}:test`, { ...(edits ? { body: edits } : {}), schema: ProviderTestResult }),
      /** Probe again: what works for disk snapshots and fork, checked for real. */
      check: (name: string) => call("POST", `/v1/providers/${seg(name)}:check`, { schema: z.object({ probe: ProbeResult.nullable() }) }).then((r) => r.probe ?? undefined),
      /** Test an unsaved form. Needs `auth`: stored credentials are write-only, so edits without a new one use testSaved. */
      testDraft: (input: ProviderInput) =>
        call("POST", "/v1/providers:test", { body: input, schema: ProviderTestResult }),
    },
    /** What snapshots take, per environment you own or administer, with the hosted quotas (next.md section 6). */
    storage: {
      usage: (sort?: StorageSort, cursor?: string) => storagePage(sort, cursor),
      /** Every page: the totals and quotas are on each one; the items are each page's. */
      async all(sort?: StorageSort) {
        const first = await storagePage(sort);
        const items = [...first.items];
        for (let cursor = first.nextCursor; cursor; ) {
          const page = await storagePage(sort, cursor);
          items.push(...page.items);
          cursor = page.nextCursor;
        }
        return { ...first, items, nextCursor: undefined };
      },
    },
    /** Buckets of your own (and your orgs', for their admins) for snapshots. Keys are write-only. */
    stores: {
      list: () => call("GET", "/v1/stores", { schema: list(StoreView) }).then((r) => r.items),
      test: (input: StoreInput) => call("POST", "/v1/stores:test", { body: input, schema: StoreTestResult }),
      create: (input: StoreInput) => call("POST", "/v1/stores", { body: input, schema: StoreView }),
      remove: (name: string, org?: string) => call("DELETE", `/v1/stores/${seg(name)}${org ? `?org=${encodeURIComponent(org)}` : ""}`),
      /** New keys or settings: tested before anything is saved; what is left out stays. */
      update: (name: string, update: StoreUpdate, org?: string) => call("PATCH", `/v1/stores/${seg(name)}${org ? `?org=${encodeURIComponent(org)}` : ""}`, { body: update, schema: StoreView }),
    },
    specs: {
      check: (request: SpecCheckRequest, signal?: AbortSignal) => call("POST", "/v1/specs:check", { body: request, schema: SpecCheckResponse, ...(signal ? { signal } : {}) }),
      preview: (source: string, provider?: string, signal?: AbortSignal) =>
        call("POST", "/v1/specs:preview", { body: { source, ...(provider ? { provider } : {}) }, schema: SpecPreviewResponse, ...(signal ? { signal } : {}) }),
    },
  };
}

/** GET /v1/environments/{id}. Assumed: the broker may add the resolved `spec`; absent is fine. */
export const EnvironmentDetail = Environment.extend({ spec: z.record(z.string(), z.unknown()).optional() });
export type EnvironmentDetail = z.infer<typeof EnvironmentDetail>;

export type Client = ReturnType<typeof createClient>;

let unauthorizedHandler: (() => void) | undefined;
export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler;
}

export const api = createClient({ onUnauthorized: () => unauthorizedHandler?.() });
