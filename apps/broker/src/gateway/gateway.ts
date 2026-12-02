import { createHash } from "node:crypto";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { HangarError } from "@hangar/protocol";
import { addContext, context, contextFromCarrier, createLogger, currentCarrier, SpanKind, withContext, withSpan, type Logger, type Span } from "@hangar/telemetry";
import { ENV_ID } from "../broker/broker.ts";
import { gatewayMetrics, type GatewayMetrics } from "../broker/metrics.ts";
import { CHECK_AUDIENCE, CHECK_PATH, checkProof } from "../broker/gateways.ts";

export const TOKEN_COOKIE = "hangar_token";
const TOKEN_PARAM = "hangar_token";
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const CLIENT_STRIPPED = ["x-hangar-assertion", "x-hangar-user", "x-hangar-token"];

export interface GatewayOptions {
  /** Where the broker serves `/.well-known/jwks.json` and `/v1/internal/activity`. */
  brokerUrl: string;
  /** Expected `iss`: the broker's public URL. */
  issuer: string;
  /** The operator's gateway: the deployment's gateway secret, for its activity reports. */
  gatewaySecret?: string;
  /**
   * A registered gateway (`hangar gateway start --broker`): its id and its `hgw_` token. It accepts only
   * tokens minted for it (`gw` claim), answers the broker's check, and reports activity with the token.
   */
  registered?: { id: string; token: string };
  /** Route `<envId>--<runtime>.<hostSuffix>` hosts without path rewriting. */
  hostSuffix?: string | undefined;
  idleTimeoutMs?: number;
  activityIntervalMs?: number;
  fetch?: typeof fetch;
  /** Defaults to JSON lines on stderr as `hangar-gateway`. */
  logger?: Logger;
  /** Defaults to a fresh set, pushed over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set. */
  metrics?: GatewayMetrics;
}

interface Route {
  envId: string;
  runtime: string;
  /** Path and query after the route prefix. */
  rest: string;
  cookiePath: string;
}

type TokenSource = "authorization" | "header" | "query" | "cookie";

interface Verified {
  token: string;
  source: TokenSource;
  user: string;
  upstream: URL;
  expiresAt: number;
  /** The request path with `hangar_token` removed. */
  rest: string;
}

export interface Gateway {
  readonly server: Server;
  readonly metrics: GatewayMetrics;
  flushActivity(): Promise<void>;
  close(): Promise<void>;
}

function routeOf(req: IncomingMessage, hostSuffix: string | undefined): Route | undefined {
  const url = req.url ?? "/";
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (hostSuffix && host.endsWith(`.${hostSuffix.toLowerCase()}`)) {
    const label = host.slice(0, -(hostSuffix.length + 1));
    const parts = label.split("--");
    if (!label.includes(".") && parts.length === 2 && ENV_ID.test(parts[0]!) && parts[1]) {
      return { envId: parts[0]!, runtime: parts[1], rest: url, cookiePath: "/" };
    }
    return undefined;
  }
  const match = /^\/e\/([^/?]+)\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(url);
  if (!match || !ENV_ID.test(match[1]!)) return undefined;
  return { envId: match[1]!, runtime: match[2]!, rest: `${match[3] ?? "/"}${match[4] ?? ""}`, cookiePath: `/e/${match[1]}/${match[2]}/` };
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function withoutCookie(header: string | undefined, name: string): string | undefined {
  const kept = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && part.split("=")[0] !== name);
  return kept.length ? kept.join("; ") : undefined;
}

/** Token candidates in precedence order, and the request path with `hangar_token` removed. */
function findTokens(req: IncomingMessage, rest: string): { candidates: { token: string; source: TokenSource }[]; rest: string } {
  const url = new URL(rest, "http://gateway");
  const query = url.searchParams.get(TOKEN_PARAM);
  url.searchParams.delete(TOKEN_PARAM);
  const header = req.headers["x-hangar-token"];
  const found: [string | undefined, TokenSource][] = [
    [/^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1], "authorization"],
    [typeof header === "string" ? header : undefined, "header"],
    [query ?? undefined, "query"],
    [readCookie(req.headers.cookie, TOKEN_COOKIE), "cookie"],
  ];
  return {
    candidates: found.filter((c): c is [string, TokenSource] => !!c[0]).map(([token, source]) => ({ token, source })),
    rest: `${url.pathname}${url.search}`,
  };
}

