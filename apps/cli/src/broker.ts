import { z } from "zod";
import { Environment, ErrorResponse, IsletError, PendingAnswer, type ErrorCode } from "@islet/protocol";
import { controlPlaneHeaders } from "@islet/core";
import { discover, refreshTokens } from "./auth.ts";
import type { SelectedInstance, InstanceEntry } from "./config.ts";

const REFRESH_EARLY_MS = 30_000;

const STATUS_CODES: Record<number, ErrorCode> = { 400: "invalid_spec", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "quota_exceeded" };

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | undefined>;
  signal?: AbortSignal;
  accept?: string;
}

/** The Islet API over fetch: bearer auth with automatic OIDC refresh, and `{error}` bodies turned into IsletErrors. */
export class BrokerClient {
  private selected: SelectedInstance | undefined;
  private readonly select: () => SelectedInstance;
  private current: InstanceEntry | undefined;

  /** `server` may be a thunk so that commands parse their arguments before the config is read. */
  constructor(server: SelectedInstance | (() => SelectedInstance)) {
    this.select = typeof server === "function" ? server : () => server;
  }

  get instance(): SelectedInstance {
    this.selected ??= this.select();
    return this.selected;
  }

  private get entry(): InstanceEntry {
    this.current ??= this.instance.entry;
    return this.current;
  }

  private set entry(next: InstanceEntry) {
    this.current = next;
  }

  get url(): string {
    return this.entry.url.replace(/\/+$/, "");
  }

  private async refresh(): Promise<boolean> {
    const { refreshToken } = this.entry;
    if (!refreshToken) return false;
    let { issuer, clientId } = this.entry;
    if (!issuer || !clientId) {
      const { wellKnown } = await discover(this.url);
      issuer = wellKnown.auth.issuer;
      clientId = wellKnown.auth.clientId;
      if (!issuer || !clientId) return false;
    }
    const tokens = await refreshTokens(issuer, clientId, refreshToken);
    const { expiresAt: _old, ...rest } = this.entry;
    this.entry = { ...rest, ...tokens, issuer, clientId };
    this.instance.save(this.entry);
    return true;
  }

  private expiresSoon(): boolean {
    const { expiresAt } = this.entry;
    return expiresAt !== undefined && Date.parse(expiresAt) - REFRESH_EARLY_MS < Date.now();
  }

  /** Raw request; refreshes once on an expiring token or a 401. Throws IsletError on any non-2xx. */
  async fetch(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    if (this.expiresSoon()) await this.refresh();
    let response = await this.send(method, path, options);
    if (response.status === 401 && this.entry.refreshToken) {
      await response.body?.cancel();
      if (await this.refresh()) response = await this.send(method, path, options);
    }
    if (!response.ok) throw await errorFrom(response, `${method} ${path}`);
    return response;
  }

  private async send(method: string, path: string, options: RequestOptions): Promise<Response> {
    const url = new URL(`${this.url}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(key, value);
    // ISLET_CONTROL_PLANE_HEADERS: a protected dev or preview control plane's bypass header, never printed.
    const headers: Record<string, string> = { ...controlPlaneHeaders(process.env), accept: options.accept ?? "application/json" };
    if (this.entry.token) headers.authorization = `Bearer ${this.entry.token}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    try {
      return await fetch(url, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      const why = (cause as { code?: unknown }).code ?? (cause instanceof Error ? cause.message : String(cause));
      throw new IsletError("backend_unavailable", `cannot reach the Islet instance at ${this.url} (${String(why)})`);
    }
  }

  /**
   * JSON request validated against `schema`; an empty body parses as `{}`. An operation the control plane answers
   * as pending (202 with `pending`, a control plane with bounded requests) is asked again until it is done: the
   * same request, a create, recreate or fork with the requestId the answer names.
   */
  async json<T extends z.ZodType>(schema: T, method: string, path: string, options: RequestOptions = {}): Promise<z.output<T>> {
    let body: unknown = {};
    for (const until = Date.now() + PENDING_LIMIT_MS; ; ) {
      const response = await this.fetch(method, path, options);
      const text = await response.text();
      body = {};
      if (text.trim()) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new IsletError("internal", `${method} ${path}: broker returned invalid JSON`);
        }
      }
      const pending = response.status === 202 ? PendingAnswer.safeParse(body) : undefined;
      if (!pending?.success) break;
      if (Date.now() >= until) throw new IsletError("backend_unavailable", `${method} ${path}: ${pending.data.pending.message}`, { retryable: true });
      const { requestId, retryAfterSeconds } = pending.data.pending;
      if (requestId && (options.body === undefined || (options.body && typeof options.body === "object"))) options = { ...options, body: { ...((options.body as object | undefined) ?? {}), requestId } };
      await abortableSleep(retryAfterSeconds * 1000, options.signal);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new IsletError("internal", `${method} ${path}: unexpected response from broker (${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "invalid"})`);
    }
    return parsed.data;
  }

  /** Follow `GET /v1/environments/{id}/events` and call `onEnvironment` per status event until the stream ends or `signal` aborts. */
  async events(envId: string, onEnvironment: (env: Environment) => boolean | void, signal?: AbortSignal): Promise<"ended" | "stopped"> {
    const response = await this.fetch("GET", `/v1/environments/${encodeURIComponent(envId)}/events`, { accept: "text/event-stream", ...(signal ? { signal } : {}) });
    if (!response.body) return "ended";
    for await (const event of readSse(response.body)) {
      if (event.event !== "status" && event.event !== "message") continue;
      const env = parseEventData(event.data);
      if (env && onEnvironment(env) === true) {
        await response.body.cancel().catch(() => {});
        return "stopped";
      }
    }
    return "ended";
  }
}

/** How long a pending operation is asked after before the CLI gives up on it (the control plane carries on). */
const PENDING_LIMIT_MS = 60 * 60_000;

const abortableSleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

export async function errorFrom(response: Response, what: string): Promise<IsletError> {
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = ErrorResponse.safeParse(body);
  if (parsed.success) return IsletError.from(parsed.data.error);
  const code = STATUS_CODES[response.status] ?? (response.status >= 500 ? "backend_unavailable" : "internal");
  return new IsletError(code, `${what} returned HTTP ${response.status}`);
}

/** Event data is the Environment JSON; `{type, environment}` (EnvironmentEvent) is accepted too. */
function parseEventData(data: string): Environment | undefined {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  const wrapped = z.object({ environment: z.unknown() }).safeParse(value);
  const parsed = Environment.loose().safeParse(wrapped.success ? wrapped.data.environment : value);
  return parsed.success ? parsed.data : undefined;
}

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/** A minimal text/event-stream parser (WHATWG rules for event, data, id and comments). */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;
  const flush = (): SseEvent | undefined => {
    const out = data.length ? { event: event || "message", data: data.join("\n"), ...(id === undefined ? {} : { id }) } : undefined;
    event = "";
    data = [];
    return out;
  };
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        const out = flush();
        if (out) yield out;
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
      else if (field === "id") id = value;
    }
  }
}
