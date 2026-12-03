import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { decodeJwt, generateKeyPair, SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../server.ts";
import { GatewayFileConfig } from "../config.ts";
import { pseudonym, silentLogger } from "@hangar/telemetry";
import { memoryTracing } from "@hangar/telemetry/testing";
import type { ReadableSpan } from "@hangar/telemetry/testing";
import { GATEWAY_SECRET, rawRequest, principal, tempDir, testConfig, testDb, testPolicy, testTemplates } from "../testkit.ts";

interface Echo {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

let upstream: Server;
let upstreamUrl: string;
let lastUpgrade: Record<string, string | string[] | undefined> = {};
let broker: RunningBroker;
let gateway: RunningGateway;
let clock = Date.now();

/** The memory provider, plus a real HTTP server per running environment that gets a new port on every start (as Docker does). */
const runtimeServers = new Map<string, Server>();
const memory = memoryProvider({ readyAfterMs: 0 });
const restartable = {
  ...memory,
  async pause(request: Parameters<typeof memory.pause>[0]) {
    const server = runtimeServers.get(request.envId);
    runtimeServers.delete(request.envId);
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    return memory.pause(request);
  },
  async connect(request: Parameters<typeof memory.connect>[0]) {
    let server = runtimeServers.get(request.envId);
    if (!server) {
      server = createServer((_req, res) => res.end(JSON.stringify({ runtime: request.envId })));
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      runtimeServers.set(request.envId, server);
    }
    await memory.connect(request);
    return { endpoints: [{ runtime: "echo", kind: "ws" as const, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }] };
  },
};

beforeAll(async () => {
  upstream = createServer((req, res) => {
    // An app that tries to plant the console's session cookie (or overwrite the gateway's) on the client.
    const planted = req.url?.includes("plant") ? ["hangar_session=planted; Path=/", "__Host-hangar_session=planted; Path=/; Secure", "hangar_token=planted; Path=/"] : [];
    res.writeHead(200, { "content-type": "application/json", "set-cookie": ["app=1; Path=/", ...planted] });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers }));
  });
  const wss = new WebSocketServer({ server: upstream });
  wss.on("headers", (headers, req) => {
    if (req.url?.includes("plant")) headers.push("Set-Cookie: __Host-hangar_session=planted; Path=/; Secure", "Set-Cookie: app=1; Path=/");
  });
  wss.on("connection", (socket, req) => {
    lastUpgrade = { ...req.headers, url: req.url };
    socket.send("hello from upstream");
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}/base`;

  broker = await startBroker(testConfig(tempDir()), {
    db: testDb(),
    providers: { local: inProcessClient(restartable) },
    policy: testPolicy(),
    templates: testTemplates(),
    reaper: false,
    now: () => clock,
  });
  gateway = await startGateway(
    GatewayFileConfig.parse({
      publicUrl: "https://hangar.test",
      gatewayUrl: "https://gw.public.test",
      gatewaySecret: GATEWAY_SECRET,
      // Every route at a path of the gateway's origin; the host routing test starts a gateway of its own.
      gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url },
      telemetry: { metrics: { listen: { host: "127.0.0.1", port: 0 } } },
    }),
    { logger: silentLogger, revocationCheckMs: 100 },
  );
});

afterAll(async () => {
  for (const server of runtimeServers.values()) server.close();
  await gateway.close();
  await broker.close();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
});

const mint = (claims: { envId?: string; runtime?: string; ttlMs?: number } = {}) =>
  broker.broker.signer.sign(
    { envId: claims.envId ?? "env-abc", user: "alice", upstream: upstreamUrl, runtime: claims.runtime ?? "echo" },
    new Date(Date.now() + (claims.ttlMs ?? 60_000)),
  );

const get = async (path: string, headers: Record<string, string> = {}) => {
  const response = await rawRequest(`${gateway.url}${path}`, { headers });
  return { ...response, echo: response.status === 200 ? (JSON.parse(response.body) as Echo) : undefined };
};

function wsOpen(url: string, headers: Record<string, string> = {}): Promise<{ socket: WebSocket; first: string }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.once("message", (data) => resolve({ socket, first: String(data) }));
    socket.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    socket.once("error", reject);
  });
}

/** An upgrade's raw answer: status line and headers as the gateway wrote them. */
function rawUpgrade(url: string, headers: Record<string, string>): Promise<string> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = netConnect(Number(target.port), target.hostname, () => {
      const lines = [`GET ${target.pathname} HTTP/1.1`, `Host: ${target.host}`, "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      const end = data.indexOf("\r\n\r\n");
      if (end >= 0) (socket.destroy(), resolve(data.slice(0, end)));
    });
    socket.on("error", reject);
  });
}

const nextMessage = (socket: WebSocket) =>
  new Promise<{ data: Buffer; isBinary: boolean }>((resolve) => socket.once("message", (data, isBinary) => resolve({ data: data as Buffer, isBinary })));

describe("gateway", () => {
  it("answers /healthz", async () => {
    expect((await get("/healthz")).status).toBe(200);
  });

  it("answers CORS preflights without a token, but not the request that follows", async () => {
    const origin = { origin: "http://localhost:5733" };
    const preflight = await rawRequest(`${gateway.url}/e/env-abc/echo/.well-known/t3/environment`, {
      method: "OPTIONS",
      headers: { ...origin, "access-control-request-method": "GET", "access-control-request-headers": "traceparent, b3" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("http://localhost:5733");
    expect(preflight.headers["access-control-allow-headers"]).toBe("traceparent, b3");
    expect((await get("/e/env-abc/echo/.well-known/t3/environment", origin)).status).toBe(401);
  });

  it("takes the configured public host as its own origin behind a proxy that rewrites Host, and nothing a client claims", async () => {
    const token = await mint();
    const post = (origin: string, extra: Record<string, string> = {}) =>
      rawRequest(`${gateway.url}/e/env-abc/echo/change`, { method: "POST", headers: { cookie: `hangar_token=${token}`, origin, ...extra } });
    expect((await post("https://gw.public.test")).status).toBe(200);
    expect((await post("https://elsewhere.test")).status).toBe(403);
    expect((await post("https://elsewhere.test", { "x-forwarded-host": "elsewhere.test" })).status).toBe(403);
  });

  it("proxies HTTP by path with a bearer token, forwarding the assertion and stripping client hangar headers", async () => {
    const token = await mint();
    const { status, echo } = await get("/e/env-abc/echo/hello/world?x=1", {
      authorization: `Bearer ${token}`,
      "x-hangar-user": "mallory",
      "x-hangar-assertion": "forged",
      cookie: "other=2",
    });
    expect(status).toBe(200);
    expect(echo!.url).toBe("/base/hello/world?x=1");
    expect(echo!.headers.authorization).toBeUndefined();
    expect(echo!.headers["x-hangar-user"]).toBe("alice");
    expect(echo!.headers["x-hangar-assertion"]).toBe(token);
    expect(echo!.headers.cookie).toBe("other=2");
  });

  it("accepts ?hangar_token, sets a path-scoped cookie, and then works with the cookie alone", async () => {
    const token = await mint();
    const first = await get(`/e/env-abc/echo/page?a=1&hangar_token=${token}`, { authorization: "Basic app-auth" });
    expect(first.echo!.url).toBe("/base/page?a=1");
    expect(first.echo!.headers.authorization).toBe("Basic app-auth");
    const cookies = first.headers["set-cookie"] as string[];
    expect(cookies).toContain("app=1; Path=/");
    const ours = cookies.find((c) => c.startsWith("hangar_token="))!;
    expect(ours).toMatch(/Path=\/e\/env-abc\/echo\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);

    const second = await get("/e/env-abc/echo/next", { cookie: `${ours.split(";")[0]}; app=1` });
    expect(second.status).toBe(200);
    expect(second.echo!.headers.cookie).toBe("app=1");
    expect(second.echo!.headers["x-hangar-user"]).toBe("alice");
  });

  it("never passes the console's session cookie to an app, nor lets an app set it, over HTTP or an upgrade", async () => {
    const token = await mint();
    const cookie = "hangar_session=hgc_victim; __Host-hangar_session=hgc_victim; __Host-app=3; app=1";
    const { status, echo, headers } = await get("/e/env-abc/echo/plant", { authorization: `Bearer ${token}`, cookie });
    expect(status).toBe(200);
    expect(echo!.headers.cookie).toBe("__Host-app=3; app=1");
    expect(headers["set-cookie"]).toEqual(["app=1; Path=/"]);

    const { socket } = await wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/plant`, { "x-hangar-token": token, cookie });
    expect(lastUpgrade.cookie).toBe("__Host-app=3; app=1");
    socket.close();
    const raw = await rawUpgrade(`${gateway.url}/e/env-abc/echo/plant`, { "x-hangar-token": token });
    expect(raw).toContain("Set-Cookie: app=1; Path=/");
    expect(raw).not.toContain("hangar_session");
  });

  it("accepts X-Hangar-Token and passes the app's Authorization header through", async () => {
    const token = await mint();
    const { echo } = await get("/e/env-abc/echo/", { "x-hangar-token": token, authorization: "Bearer app-token" });
    expect(echo!.headers.authorization).toBe("Bearer app-token");
    expect(echo!.headers["x-hangar-token"]).toBeUndefined();
    expect(echo!.headers["x-hangar-assertion"]).toBe(token);
  });

  it("rejects missing, wrong-audience, wrong-runtime, expired, tampered and foreign tokens", async () => {
    const { privateKey } = await generateKeyPair("ES256");
    const foreign = await new SignJWT({ upstream: upstreamUrl, runtime: "echo" })
      .setProtectedHeader({ alg: "ES256", kid: "foreign" })
      .setIssuer("https://hangar.test")
      .setAudience("env-abc")
      .setSubject("alice")
      .setExpirationTime("5m")
      .sign(privateKey);
    const good = await mint();
    const tampered = `${good.slice(0, -4)}${good.slice(-4) === "AAAA" ? "BBBB" : "AAAA"}`;
    const cases = [
      undefined,
      await mint({ envId: "env-other" }),
      await mint({ runtime: "t3-server" }),
      await mint({ ttlMs: -60_000 }),
      tampered,
      foreign,
    ];
    for (const token of cases) {
      const response = await get("/e/env-abc/echo/", token ? { authorization: `Bearer ${token}` } : {});
      expect(response.status).toBe(401);
      expect(response.headers["x-hangar-gateway"]).toBe("token-rejected");
      expect(JSON.parse(response.body).error.code).toBe("unauthorized");
    }
    const cors = await get("/e/env-abc/echo/", { origin: "https://app.example" });
    expect(cors.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect(cors.headers["access-control-expose-headers"]).toMatch(/X-Hangar-Gateway/i);
    await expect(wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/?hangar_token=${await mint({ envId: "env-other" })}`)).rejects.toThrow("HTTP 401");
    expect((await get("/elsewhere")).status).toBe(404);
    expect((await get("/elsewhere")).headers["x-hangar-gateway"]).toBeUndefined();
  });

  it("marks upstream failures 502 upstream-unavailable, and leaves the app's own 401s unmarked", async () => {
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const port = (dead.address() as AddressInfo).port;
    await new Promise((resolve) => dead.close(resolve));
    const token = await broker.broker.signer.sign({ envId: "env-abc", user: "alice", upstream: `http://127.0.0.1:${port}`, runtime: "echo" }, new Date(Date.now() + 60_000));
    const response = await get("/e/env-abc/echo/", { authorization: `Bearer ${token}`, origin: "https://app.example" });
    expect(response.status).toBe(502);
    expect(response.headers["x-hangar-gateway"]).toBe("upstream-unavailable");
    expect(response.headers["access-control-expose-headers"]).toMatch(/X-Hangar-Gateway/i);
    expect(JSON.parse(response.body).error.code).toBe("backend_unavailable");
    await expect(wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/?hangar_token=${token}`)).rejects.toThrow("HTTP 502");

    const ok = await get("/e/env-abc/echo/", { authorization: `Bearer ${await mint()}` });
    expect(ok.status).toBe(200);
    expect(ok.headers["x-hangar-gateway"]).toBeUndefined();
  });

  it("proxies WebSocket frames both ways by path", async () => {
    const token = await mint();
    const { socket, first } = await wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/sock?hangar_token=${token}`, {
      "x-hangar-user": "mallory",
    });
    expect(first).toBe("hello from upstream");
    expect(lastUpgrade.url).toBe("/base/sock");
    expect(lastUpgrade["x-hangar-user"]).toBe("alice");
    expect(lastUpgrade["x-hangar-assertion"]).toBe(token);

    socket.send("ping");
    expect(String((await nextMessage(socket)).data)).toBe("ping");
    socket.send(Buffer.from([0, 1, 2, 255]));
    const binary = await nextMessage(socket);
    expect([binary.isBinary, [...binary.data]]).toEqual([true, [0, 1, 2, 255]]);
    const big = "x".repeat(200_000);
    socket.send(big);
    expect(String((await nextMessage(socket)).data)).toBe(big);
    socket.close();
  });

  it("routes by host without rewriting the path, for HTTP and WebSocket; at a path only for a token in a header", async () => {
    const hosts = await startGateway(
      GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewayUrl: "https://gw.public.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url, hostSuffix: "envs.test" } }),
      { logger: silentLogger },
    );
    const at = async (path: string, headers: Record<string, string> = {}) => {
      const response = await rawRequest(`${hosts.url}${path}`, { headers });
      return { ...response, echo: response.status === 200 ? (JSON.parse(response.body) as Echo) : undefined };
    };
    try {
      const token = await mint();
      const host = "env-abc--echo.envs.test:9999";
      const { status, echo } = await at(`/ws?hangar_token=${token}&q=1`, { host });
      expect(status).toBe(200);
      expect(echo!.url).toBe("/base/ws?q=1");
      expect(echo!.headers["x-forwarded-host"]).toBe(host);

      const { socket, first } = await wsOpen(`${hosts.url.replace("http", "ws")}/ws`, { host, authorization: `Bearer ${token}` });
      expect(first).toBe("hello from upstream");
      expect(lastUpgrade.url).toBe("/base/ws");
      expect(lastUpgrade.authorization).toBeUndefined();
      socket.send("over host");
      expect(String((await nextMessage(socket)).data)).toBe("over host");
      socket.close();

      expect((await at("/ws", { host: "env--abc--echo.envs.test", authorization: `Bearer ${token}` })).status).toBe(404);
      const wrongEnv = await at("/ws", { host: "env-other--echo.envs.test", authorization: `Bearer ${token}` });
      expect(wrongEnv.status).toBe(401);

      // At a path a program's header token still works; a browser's query token or cookie does not, and the answer says where to go.
      expect((await at("/e/env-abc/echo/x", { authorization: `Bearer ${token}` })).echo!.url).toBe("/base/x");
      const byQuery = await at(`/e/env-abc/echo/x?hangar_token=${token}`);
      expect(byQuery.status).toBe(401);
      expect(byQuery.body).toContain("env-abc--echo.envs.test");
      expect((await at("/e/env-abc/echo/x", { cookie: `hangar_token=${token}` })).status).toBe(401);
      await expect(wsOpen(`${hosts.url.replace("http", "ws")}/e/env-abc/echo/?hangar_token=${token}`)).rejects.toThrow("HTTP 401");
    } finally {
      await hosts.close();
    }
  });

  it("connect after a restart returns the new upstream; the old token's upstream answers 502 upstream-unavailable", async () => {
    const alice = principal("alice");
    const env = await broker.broker.create(alice, { runtimes: ["echo"] });
    const first = (await broker.broker.connect(alice, env.envId)).endpoints[0]!;
    const path = `/e/${env.envId}/echo/`;
    const asToken = (endpoint: typeof first) => ({ authorization: `Bearer ${endpoint.kind === "ws" ? endpoint.token : ""}` });
    expect((await get(path, asToken(first))).body).toBe(JSON.stringify({ runtime: env.envId }));

    await broker.broker.pause(alice, env.envId);
    await broker.broker.resume(alice, env.envId, {});
    const second = (await broker.broker.connect(alice, env.envId)).endpoints[0]!;
    const upstreamOf = (endpoint: typeof first) => (decodeJwt(endpoint.kind === "ws" ? endpoint.token! : "").upstream as string);
    expect(upstreamOf(second)).not.toBe(upstreamOf(first));
    expect((await get(path, asToken(second))).body).toBe(JSON.stringify({ runtime: env.envId }));

    const stale = await get(path, asToken(first));
    expect(stale.status).toBe(502);
    expect(stale.headers["x-hangar-gateway"]).toBe("upstream-unavailable");
  });

  it("reports activity to the broker", async () => {
    const env = await broker.broker.create(principal("alice"), {});
    const before = (await broker.broker.store.getEnv(env.envId))!.lastActiveAt;
    clock += 60_000;
    const token = await mint({ envId: env.envId });
    expect((await get(`/e/${env.envId}/echo/`, { authorization: `Bearer ${token}` })).status).toBe(200);
    await gateway.gateway.flushActivity();
    const after = (await broker.broker.store.getEnv(env.envId))!.lastActiveAt;
    expect(Date.parse(after) - Date.parse(before)).toBe(60_000);
  });

  it("traces a proxied request and an upgrade under the client's traceparent and passes its own span upstream", async () => {
    const tracing = memoryTracing();
    try {
      const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
      const { echo } = await get("/e/env-abc/echo/hello", { authorization: `Bearer ${await mint()}`, traceparent });
      const { socket } = await wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/?hangar_token=${await mint()}`, { traceparent });
      socket.close();
      expect((await get("/e/env-abc/echo/x", { traceparent })).status).toBe(401);
      const spans = (await tracing.spans());
      const [http, rejected] = spans.filter((span) => span.name === "gateway http") as [ReadableSpan, ReadableSpan];
      const ws = spans.find((span) => span.name === "gateway websocket")!;
      for (const span of [http, ws, rejected]) expect(span.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
      expect(http.attributes).toMatchObject({ "hangar.env_id": "env-abc", "hangar.user_id": pseudonym("alice"), "http.response.status_code": 200 });
      expect(ws.attributes["http.response.status_code"]).toBe(101);
      expect(rejected.attributes["error.type"]).toBe("token-rejected");
      expect(echo!.headers.traceparent).toBe(`00-4bf92f3577b34da6a3ce929d0e0e4736-${http.spanContext().spanId}-01`);
      expect(lastUpgrade.traceparent).toBe(`00-4bf92f3577b34da6a3ce929d0e0e4736-${ws.spanContext().spanId}-01`);
    } finally {
      await tracing.shutdown();
    }
  });

  it("serves its own metrics: latency by kind and outcome, open tunnels and bytes proxied", async () => {
    await get("/e/env-abc/echo/m", { authorization: `Bearer ${await mint()}` });
    await get("/e/env-abc/echo/m");
    const { socket } = await wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/?hangar_token=${await mint()}`);
    expect((await fetch(`${gateway.url}/metrics`)).status).toBe(404);
    const open = await (await fetch(`${gateway.metricsUrl}/metrics`)).text();
    expect(open).toMatch(/hangar_gateway_websockets [1-9]/);
    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const text = await (await fetch(`${gateway.metricsUrl}/metrics`)).text();
    expect(text).toMatch(/hangar_gateway_request_duration_seconds_count\{kind="http",outcome="ok"\} [1-9]/);
    expect(text).toMatch(/hangar_gateway_request_duration_seconds_count\{kind="http",outcome="token-rejected"\} [1-9]/);
    expect(text).toMatch(/hangar_gateway_request_duration_seconds_count\{kind="websocket",outcome="ok"\} [1-9]/);
    expect(text).toMatch(/hangar_gateway_proxied_bytes_total\{direction="to_client"\} [1-9]/);
    expect(text).not.toContain("env-abc");
  });
});

