import { OPERATIONS, type OperationId, type Operations } from "./generated.ts";
import type * as T from "./generated.ts";

export * from "./generated.ts";
export * from "./webhooks.ts";

/**
 * A client for the Islet API. Every operation in the OpenAPI document is `call(operationId, ...)`, typed from the
 * generated code; the namespaces (`environments`, `webhooks`, ...) are the common ones by name.
 *
 *   const islet = new Islet({ url: "https://islet.example.com", token: process.env.ISLET_TOKEN });
 *   const env = await islet.environments.create({ name: "ci-42", template: "default" });
 *   await islet.environments.waitFor(env.envId, "ready");
 *   const { exitCode, stdout } = await islet.environments.run(env.envId, ["make", "test"]);
 */

export interface IsletOptions {
  /** The broker's URL (what `islet login` was given). */
  url: string;
  /** An API token (`islet token create`), or any bearer token the broker takes. */
  token?: string;
  /** For tests, or a runtime without a global fetch. */
  fetch?: typeof fetch;
  /** Sent with every request. */
  headers?: Record<string, string>;
  /**
   * How long one attempt waits for the broker's answer, in milliseconds (default 30 000): its headers and, for JSON,
   * its body. A stream (runStream) is not limited once it has started. Running out throws IsletError `timeout`.
   */
  timeoutMs?: number;
  /**
   * How many times a GET, HEAD, PUT or DELETE is tried again (default 2) when the broker could not be reached or
   * answered a retryable error or a 5xx, after 250 ms, then 500 ms, or the Retry-After it sent. Never a POST or
   * PATCH, never after a timeout or a 409 (a conflict asking again does not settle), and not when Retry-After asks
   * for more than 10 s: the error is thrown at once, its `retryAfterMs` saying when to try. 0 turns it off.
   *
   * Bun's fetch itself may send a GET once more when the connection it reused closes before the answer, so a GET
   * can reach the broker one time more than this says; it never does so for a POST or PATCH.
   */
  retries?: number;
}

/** The SDK's defaults, the same in the Python SDK and the Terraform provider's client. */
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_RETRIES = 2;
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const MAX_RETRY_AFTER_MS = 10_000;

/** Whether asking again may help: not after a timeout or a 409, nor when the broker asks to wait too long. */
function worthRetrying(error: IsletError): boolean {
  if (error.code === "timeout" || error.status === 409) return false;
  if (error.retryAfterMs !== undefined && error.retryAfterMs > MAX_RETRY_AFTER_MS) return false;
  return error.retryable || error.status >= 500;
}

/**
 * An error the broker answered: its code (`not_found`, `forbidden`, ...), status and whether retrying may help. With
 * status 0 the broker did not answer: code `unreachable` (no connection; the cause is in `cause`) or `timeout`.
 */
export class IsletError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly path: string | undefined;
  readonly requestId: string | undefined;
  /** The broker's Retry-After, when it sent one. */
  retryAfterMs: number | undefined;
  constructor(status: number, body: { code?: string; message?: string; retryable?: boolean; path?: string } | undefined, requestId?: string, options?: { cause?: unknown }) {
    super(body?.message ?? `the broker answered ${status}`, options);
    this.name = "IsletError";
    this.status = status;
    this.code = body?.code ?? "internal";
    this.retryable = body?.retryable ?? status >= 500;
    this.path = body?.path;
    this.requestId = requestId;
  }
}

type Query = Record<string, string | number | boolean | string[] | undefined>;
type Args<K extends OperationId> = (keyof Operations[K]["params"] extends never ? { params?: Operations[K]["params"] } : { params: Operations[K]["params"] }) & {
  query?: Operations[K]["query"] & Query;
  body?: Operations[K]["body"];
  signal?: AbortSignal;
};

/** What a command printed and how it ended. */
export interface RunResult {
  exitCode: number;
  signal?: string;
  timedOut?: boolean;
  stdout: string;
  stderr: string;
}

const decode = (data: string) => Buffer.from(data, "base64").toString("utf8");