function upstreamHeaders(req: IncomingMessage, verified: Verified, target: URL, upgrade: boolean): IncomingHttpHeaders {
  const headers: IncomingHttpHeaders = { ...req.headers };
  // The app sees the gateway's span as its parent (or the client's context when the gateway does not trace).
  Object.assign(headers, currentCarrier());
  for (const name of CLIENT_STRIPPED) delete headers[name];
  if (!upgrade) for (const name of HOP_BY_HOP) delete headers[name];
  if (verified.source === "authorization") delete headers.authorization;
  const cookie = withoutCookie(req.headers.cookie, TOKEN_COOKIE);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;
  headers.host = target.host;
  headers["x-forwarded-host"] = req.headers.host;
  headers["x-forwarded-proto"] = forwardedProto(req);
  headers["x-forwarded-for"] = [req.headers["x-forwarded-for"], req.socket.remoteAddress].filter(Boolean).join(", ");
  headers["x-hangar-assertion"] = verified.token;
  headers["x-hangar-user"] = verified.user;
  return headers;
}

function forwardedProto(req: IncomingMessage): string {
  const header = req.headers["x-forwarded-proto"];
  if (typeof header === "string" && header) return header.split(",")[0]!.trim();
  return (req.socket as TLSSocket).encrypted ? "https" : "http";
}

function targetUrl(upstream: URL, rest: string): URL {
  const target = new URL(upstream);
  target.protocol = upstream.protocol === "wss:" || upstream.protocol === "https:" ? "https:" : "http:";
  const restUrl = new URL(rest, "http://gateway");
  target.pathname = `${upstream.pathname.replace(/\/$/, "")}${restUrl.pathname}`;
  target.search = restUrl.search;
  return target;
}

const send = (url: URL) => (url.protocol === "https:" ? httpsRequest : httpRequest);

/**
 * Marks responses the gateway wrote itself, so clients can tell "renew the Hangar token" (401
 * `token-rejected`) and "wake the environment" (502 `upstream-unavailable`) from the app's own errors.
 */
export const GATEWAY_HEADER = "x-hangar-gateway";
export type GatewayVerdict = "token-rejected" | "upstream-unavailable";

const verdictOf = (error: HangarError): GatewayVerdict | undefined =>
  error.code === "unauthorized" ? "token-rejected" : error.code === "backend_unavailable" ? "upstream-unavailable" : undefined;

function gatewayHeaders(req: IncomingMessage, error: HangarError): { status: number; headers: Record<string, string> } {
  const verdict = verdictOf(error);
  const origin = req.headers.origin;
  return {
    status: verdict === "upstream-unavailable" ? 502 : error.httpStatus,
    headers: {
      "content-type": "application/json",
      ...(verdict ? { [GATEWAY_HEADER]: verdict } : {}),
      // Readable from browser apps on other origins; the body is only the gateway's own error.
      "access-control-allow-origin": origin ?? "*",
      ...(origin ? { "access-control-allow-credentials": "true", vary: "Origin" } : {}),
      "access-control-expose-headers": "X-Hangar-Gateway",
    },
  };
}

function errorResponse(req: IncomingMessage, res: ServerResponse, error: HangarError): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const { status, headers } = gatewayHeaders(req, error);
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error: error.toBody() }));
}

function socketError(req: IncomingMessage, socket: Duplex, error: HangarError): void {
  const body = JSON.stringify({ error: error.toBody() });
  const { status, headers } = gatewayHeaders(req, error);
  const lines = Object.entries({ ...headers, "content-length": String(Buffer.byteLength(body)), connection: "close" }).map(([k, v]) => `${k}: ${v}`);
  socket.end(`HTTP/1.1 ${status} ${error.code}\r\n${lines.join("\r\n")}\r\n\r\n${body}`);
}

