import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { text } from "node:stream/consumers";
import { HangarError } from "@hangar/protocol";
import type { Authenticator, Principal } from "./auth.ts";
import type { Broker } from "./broker.ts";

export interface HttpOptions {
  authenticate: Authenticator;
  /** How often the events stream polls the provider. */
  eventPollMs?: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await text(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HangarError("invalid_spec", "request body is not JSON");
  }
}

function secretMatches(header: string | undefined, secret: string): boolean {
  const presented = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(secret);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

const ENV_ROUTE = /^\/v1\/environments\/([^/:]+)(?::(start|stop|connect)|\/(events))?$/;
const CREDENTIAL_ROUTE = /^\/v1\/me\/credentials\/([^/]+)$/;

/** Thin HTTP mapping of the Hangar API onto `Broker` methods. */
export function createBrokerHandler(broker: Broker, options: HttpOptions) {
  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://broker");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/.well-known/hangar") return sendJson(res, 200, broker.wellKnown());
    if (method === "GET" && path === "/.well-known/jwks.json") return sendJson(res, 200, broker.signer.jwks);
    if (method === "GET" && path === "/healthz") return sendJson(res, 200, { ok: true });
    if (method === "POST" && path === "/v1/internal/activity") {
      if (!secretMatches(req.headers.authorization, broker.config.gatewaySecret)) throw new HangarError("unauthorized", "invalid gateway secret");
      const body = (await readJson(req)) as { envIds?: unknown };
      const envIds = Array.isArray(body.envIds) ? body.envIds.filter((id): id is string => typeof id === "string") : [];
      broker.recordActivity(envIds);
      return sendJson(res, 200, { ok: true });
    }

    const user: Principal = await options.authenticate(req.headers.authorization);
    if (method === "POST" && path === "/v1/hello") return sendJson(res, 200, broker.hello(user, await readJson(req)));
    if (method === "GET" && path === "/v1/templates") return sendJson(res, 200, { items: broker.listTemplates() });
    if (path === "/v1/environments") {
      if (method === "POST") return sendJson(res, 202, await broker.create(user, await readJson(req)));
      if (method === "GET") return sendJson(res, 200, { items: await broker.list(user, url.searchParams.get("all") === "1") });
    }
    if (path === "/v1/me/overrides") {
      if (method === "GET") return sendJson(res, 200, broker.getOverrides(user));
      if (method === "PUT") return sendJson(res, 200, broker.putOverrides(user, await readJson(req)));
      if (method === "DELETE") return (broker.deleteOverrides(user), sendJson(res, 200, {}));
    }
    if (method === "GET" && path === "/v1/me/credentials") return sendJson(res, 200, { items: broker.credentialNames(user).map((name) => ({ name })) });
    const credential = CREDENTIAL_ROUTE.exec(path);
    if (credential) {
      const name = decodeURIComponent(credential[1]!);
      if (method === "PUT") return (broker.putCredential(user, name, await readJson(req)), sendJson(res, 200, { name }));
      if (method === "DELETE") return (broker.deleteCredential(user, name), sendJson(res, 200, { name }));
    }

    const env = ENV_ROUTE.exec(path);
    if (env) {
      const envId = decodeURIComponent(env[1]!);
      const [, , action, events] = env;
      if (method === "POST" && action === "start") return sendJson(res, 202, await broker.start(user, envId));
      if (method === "POST" && action === "stop") return sendJson(res, 202, await broker.stop(user, envId));
      if (method === "POST" && action === "connect") return sendJson(res, 200, await broker.connect(user, envId));
      if (method === "GET" && events) return streamEvents(broker, user, envId, req, res, options.eventPollMs);
      if (method === "GET" && !action) return sendJson(res, 200, await broker.get(user, envId));
      if (method === "DELETE" && !action) {
        const keepDisk = ["1", "true"].includes(url.searchParams.get("keepDisk") ?? "");
        return sendJson(res, 200, await broker.delete(user, envId, keepDisk));
      }
    }
    throw new HangarError("not_found", `no route ${method} ${path}`);
  };

  const origins = broker.config.corsOrigins;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Harnesses running in a browser call the broker cross-origin. Auth is a bearer token, never a cookie.
    const origin = req.headers.origin;
    if (origin && (origins.includes("*") || origins.includes(origin))) {
      res.setHeader("access-control-allow-origin", origins.includes("*") ? "*" : origin);
      res.setHeader("vary", "origin");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
          "access-control-allow-headers": "authorization, content-type",
          "access-control-max-age": "600",
        });
        res.end();
        return;
      }
    }
    try {
      await route(req, res);
    } catch (cause) {
      const error = HangarError.wrap(cause);
      if (res.headersSent) res.end();
      else sendJson(res, error.httpStatus, { error: error.toBody() });
    }
  };
}

async function streamEvents(broker: Broker, user: Principal, envId: string, req: IncomingMessage, res: ServerResponse, pollMs?: number) {
  await broker.get(user, envId);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const abort = new AbortController();
  req.on("close", () => abort.abort());
  res.on("close", () => abort.abort());
  await broker.watch(user, envId, (environment) => res.write(`event: status\ndata: ${JSON.stringify(environment)}\n\n`), abort.signal, pollMs);
  res.end();
}

export function listen(server: Server, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

export function createBrokerServer(broker: Broker, options: HttpOptions): Server {
  const handler = createBrokerHandler(broker, options);
  return createServer((req, res) => void handler(req, res));
}
