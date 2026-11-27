import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../server.ts";
import { GatewayFileConfig } from "../config.ts";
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

beforeAll(async () => {
  upstream = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "app=1; Path=/" });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers }));
  });
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (socket, req) => {
    lastUpgrade = { ...req.headers, url: req.url };
    socket.send("hello from upstream");
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}/base`;

  broker = await startBroker(testConfig(tempDir()), {
    db: testDb(),
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    policy: testPolicy(),
    templates: testTemplates(),
    reaper: false,
    now: () => clock,
  });
  gateway = await startGateway(
    GatewayFileConfig.parse({
      publicUrl: "https://hangar.test",
      gatewaySecret: GATEWAY_SECRET,
      gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url, hostSuffix: "envs.test" },
    }),
  );
});

afterAll(async () => {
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

const nextMessage = (socket: WebSocket) =>
  new Promise<{ data: Buffer; isBinary: boolean }>((resolve) => socket.once("message", (data, isBinary) => resolve({ data: data as Buffer, isBinary })));

describe("gateway", () => {
  it("answers /healthz", async () => {
    expect((await get("/healthz")).status).toBe(200);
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
      expect(JSON.parse(response.body).error.code).toBe("unauthorized");
    }
    await expect(wsOpen(`${gateway.url.replace("http", "ws")}/e/env-abc/echo/?hangar_token=${await mint({ envId: "env-other" })}`)).rejects.toThrow("HTTP 401");
    expect((await get("/elsewhere")).status).toBe(404);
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

  it("routes by host without rewriting the path, for HTTP and WebSocket", async () => {
    const token = await mint();
    const host = "env-abc--echo.envs.test:9999";
    const { status, echo } = await get(`/ws?hangar_token=${token}&q=1`, { host });
    expect(status).toBe(200);
    expect(echo!.url).toBe("/base/ws?q=1");
    expect(echo!.headers["x-forwarded-host"]).toBe(host);

    const { socket, first } = await wsOpen(`${gateway.url.replace("http", "ws")}/ws`, { host, authorization: `Bearer ${token}` });
    expect(first).toBe("hello from upstream");
    expect(lastUpgrade.url).toBe("/base/ws");
    expect(lastUpgrade.authorization).toBeUndefined();
    socket.send("over host");
    expect(String((await nextMessage(socket)).data)).toBe("over host");
    socket.close();

    expect((await get("/ws", { host: "env--abc--echo.envs.test", authorization: `Bearer ${token}` })).status).toBe(404);
    const wrongEnv = await get("/ws", { host: "env-other--echo.envs.test", authorization: `Bearer ${token}` });
    expect(wrongEnv.status).toBe(401);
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
});
