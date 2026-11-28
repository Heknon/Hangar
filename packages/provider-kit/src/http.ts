import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { text } from "node:stream/consumers";
import { HangarError, type Status } from "@hangar/protocol";
import { context, contextFromCarrier, initTracing } from "@hangar/telemetry";
import { dispatch, isErrorResponse, type Provider } from "./provider.ts";

export interface HttpProviderOptions {
  /** Bearer token callers must present. Required unless `insecure` is set. */
  token?: string;
  insecure?: boolean;
  /** How often the events stream polls status. */
  eventPollMs?: number;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const presented = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** POST /v1/<verb> with the CLI's request bodies, plus GET /v1/events?envId= as server-sent events. */
export function createProviderHandler(provider: Provider, options: HttpProviderOptions = {}) {
  if (!options.token && !options.insecure) throw new Error("an HTTP provider needs a token (or insecure: true for tests)");
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://provider");
    if (options.token && !tokenMatches(req.headers.authorization, options.token)) {
      sendJson(res, 401, { error: new HangarError("unauthorized", "missing or invalid bearer token").toBody() });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/events") {
      streamEvents(provider, url.searchParams.get("envId") ?? "", req, res, options.eventPollMs ?? 1000);
      return;
    }
    const match = /^\/v1\/([a-z]+)$/.exec(url.pathname);
    if (req.method !== "POST" || !match) {
      sendJson(res, 404, { error: new HangarError("not_found", `no route ${req.method} ${url.pathname}`).toBody() });
      return;
    }
    let body: unknown;
    try {
      const raw = await text(req);
      body = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { error: new HangarError("invalid_spec", "request body is not JSON").toBody() });
      return;
    }
    const header = (name: string) => (typeof req.headers[name] === "string" ? (req.headers[name] as string) : undefined);
    // Only the traceparent: a client's tracestate is data it chose, and never travels on.
    const traceparent = header("traceparent");
    const caller = contextFromCarrier(traceparent ? { traceparent } : undefined);
    const response = await context.with(caller, () => dispatch(provider, match[1]!, body));
    sendJson(res, isErrorResponse(response) ? HangarError.from(response.error).httpStatus : 200, response);
  };
}

function streamEvents(provider: Provider, envId: string, req: IncomingMessage, res: ServerResponse, pollMs: number): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  let last = "";
  let closed = false;
  const tick = async () => {
    if (closed) return;
    const response = await dispatch(provider, "status", { envId });
    const payload = JSON.stringify(response);
    if (payload !== last) {
      last = payload;
      res.write(`event: ${isErrorResponse(response) ? "error" : "status"}\ndata: ${payload}\n\n`);
    }
    const state = isErrorResponse(response) ? undefined : (response as Status).state;
    if (isErrorResponse(response) || state === "deleted") {
      res.end();
      closed = true;
      return;
    }
    setTimeout(tick, pollMs).unref();
  };
  req.on("close", () => {
    closed = true;
  });
  void tick();
}

/** How long a served provider spends sending its last spans when it closes or is told to stop. */
const SERVE_FLUSH_MS = 1000;

/**
 * Serves a provider over HTTP. It exports spans when OTEL_EXPORTER_OTLP_ENDPOINT is set, like the CLI
 * transport, and records nothing for a call that arrives without trace context. On SIGTERM it sends
 * what it has (for at most a second) and closes. Closing shuts down only the tracing it started.
 */
export async function serveProvider(provider: Provider, port: number, options: HttpProviderOptions = {}, host = "127.0.0.1"): Promise<Server> {
  const tracing = await initTracing({ service: `hangar-provider-${provider.name}`, rootSampled: false });
  const handler = createProviderHandler(provider, options);
  const server = createServer((req, res) => void handler(req, res));
  const onTerm = () => {
    void tracing.flush(SERVE_FLUSH_MS).finally(() => {
      server.close();
      process.exit(0);
    });
  };
  if (tracing.enabled) process.once("SIGTERM", onTerm);
  server.once("close", () => {
    process.off("SIGTERM", onTerm);
    void tracing.shutdown(SERVE_FLUSH_MS);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