export class Islet {
  readonly #url: string;
  readonly #fetch: typeof fetch;
  readonly #headers: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #retries: number;

  constructor(options: IsletOptions) {
    this.#url = options.url.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retries = options.retries ?? DEFAULT_RETRIES;
    this.#headers = { "user-agent": "islet-sdk-ts/0.1", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers };
  }

  /** The URL an operation is called at. */
  url<K extends OperationId>(operation: K, args: { params?: Record<string, string | number>; query?: Query } = {}): string {
    const op = OPERATIONS[operation];
    const path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = args.params?.[name];
      if (value === undefined) throw new TypeError(`${operation} needs ${name}`);
      return encodeURIComponent(String(value));
    });
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(args.query ?? {})) {
      if (value === undefined) continue;
      for (const each of Array.isArray(value) ? value : [value]) search.append(key, String(each));
    }
    return `${this.#url}${path}${search.size ? `?${search}` : ""}`;
  }

  /**
   * One operation, tried again as `retries` says. `read` is what the caller does with the answer while the attempt's
   * timer still runs (a JSON body); a stream's caller reads after it, so a long stream is not cut off.
   */
  async #send<K extends OperationId, R>(operation: K, args: Partial<Args<K>>, read: (response: Response) => Promise<R>): Promise<R> {
    const op = OPERATIONS[operation];
    const url = this.url(operation, args as { params?: Record<string, string | number>; query?: Query });
    const retries = IDEMPOTENT.has(op.method) ? this.#retries : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#attempt(op.method, url, args, read);
      } catch (error) {
        if (!(error instanceof IsletError) || attempt >= retries || args.signal?.aborted) throw error;
        if (!worthRetrying(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs ?? 250 * 2 ** attempt));
      }
    }
  }

  async #attempt<R>(method: string, url: string, args: { body?: unknown; signal?: AbortSignal }, read: (response: Response) => Promise<R>): Promise<R> {
    const hasBody = args.body !== undefined || ["POST", "PUT", "PATCH"].includes(method);
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), this.#timeoutMs);
    const signal = args.signal ? AbortSignal.any([args.signal, timer.signal]) : timer.signal;
    const failed = (cause: unknown): never => {
      if (args.signal?.aborted) throw cause;
      if (timer.signal.aborted) throw new IsletError(0, { code: "timeout", message: `${method} ${url} had no answer within ${this.#timeoutMs} ms`, retryable: true }, undefined, { cause });
      throw new IsletError(0, { code: "unreachable", message: `could not reach ${url}: ${cause instanceof Error ? cause.message : String(cause)}`, retryable: true }, undefined, { cause });
    };
    try {
      const response = await this.#fetch(url, {
        method,
        headers: { ...this.#headers, ...(hasBody ? { "content-type": "application/json" } : {}) },
        ...(hasBody ? { body: JSON.stringify(args.body ?? {}) } : {}),
        signal,
      }).catch(failed);
      if (!response.ok) {
        const text = await response.text().catch(failed);
        let error: { code?: string; message?: string; retryable?: boolean; path?: string } | undefined;
        try {
          error = (JSON.parse(text) as { error?: typeof error }).error;
        } catch {
          error = { message: text.slice(0, 500) || undefined };
        }
        const refused = new IsletError(response.status, error, response.headers.get("x-request-id") ?? undefined);
        const after = Number(response.headers.get("retry-after") ?? Number.NaN);
        if (after >= 0) refused.retryAfterMs = after * 1000;
        throw refused;
      }
      return await read(response).catch((cause: unknown) => (cause instanceof SyntaxError ? Promise.reject(cause) : failed(cause)));
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Calls any operation in the API by its operation id. */
  async call<K extends OperationId>(operation: K, ...rest: keyof Operations[K]["params"] extends never ? [args?: Args<K>] : [args: Args<K>]): Promise<Operations[K]["response"]> {
    const json = OPERATIONS[operation].content === "json";
    let args = (rest[0] ?? {}) as Args<K>;
    // A create, recreate, fork, pause, resume, delete or move a control plane with bounded requests (the hosted one) answers as
    // pending (202 with `pending`) is asked again until it is done: a create, recreate or fork with the requestId
    // the answer names.
    for (const until = Date.now() + PENDING_LIMIT_MS; ; ) {
      const answer = await this.#send(operation, args, async (response) => (json ? { status: response.status, body: (await response.json()) as unknown } : (await response.body?.cancel(), { status: response.status, body: undefined })));
      const pending = answer.status === 202 ? pendingOf(answer.body) : undefined;
      if (!pending) return answer.body as Operations[K]["response"];
      if (Date.now() >= until) throw new IsletError(202, { code: "backend_unavailable", message: pending.message, retryable: true });
      const body = (args as { body?: unknown }).body;
      if (pending.requestId && (body === undefined || (body && typeof body === "object"))) args = { ...args, body: { ...((body as object | undefined) ?? {}), requestId: pending.requestId } } as Args<K>;
      await new Promise((resolve) => setTimeout(resolve, pending.retryAfterSeconds * 1000));
    }
  }

  /** An operation answering newline-delimited JSON (runCommand), one value per line as it comes. */
  async *stream<K extends OperationId>(operation: K, args: Args<K>): AsyncGenerator<Operations[K]["response"]> {
    const response = await this.#send(operation, args, async (answer) => answer);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      buffered += decoder.decode(value, { stream: !done });
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) yield JSON.parse(line) as Operations[K]["response"];
      }
      if (done) break;
    }
    if (buffered.trim()) yield JSON.parse(buffered) as Operations[K]["response"];
  }

  /** Who the token belongs to. */
  me(): Promise<T.Me> {
    return this.call("me");
  }

  readonly environments = {
    /** One page; pass the answer's nextCursor as `cursor` for the next. */
    list: (query: Operations["listEnvironments"]["query"] & Query = {}) => this.call("listEnvironments", { query }),
    /** Every environment the query matches, page after page. */
    all: async function* (this: Islet, query: Operations["listEnvironments"]["query"] & Query = {}): AsyncGenerator<T.Environment> {
      let cursor: string | undefined;
      do {
        const page = await this.call("listEnvironments", { query: { ...query, ...(cursor ? { cursor } : {}) } });
        yield* page.items;
        cursor = page.nextCursor;
      } while (cursor);
    }.bind(this),
    create: (body: T.CreateEnvironmentRequest) => this.call("createEnvironment", { body }),
    get: (env: string) => this.call("getEnvironment", { params: { env } }),
    rename: (env: string, name: string) => this.call("renameEnvironment", { params: { env }, body: { name } }),
    delete: (env: string, options: { keepDisk?: boolean; keepSnapshots?: boolean } = {}) => this.call("deleteEnvironment", { params: { env }, query: options }),
    pause: (env: string, body: T.PauseRequest = {}) => this.call("pauseEnvironment", { params: { env }, body }),
    resume: (env: string) => this.call("resumeEnvironment", { params: { env }, body: {} }),
    fork: (env: string, body: T.ForkRequest) => this.call("forkEnvironment", { params: { env }, body }),
    snapshot: (env: string, body: T.SaveSnapshotRequest) => this.call("saveSnapshot", { params: { env }, body }),
    snapshots: async (env: string) => (await this.call("listSnapshots", { params: { env } })).items,
    restore: (env: string, body: T.RestoreSnapshotRequest) => this.call("restoreSnapshot", { params: { env }, body }),
    share: (env: string, body: T.ShareRequest) => this.call("share", { params: { env }, body }),
    unshare: (env: string, subject: string) => this.call("unshare", { params: { env, subject } }),
    /** Runs a command to its end and answers its output and exit. */
    run: async (env: string, command: string[] | T.RunRequest, options: { signal?: AbortSignal } = {}): Promise<RunResult> => {
      const result: RunResult = { exitCode: -1, stdout: "", stderr: "" };
      for await (const event of this.environments.runStream(env, command, options)) {
        if (event.channel === "stdout" || event.channel === "stderr") result[event.channel] += decode(event.data);
        else if (event.channel === "exit") Object.assign(result, { exitCode: event.code, ...(event.signal ? { signal: event.signal } : {}), ...(event.timedOut ? { timedOut: true } : {}) });
        else if (event.channel === "error") throw new IsletError(500, { code: event.code, message: event.message, retryable: false });
      }
      return result;
    },
    /** A command's output as it comes (stdout and stderr base64 in `data`), then its exit. */
    runStream: (env: string, command: string[] | T.RunRequest, options: { signal?: AbortSignal } = {}) =>
      this.stream("runCommand", { params: { env }, body: Array.isArray(command) ? { argv: command } : command, ...(options.signal ? { signal: options.signal } : {}) }),
    /** Polls until the environment is in one of `states`; a failed one throws, unless asked for. */
    waitFor: async (env: string, states: T.State | T.State[], options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<T.Environment> => {
      const wanted = new Set(Array.isArray(states) ? states : [states]);
      const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
      for (;;) {
        const current = await this.environments.get(env);
        if (wanted.has(current.state)) return current;
        if (current.state === "failed") throw new IsletError(409, { code: "conflict", message: `${env} failed: ${current.message ?? "no message"}`, retryable: false });
        if (Date.now() > deadline) throw new IsletError(0, { code: "timeout", message: `${env} is still ${current.state}`, retryable: true });
        await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 1000));
      }
    },
    /** Exposes a port for previews (privately unless `visibility` says otherwise). */
    preview: (env: string, port: number, visibility?: T.PortVisibility) => this.call("exposePort", { params: { env }, body: { port, ...(visibility ? { visibility } : {}) } }),
    ports: async (env: string) => (await this.call("listPorts", { params: { env } })).items,
    closePort: (env: string, port: number) => this.call("closePort", { params: { env, port } }),
    /** A share link to a port exposed to links; its URL carries its secret and is shown only now. */
    shareLink: (env: string, port: number, expiresIn?: string) => this.call("createPreviewLink", { params: { env, port }, body: expiresIn ? { expiresIn } : {} }),
  };

  readonly zones = {
    list: async (env: string) => (await this.call("listZones", { params: { env } })).items,
    release: (env: string, zone: string) => this.call("releaseZone", { params: { env, zone } }),
    requests: async () => (await this.call("listZoneRequests")).items,
  };

  readonly webhooks = {
    list: async () => (await this.call("listWebhooks")).items,
    /** The answer's `secret` signs every delivery; it is shown only now. */
    create: (body: T.WebhookRequest) => this.call("createWebhook", { body }),
    get: (webhook: string) => this.call("getWebhook", { params: { webhook } }),
    update: (webhook: string, body: T.WebhookUpdate) => this.call("updateWebhook", { params: { webhook }, body }),
    delete: (webhook: string) => this.call("deleteWebhook", { params: { webhook } }),
    test: (webhook: string) => this.call("testWebhook", { params: { webhook } }),
    rotate: (webhook: string) => this.call("rotateWebhookSecret", { params: { webhook } }),
    deliveries: async (webhook: string) => (await this.call("listWebhookDeliveries", { params: { webhook } })).items,
    redeliver: (webhook: string, delivery: string) => this.call("redeliverWebhook", { params: { webhook, delivery } }),
  };

  readonly templates = { list: async () => (await this.call("listTemplates")).items };
  readonly providers = { list: async () => (await this.call("listProviders")).items };
}

/** How long the SDK asks after a pending operation before it gives up (the control plane carries on). */
const PENDING_LIMIT_MS = 60 * 60_000;

/** A pending answer's operation (202 with `pending`), or undefined for any other answer. */
function pendingOf(body: unknown): { requestId?: string; retryAfterSeconds: number; message: string } | undefined {
  const pending = (body as { pending?: { requestId?: unknown; retryAfterSeconds?: unknown; message?: unknown } } | undefined)?.pending;
  if (!pending || typeof pending.retryAfterSeconds !== "number" || typeof pending.message !== "string") return undefined;
  return { ...(typeof pending.requestId === "string" ? { requestId: pending.requestId } : {}), retryAfterSeconds: pending.retryAfterSeconds, message: pending.message };
}
