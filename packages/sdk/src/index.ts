import { OPERATIONS, type OperationId, type Operations } from "./generated.ts";
import type * as T from "./generated.ts";

export * from "./generated.ts";
export * from "./webhooks.ts";

/**
 * A client for the Hangar API. Every operation in the OpenAPI document is `call(operationId, ...)`, typed from the
 * generated code; the namespaces (`environments`, `webhooks`, ...) are the common ones by name.
 *
 *   const hangar = new Hangar({ url: "https://hangar.example.com", token: process.env.HANGAR_TOKEN });
 *   const env = await hangar.environments.create({ name: "ci-42", template: "default" });
 *   await hangar.environments.waitFor(env.envId, "ready");
 *   const { exitCode, stdout } = await hangar.environments.run(env.envId, ["make", "test"]);
 */

export interface HangarOptions {
  /** The broker's URL (what `hangar login` was given). */
  url: string;
  /** An API token (`hangar token create`), or any bearer token the broker takes. */
  token?: string;
  /** For tests, or a runtime without a global fetch. */
  fetch?: typeof fetch;
  /** Sent with every request. */
  headers?: Record<string, string>;
}

/** An error the broker answered: its code (`not_found`, `forbidden`, ...), status and whether retrying may help. */
export class HangarError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly path: string | undefined;
  readonly requestId: string | undefined;
  constructor(status: number, body: { code?: string; message?: string; retryable?: boolean; path?: string } | undefined, requestId?: string) {
    super(body?.message ?? `the broker answered ${status}`);
    this.name = "HangarError";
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

export class Hangar {
  readonly #url: string;
  readonly #fetch: typeof fetch;
  readonly #headers: Record<string, string>;

  constructor(options: HangarOptions) {
    this.#url = options.url.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
    this.#headers = { "user-agent": "hangar-sdk-ts/0.1", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers };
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

  async #send<K extends OperationId>(operation: K, args: Partial<Args<K>>): Promise<Response> {
    const op = OPERATIONS[operation];
    const hasBody = args.body !== undefined || ["POST", "PUT", "PATCH"].includes(op.method);
    const response = await this.#fetch(this.url(operation, args as { params?: Record<string, string | number>; query?: Query }), {
      method: op.method,
      headers: { ...this.#headers, ...(hasBody ? { "content-type": "application/json" } : {}) },
      ...(hasBody ? { body: JSON.stringify(args.body ?? {}) } : {}),
      ...(args.signal ? { signal: args.signal } : {}),
    });
    if (!response.ok) {
      const text = await response.text();
      let error: { code?: string; message?: string; retryable?: boolean; path?: string } | undefined;
      try {
        error = (JSON.parse(text) as { error?: typeof error }).error;
      } catch {
        error = { message: text.slice(0, 500) || undefined };
      }
      throw new HangarError(response.status, error, response.headers.get("x-request-id") ?? undefined);
    }
    return response;
  }

  /** Calls any operation in the API by its operation id. */
  async call<K extends OperationId>(operation: K, ...rest: keyof Operations[K]["params"] extends never ? [args?: Args<K>] : [args: Args<K>]): Promise<Operations[K]["response"]> {
    const response = await this.#send(operation, rest[0] ?? {});
    if (OPERATIONS[operation].content !== "json") return undefined as Operations[K]["response"];
    return (await response.json()) as Operations[K]["response"];
  }

  /** An operation answering newline-delimited JSON (runCommand), one value per line as it comes. */
  async *stream<K extends OperationId>(operation: K, args: Args<K>): AsyncGenerator<Operations[K]["response"]> {
    const response = await this.#send(operation, args);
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
    all: async function* (this: Hangar, query: Operations["listEnvironments"]["query"] & Query = {}): AsyncGenerator<T.Environment> {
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
        else if (event.channel === "error") throw new HangarError(500, { code: event.code, message: event.message, retryable: false });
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
        if (current.state === "failed") throw new HangarError(409, { code: "conflict", message: `${env} failed: ${current.message ?? "no message"}`, retryable: false });
        if (Date.now() > deadline) throw new HangarError(408, { code: "conflict", message: `${env} is still ${current.state}`, retryable: true });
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