describe("taking someone's access away (G1)", () => {
  const signedIn = (id: string) => broker.broker.store.upsertUser({ id, name: undefined, email: undefined, admin: false, source: "static" }, true);
  const tokenFor = (envId: string, user: string) => broker.broker.signer.sign({ envId, user, upstream: upstreamUrl, runtime: "echo" }, new Date(Date.now() + 60_000));
  const tunnel = async (envId: string, token: string) => (await wsOpen(`${gateway.url.replace("http", "ws")}/e/${envId}/echo/sock?hangar_token=${token}`)).socket;
  const cut = (socket: WebSocket) =>
    new Promise<boolean>((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) return resolve(true);
      const timer = setTimeout(() => resolve(false), 3000);
      socket.once("close", () => (clearTimeout(timer), resolve(true)));
    });
  const opens = async (envId: string, token: string) => (await get(`/e/${envId}/echo/`, { authorization: `Bearer ${token}` })).status;

  it("cuts their open tunnels within a check, and the tokens they hold open nothing more; others' stay", async () => {
    const alice = principal("olga");
    await signedIn("bob");
    const env = await broker.broker.create(alice, {});
    await broker.broker.share(alice, env.envId, { with: "bob", role: "user" });
    const [bobs, alices] = [await tokenFor(env.envId, "bob"), await tokenFor(env.envId, "olga")];
    const [bobSocket, aliceSocket] = [await tunnel(env.envId, bobs), await tunnel(env.envId, alices)];
    // Down to viewer: he may still look at it, but no longer connect.
    await broker.broker.share(alice, env.envId, { with: "bob", role: "viewer" });
    expect(await cut(bobSocket)).toBe(true);
    expect(await opens(env.envId, bobs)).toBe(401);
    expect(aliceSocket.readyState).toBe(WebSocket.OPEN);
    aliceSocket.send("still here");
    expect(String((await nextMessage(aliceSocket)).data)).toBe("still here");
    expect(await opens(env.envId, alices)).toBe(200);
    aliceSocket.close();
  });

  it("reaches the last of more than a page of revocations made at once (round 2, S2)", async () => {
    const env = await broker.broker.create(principal("oona"), {});
    const token = await tokenFor(env.envId, "zzz");
    const socket = await tunnel(env.envId, token);
    // 1003 people lose access in one statement (an org share removed): one `at` for all of them, zzz last.
    const lost = [...Array.from({ length: 1002 }, (_, i) => `m-${String(i).padStart(4, "0")}`), "zzz"];
    await broker.broker.store.addRevocations(lost.map((user) => ({ envId: env.envId, user, scope: "all" as const })));
    expect(await cut(socket)).toBe(true);
    expect(await opens(env.envId, token)).toBe(401);
  });

  it("does so when they leave the org it is shared through, and for nobody who keeps access", async () => {
    const alice = principal("olaf");
    await signedIn("bob");
    await signedIn("carol");
    await broker.broker.orgs.create(alice, { slug: "g1-acme", name: "Acme" });
    for (const user of ["bob", "carol"]) await broker.broker.orgs.putMember(alice, "g1-acme", { user });
    const env = await broker.broker.create(alice, {});
    await broker.broker.share(alice, env.envId, { with: "org:g1-acme", role: "user" });
    const [bobs, carols] = [await tokenFor(env.envId, "bob"), await tokenFor(env.envId, "carol")];
    const [bobSocket, carolSocket] = [await tunnel(env.envId, bobs), await tunnel(env.envId, carols)];
    await broker.broker.orgs.removeMember(alice, "g1-acme", "bob");
    expect(await cut(bobSocket)).toBe(true);
    expect(await opens(env.envId, bobs)).toBe(401);
    expect(carolSocket.readyState).toBe(WebSocket.OPEN);
    expect(await opens(env.envId, carols)).toBe(200);
    carolSocket.close();
  });
});