/** A stateless reverse proxy for environment runtimes, authorized by the broker's short-lived JWTs. */
export function createGateway(options: GatewayOptions): Gateway {
  const brokerUrl = options.brokerUrl.replace(/\/$/, "");
  const jwks = createRemoteJWKSet(new URL(`${brokerUrl}/.well-known/jwks.json`));
  const idleTimeoutMs = options.idleTimeoutMs ?? 60 * 60_000;
  const fetchImpl = options.fetch ?? fetch;
  const active = new Set<string>();
  const tunnels = new Set<Duplex>();
  const logger = options.logger ?? createLogger({ service: "hangar-gateway" });
  const metrics = options.metrics ?? gatewayMetrics();

  /** What happened to one request, for its span and metrics: `ok`, a verdict or an error code. */
  interface Call {
    span: Span;
    outcome: string;
  }

  /**
   * A server span for one proxied request or upgrade, under the client's traceparent; it ends when `fn`
   * settles, and its duration goes to hangar_gateway_request_duration_seconds by kind and outcome.
   */
  const traced = (req: IncomingMessage, kind: "http" | "websocket", fn: (call: Call) => Promise<void>) => {
    const header = (name: string) => (typeof req.headers[name] === "string" ? (req.headers[name] as string) : undefined);
    // Only the traceparent: a client's tracestate is data it chose, and never travels on.
    const traceparent = header("traceparent");
    const caller = contextFromCarrier(traceparent ? { traceparent } : undefined);
    const started = performance.now();
    return context.with(caller, () =>
      withContext({}, () =>
        withSpan(`gateway ${kind}`, { kind: SpanKind.SERVER, attributes: { "hangar.gateway.kind": kind } }, async (span) => {
          const call: Call = { span, outcome: "ok" };
          await fn(call);
          metrics.requestDuration.record((performance.now() - started) / 1000, { kind, outcome: call.outcome });
        }),
      ),
    );
  };

  /** The verdict on the span, and a log line saying what the client should do next. */
  const refused = (call: Call, route: Route | undefined, error: HangarError) => {
    const verdict = verdictOf(error);
    const span = call.span;
    call.outcome = verdict ?? error.code;
    span.setAttribute("error.type", verdict ?? error.code);
    if (verdict === "upstream-unavailable") logger.warn("Gateway could not reach the environment's runtime; the client should start the environment and connect again", { runtime: route?.runtime, error });
    else if (verdict === "token-rejected") logger.info("Gateway rejected a token; the client should connect again for a fresh one", { runtime: route?.runtime, error });
  };

  /** Ids once a route is known and its token verified: logs and spans then say which environment, and whose (as a pseudonym). */
  const identify = (span: Span, route: Route, user?: string) => {
    span.setAttribute("hangar.runtime", route.runtime);
    addContext({ env_id: route.envId, ...(user ? { user_id: user } : {}) });
  };

  const verifyOne = async (token: string, route: Route) => {
    const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer, audience: route.envId, algorithms: ["ES256"] });
    // A token minted for one gateway opens nothing on another: a registered gateway's owner holds its tokens.
    if ((payload.gw ?? undefined) !== options.registered?.id) throw new Error(payload.gw ? "token is for another gateway" : "token is for the broker's gateway");
    if (payload.runtime !== route.runtime) throw new Error(`token is for runtime ${String(payload.runtime)}`);
    if (typeof payload.upstream !== "string" || typeof payload.sub !== "string") throw new Error("token lacks upstream or sub");
    const upstream = new URL(payload.upstream);
    if (!["ws:", "wss:", "http:", "https:"].includes(upstream.protocol)) throw new Error(`unsupported upstream ${upstream.protocol}`);
    return { user: payload.sub, upstream, expiresAt: (payload.exp ?? 0) * 1000 };
  };

  /**
   * The first candidate that verifies wins, so an app's own `Authorization` header does not shadow
   * an `X-Hangar-Token`, query or cookie token; it is then passed upstream untouched.
   */
  const verify = async (req: IncomingMessage, route: Route): Promise<Verified> => {
    const { candidates, rest } = findTokens(req, route.rest);
    if (!candidates.length) throw new HangarError("unauthorized", "missing token");
    let firstError: unknown;
    for (const candidate of candidates) {
      try {
        return { ...candidate, rest, ...(await verifyOne(candidate.token, route)) };
      } catch (error) {
        firstError ??= error;
      }
    }
    throw new HangarError("unauthorized", `invalid token: ${firstError instanceof Error ? firstError.message : String(firstError)}`);
  };

  /** The broker's signed round trip: its token for this gateway, answered with the nonce keyed by this gateway's own token. */
  const answerCheck = async (req: IncomingMessage, res: ServerResponse) => {
    const registered = options.registered;
    const reply = (status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (!registered) return reply(404, { error: { code: "not_found", message: "this is the broker's own gateway; it is never checked" } });
    try {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer, audience: CHECK_AUDIENCE, algorithms: ["ES256"] });
      if (payload.gw !== registered.id || typeof payload.nonce !== "string") throw new Error("the check is for another gateway");
      reply(200, { gateway: registered.id, proof: checkProof(createHash("sha256").update(registered.token).digest("hex"), payload.nonce) });
    } catch (error) {
      logger.warn("Refused a check that the broker did not sign for this gateway", { error });
      reply(401, { error: { code: "unauthorized", message: "not a check the broker signed for this gateway" } });
    }
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    if (req.url === CHECK_PATH && !routeOf(req, options.hostSuffix)) return answerCheck(req, res);
    if (req.url === "/healthz" && !routeOf(req, options.hostSuffix)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return Promise.resolve();
    }
    return traced(req, "http", (call) => proxyRequest(req, res, call));
  };

  // The span and the latency end when the upstream answers (or fails), not when a long response body ends.
  const proxyRequest = async (req: IncomingMessage, res: ServerResponse, call: Call) => {
    const span = call.span;
    let answered: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      answered = resolve;
      res.once("close", resolve);
    });
    const route = routeOf(req, options.hostSuffix);
    if (!route) {
      call.outcome = "not_found";
      errorResponse(req, res, new HangarError("not_found", "no such route"));
      return;
    }
    // Browsers send preflights without credentials, so the gateway answers them; the real request still needs a token.
    if (req.method === "OPTIONS" && req.headers.origin && req.headers["access-control-request-method"]) {
      res.writeHead(204, {
        "access-control-allow-origin": req.headers.origin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      res.end();
      return;
    }
    identify(span, route);
    let verified: Verified;
    try {
      verified = await verify(req, route);
    } catch (error) {
      refused(call, route, HangarError.wrap(error));
      errorResponse(req, res, HangarError.wrap(error));
      return;
    }
    identify(span, route, verified.user);
    active.add(route.envId);
    const target = targetUrl(verified.upstream, verified.rest);
    const upstreamReq = send(target)(target, { method: req.method, headers: upstreamHeaders(req, verified, target, false) }, (upstreamRes) => {
      span.setAttribute("http.response.status_code", upstreamRes.statusCode ?? 502);
      answered();
      const headers = { ...upstreamRes.headers };
      if (verified.source === "query") {
        const maxAge = Math.max(0, Math.floor((verified.expiresAt - Date.now()) / 1000));
        const secure = forwardedProto(req) === "https" ? "; Secure" : "";
        const cookie = `${TOKEN_COOKIE}=${verified.token}; Path=${route.cookiePath}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
        headers["set-cookie"] = [...(headers["set-cookie"] ?? []), cookie];
      }
      res.writeHead(upstreamRes.statusCode ?? 502, headers);
      upstreamRes.on("data", (chunk: Buffer) => metrics.bytes.add(chunk.length, { direction: "to_client" }));
      upstreamRes.pipe(res);
    });
    upstreamReq.on("error", (error) => {
      const failure = new HangarError("backend_unavailable", `upstream unreachable: ${error.message}`);
      refused(call, route, failure);
      errorResponse(req, res, failure);
      answered();
    });
    req.on("data", (chunk: Buffer) => metrics.bytes.add(chunk.length, { direction: "to_environment" }));
    req.pipe(upstreamReq);
    await done;
  };

  /** How long an upgrade may take to reach the runtime before its span gives up (the tunnel itself is not cut). */
  const UPGRADE_SPAN_MS = 30_000;

  // The upgrade's span covers verifying the token and reaching the runtime: it ends once the tunnel is up or refused.
  // It also settles when the client goes away or after a timeout, so no span or closure outlives the attempt.
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) =>
    traced(
      req,
      "websocket",
      (call) =>
        new Promise<void>((resolve) => {
          let settled = false;
          const settle = (outcome?: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (outcome) call.outcome = outcome;
            resolve();
          };
          const timer = setTimeout(() => settle("timeout"), UPGRADE_SPAN_MS);
          timer.unref();
          socket.once("close", () => settle(call.outcome === "ok" ? "client-closed" : undefined));
          void upgrade(req, socket, head, call, () => settle());
        }),
    );

  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer, call: Call, settled: () => void) => {
    const span = call.span;
    socket.on("error", () => socket.destroy());
    const route = routeOf(req, options.hostSuffix);
    if (!route) return ((call.outcome = "not_found"), socketError(req, socket, new HangarError("not_found", "no such route")), settled());
    identify(span, route);
    let verified: Verified;
    try {
      verified = await verify(req, route);
    } catch (error) {
      refused(call, route, HangarError.wrap(error));
      return (socketError(req, socket, HangarError.wrap(error)), settled());
    }
    identify(span, route, verified.user);
    active.add(route.envId);
    const target = targetUrl(verified.upstream, verified.rest);
    const upstreamReq = send(target)(target, { method: req.method, headers: upstreamHeaders(req, verified, target, true) });
    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 101 ${upstreamRes.statusMessage ?? "Switching Protocols"}`];
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) lines.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      const close = () => {
        socket.destroy();
        upstreamSocket.destroy();
      };
      tunnels.add(socket);
      metrics.websockets.add(1);
      upstreamSocket.on("error", close).on("close", close);
      socket.on("close", () => (tunnels.delete(socket) && metrics.websockets.add(-1), close()));
      socket.on("data", (chunk: Buffer) => (active.add(route.envId), metrics.bytes.add(chunk.length, { direction: "to_environment" })));
      upstreamSocket.on("data", (chunk: Buffer) => (active.add(route.envId), metrics.bytes.add(chunk.length, { direction: "to_client" })));
      (socket as Socket).setTimeout(idleTimeoutMs, close);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      span.setAttribute("http.response.status_code", 101);
      settled();
    });
    upstreamReq.on("response", (upstreamRes) => {
      const lines = [`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage ?? ""}`];
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) lines.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      upstreamRes.pipe(socket);
      span.setAttribute("http.response.status_code", upstreamRes.statusCode ?? 502);
      call.outcome = "not_upgraded";
      settled();
    });
    upstreamReq.on("error", (error) => {
      const failure = new HangarError("backend_unavailable", `upstream unreachable: ${error.message}`);
      refused(call, route, failure);
      socketError(req, socket, failure);
      settled();
    });
    upstreamReq.end();
  };

  const flushActivity = async () => {
    if (!active.size) return;
    const envIds = [...active];
    active.clear();
    try {
      const response = await fetchImpl(`${brokerUrl}/v1/internal/activity`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.registered?.token ?? options.gatewaySecret ?? ""}` },
        body: JSON.stringify({ envIds }),
      });
      if (!response.ok) throw new Error(`broker returned ${response.status}`);
    } catch (error) {
      for (const envId of envIds) active.add(envId);
      logger.warn("Reporting activity to the broker failed; the next flush tries again", { error });
    }
  };

  const server = createServer((req, res) => void onRequest(req, res));
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => void onUpgrade(req, socket, head));
  const timer = setInterval(() => void flushActivity(), options.activityIntervalMs ?? 30_000);
  timer.unref();

  return {
    server,
    metrics,
    flushActivity,
    async close() {
      clearInterval(timer);
      await flushActivity();
      server.closeAllConnections();
      for (const socket of tunnels) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await metrics.metrics.shutdown().catch(() => undefined);
    },
  };
}
