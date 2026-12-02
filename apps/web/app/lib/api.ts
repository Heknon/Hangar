import { z } from "zod";
import {
  ApiToken,
  ArtifactoryRepository,
  ArtifactoryView,
  ConnectResponse,
  CreateApiTokenResponse,
  Environment,
  environmentsQueryString,
  ForkResponse,
  ErrorResponse,
  ForgeView,
  HelloResponse,
  ImageView,
  LoginResponse,
  Me,
  OAuthStartResponse,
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
  type SpecCheckRequest,
  type PauseLevel,
  type SnapshotKind,
} from "@hangar/protocol";
import { loadSession } from "./session.ts";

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
  token?: () => string | undefined;
}

export interface RequestOptions<S extends z.ZodType | undefined> {
  body?: unknown;
  schema?: S;
  signal?: AbortSignal;
  /** Skip the Authorization header (sign-in). */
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
  const token = options.token ?? (() => loadSession()?.token);

  function headers(anonymous: boolean | undefined, hasBody: boolean): Record<string, string> {
    const out: Record<string, string> = { accept: "application/json" };
    if (hasBody) out["content-type"] = "application/json";
    const value = anonymous ? undefined : token();
    if (value) out.authorization = `Bearer ${value}`;
    return out;
  }

  async function call<S extends z.ZodType | undefined = undefined>(
    method: string,
    path: string,
    opts: RequestOptions<S> = {},
  ): Promise<S extends z.ZodType ? z.output<S> : unknown> {
    let response: Response;
    try {
      response = await fetchImpl(path, {
        method,
        headers: headers(opts.anonymous, opts.body !== undefined),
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

  return {
    call,
    wellKnown: () => call("GET", "/.well-known/hangar", { schema: WellKnown, anonymous: true }),
    login: (username: string, password: string) =>
      call("POST", "/v1/auth/login", { body: { username, password }, schema: LoginResponse, anonymous: true }),
    /** Assumed: invalidates the session server side. Failures are ignored by the caller. */
    logout: () => call("POST", "/v1/auth/logout"),
    me: () => call("GET", "/v1/me", { schema: Me }),
    hello: (runtimes: string[] = []) =>
      call("POST", "/v1/hello", {
        body: { client: { name: "hangar-console", version: "0.1.0" }, protocols: ["hangar/1"], runtimes },
        schema: HelloResponse,
      }),

    tokens: {
      list: () => call("GET", "/v1/me/tokens", { schema: list(ApiToken) }).then((r) => r.items),
      create: (name: string, expiresInDays?: number) =>
        call("POST", "/v1/me/tokens", { body: { name, ...(expiresInDays ? { expiresInDays } : {}) }, schema: CreateApiTokenResponse }),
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
      connect: (envId: string) => call("POST", `/v1/environments/${seg(envId)}:connect`, { schema: ConnectResponse }),
      /** `keepSnapshots` keeps its named snapshots, to fork from later; otherwise they go with it. */
      remove: (envId: string, options: { keepSnapshots?: boolean } = {}) => call("DELETE", `/v1/environments/${seg(envId)}${options.keepSnapshots ? "?keepSnapshots=1" : ""}`),
      resumable: () => call("GET", "/v1/environments:resumable", { schema: list(Resumable) }).then((r) => r.items),
      resume: (envId: string, snapshot?: string) => call("POST", `/v1/environments/${seg(envId)}:resume`, { body: snapshot ? { snapshot } : {}, schema: Environment }),
      snapshots: (envId: string) => call("GET", `/v1/environments/${seg(envId)}/snapshots`, { schema: list(Snapshot) }).then((r) => r.items),
      /** A named snapshot, kept until it is deleted. */
      saveSnapshot: (envId: string, name: string, kind: SnapshotKind = "light") => call("POST", `/v1/environments/${seg(envId)}/snapshots`, { body: { name, kind }, schema: Snapshot }),
      /** Back to one of its snapshots, by name or id. */
      restore: (envId: string, snapshot: string) => call("POST", `/v1/environments/${seg(envId)}:restore`, { body: { snapshot }, schema: Environment }),
      /** A new environment from this one (or from one of its snapshots). `dryRun` only says how it would be copied. */
      fork: (envId: string, name: string, options: { snapshot?: string | undefined; dryRun?: boolean } = {}) =>
        call("POST", `/v1/environments/${seg(envId)}:fork`, { body: { name, ...(options.snapshot ? { snapshot: options.snapshot } : {}), ...(options.dryRun ? { dryRun: true } : {}) }, schema: ForkResponse }),
    },
    snapshots: {
      remove: (id: string) => call("DELETE", `/v1/snapshots/${seg(id)}`),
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
      list: () => call("GET", "/v1/providers", { schema: list(ProviderView) }).then((r) => r.items),
      create: (input: ProviderInput) => call("POST", "/v1/providers", { body: input, schema: ProviderView }),
      update: (name: string, input: ProviderUpdate) => call("PUT", `/v1/providers/${seg(name)}`, { body: input, schema: ProviderView }),
      remove: (name: string) => call("DELETE", `/v1/providers/${seg(name)}`),
      testSaved: (name: string) => call("POST", `/v1/providers/${seg(name)}:test`, { schema: ProviderTestResult }),
      /** Probe again: what works for disk snapshots and fork, checked for real. */
      check: (name: string) => call("POST", `/v1/providers/${seg(name)}:check`, { schema: z.object({ probe: ProbeResult.nullable() }) }).then((r) => r.probe ?? undefined),
      /** Test an unsaved form. Needs `auth`: stored credentials are write-only, so edits without a new one use testSaved. */
      testDraft: (input: ProviderInput) =>
        call("POST", "/v1/providers:test", { body: input, schema: ProviderTestResult }),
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
