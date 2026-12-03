import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { WebSocket, WebSocketServer } from "ws";
import type { ConnectResponse, ExposedPort, PreviewLink } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { assertionVerifier, startControl, type ControlServer } from "../../../../packages/bundle/src/control/server.ts";
import { GatewayFileConfig } from "../config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../server.ts";
import { linkRedeemer } from "./preview.ts";
import { api, GATEWAY_SECRET, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

/**
 * Previews end to end without a container: the broker with host routing, a real gateway, the bundle's control
 * runtime for each environment (the memory provider's connect points at it), and an app listening on a port
 * of this machine, which stands for 127.0.0.1 inside the environment.
 */

const SUFFIX = "envs.test";
const dir = mkdtempSync(join(tmpdir(), "hangar-preview-"));
const controls = new Map<string, ControlServer>();
let broker: RunningBroker;
let gateway: RunningGateway;
let gatewayPort = 0;
let app: Server;
let appPort = 0;
let closedPort = 0;
/** What the app was last sent. */
let lastHeaders: IncomingHttpHeaders = {};
let lastUpgrade: IncomingHttpHeaders = {};
let clock = Date.now();
/** Where an environment's `echo` runtime is served, when a test gives it a page of its own. */
const echoUrls = new Map<string, string>();
const memory = memoryProvider({ readyAfterMs: 0 });

const provider = {
  ...memory,
  async connect(request: Parameters<typeof memory.connect>[0]) {
    const { endpoints } = await memory.connect(request);
    let control = controls.get(request.envId);
    if (!control) {
      control = startControl({
        port: 0,
        hostname: "127.0.0.1",
        verify: assertionVerifier({ issuer: "https://hangar.test", audience: request.envId, keys: broker.broker.signer.jwks.keys }),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
        cwd: dir,
        shell: "/bin/sh",
      });
      controls.set(request.envId, control);
    }
    const echo = echoUrls.get(request.envId);
    const others = endpoints.filter((e) => e.runtime !== "control").map((e) => (e.runtime === "echo" && echo ? { ...e, url: echo } : e));
    return { endpoints: [...others, { runtime: "control", kind: "ws" as const, url: `http://127.0.0.1:${control.port}` }] };
  },
};

/**
 * Chromium through playwright, when this machine has them (from the workspace, or a global install); the browser
 * tests skip without.
 */
type BrowserPage = { goto(url: string): Promise<{ status(): number } | null>; evaluate(script: string): Promise<unknown> };
type Chromium = { launch(options: { args: string[] }): Promise<{ newPage(): Promise<BrowserPage>; close(): Promise<void> }>; executablePath(): string };
async function findChromium(): Promise<Chromium | undefined> {
  const globalRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout?.trim();
  for (const spec of ["playwright", ...(globalRoot ? [join(globalRoot, "playwright", "index.mjs")] : [])]) {
    try {
      const chromium = ((await import(spec)) as { chromium?: Chromium }).chromium;
      if (chromium && existsSync(chromium.executablePath())) return chromium;
    } catch {
      // not here; try the next
    }
  }
  return undefined;
}
const chromium = await findChromium();
if (!chromium) console.warn("preview.test: no playwright Chromium here; the browser tests are skipped");

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  app = createServer((req, res) => {
    lastHeaders = req.headers;
    if (req.method === "POST") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      req.pipe(res);
      return;
    }
    if (req.url === "/cookies") {
      // An app trying to pass for the gateway, set a cookie for every host under the suffix, and take the gateway's cookie name.
      res.writeHead(200, { "x-hangar-gateway": "token-rejected", "set-cookie": [`theme=dark; Domain=${SUFFIX}; Path=/`, "hangar_token=evil; Path=/", "hangar_link=evil; Path=/", "plain=1"] });
      res.end("cookies");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`app at ${req.url}`);
  });
  new WebSocketServer({ server: app }).on("connection", (socket, req) => {
    lastUpgrade = req.headers;
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  appPort = (app.address() as AddressInfo).port;
  // A port nothing listens on, and nothing in this run can take (a free port found now could be any server's later).
  closedPort = 1;
  gatewayPort = await freePort();
  broker = await startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${gatewayPort}`, gatewayHostSuffix: SUFFIX }), {
    db: testDb(),
    providers: { local: inProcessClient(provider) },
    policy: testPolicy({ running: 100, total: 100 }),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
    now: () => clock,
  });
  gateway = await startGateway(
    GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url, hostSuffix: SUFFIX } }),
    // Revocation is seen at once here; production reuses a link's answer for 30 s.
    { logger: silentLogger, linkCheckMs: 0 },
  );
});

afterAll(async () => {
  for (const control of controls.values()) await control.stop();
  await gateway.close();
  await broker.close();
  app.close();
});

const alice = () => api(broker.url, TOKENS.alice);
const bob = () => api(broker.url, TOKENS.bob);

async function environment(): Promise<string> {
  const { body } = await alice()<{ envId: string }>("POST", "/v1/environments", { runtimes: ["echo"] });
  return body.envId;
}

async function expose(envId: string, port: number, visibility: "private" | "link" = "private") {
  return alice()<ExposedPort>("POST", `/v1/environments/${envId}/ports`, { port, visibility });
}

async function previewToken(envId: string, port: number, as = alice()): Promise<string> {
  const { status, body } = await as<ConnectResponse>("POST", `/v1/environments/${envId}:connect`, { runtime: `p${port}` });
  if (status !== 200) throw new Error(`connect ${status}: ${JSON.stringify(body)}`);
  return (body.endpoints[0] as { token: string }).token;
}

/** A request to the gateway for a preview URL's host, as a browser at that address would send it. */
function at(url: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer; port?: number } = {}) {
  const parsed = new URL(url);
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer; text: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: options.port ?? gatewayPort, path: `${parsed.pathname}${parsed.search}`, method: options.method ?? "GET", headers: { host: parsed.host, ...options.headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text: body.toString() });
        });
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

const previewUrl = (envId: string, port: number, path = "/") => `http://${envId}--p${port}.${SUFFIX}:${gatewayPort}${path}`;
const cookieOf = (headers: IncomingHttpHeaders, name: string) => (headers["set-cookie"] ?? []).find((cookie) => cookie.startsWith(`${name}=`));

/** A WebSocket to a preview through the gateway; resolves once open, or with the refusal's status. */
function socketTo(url: string, headers: Record<string, string>) {
  const parsed = new URL(url);
  const socket = new WebSocket(`ws://127.0.0.1:${gatewayPort}${parsed.pathname}${parsed.search}`, { headers: { host: parsed.host, ...headers } });
  return new Promise<{ socket?: WebSocket; status?: number; verdict?: string }>((resolve) => {
    socket.on("open", () => resolve({ socket }));
    socket.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0, verdict: res.headers["x-hangar-gateway"] as string | undefined }));
    socket.on("error", () => resolve({}));
  });
}

describe("private previews", () => {
  it("serves the app through the control runtime's tcp channel, with the token in the query and then the cookie alone", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    const token = await previewToken(envId, appPort);
    const first = await at(`${previewUrl(envId, appPort, "/hello?x=1")}&hangar_token=${token}`);
    expect(first.status).toBe(200);
    expect(first.text).toBe("app at /hello?x=1");
    const cookie = cookieOf(first.headers, "hangar_token")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Path=/;");
    expect(cookie).not.toMatch(/Domain/i);
    // The app sees its own host, the visitor's in X-Forwarded-Host, who it is, and none of the gateway's cookies.
    expect(lastHeaders.host).toBe(`localhost:${appPort}`);
    expect(lastHeaders["x-forwarded-host"]).toBe(`${envId}--p${appPort}.${SUFFIX}:${gatewayPort}`);
    expect(lastHeaders["x-hangar-user"]).toBe("alice");
    const again = await at(previewUrl(envId, appPort, "/again"), { headers: { cookie: `${cookie.split(";")[0]}; mine=1` } });
    expect(again.text).toBe("app at /again");
    expect(lastHeaders.cookie).toBe("mine=1");
  });

  it("carries bytes both ways: a body of several megabytes echoed back intact", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    const token = await previewToken(envId, appPort);
    const body = Buffer.alloc(3_000_000, 0);
    for (let i = 0; i < body.length; i++) body[i] = (i * 31) % 251;
    const echoed = await at(previewUrl(envId, appPort, "/echo"), { method: "POST", headers: { "x-hangar-token": token, "content-type": "application/octet-stream" }, body });
    expect(echoed.status).toBe(200);
    expect(echoed.body.equals(body)).toBe(true);
  });

  it("carries a WebSocket both ways, and counts its bytes as the environment's activity", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    const token = await previewToken(envId, appPort);
    const before = (await alice()<{ lastActiveAt: string }>("GET", `/v1/environments/${envId}`)).body.lastActiveAt;
    clock += 60_000;
    const { socket } = await socketTo(previewUrl(envId, appPort, "/ws"), { "x-hangar-token": token, origin: `http://${envId}--p${appPort}.${SUFFIX}:${gatewayPort}` });
    expect(socket).toBeDefined();
    expect(lastUpgrade.host).toBe(`localhost:${appPort}`);
    const big = Buffer.alloc(1_500_000, 7);
    const replies: Buffer[] = [];
    socket!.on("message", (data: Buffer) => replies.push(data));
    socket!.send("hello through a preview");
    socket!.send(big);
    const deadline = Date.now() + 10_000;
    while (replies.length < 2 && Date.now() < deadline) await Bun.sleep(20);
    expect(replies[0]!.toString()).toBe("hello through a preview");
    expect(replies[1]!.equals(big)).toBe(true);
    socket!.close();
    await gateway.gateway.flushActivity();
    const after = (await alice()<{ lastActiveAt: string }>("GET", `/v1/environments/${envId}`)).body.lastActiveAt;
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(before));
  });

  it("works at a path on a gateway without host routing, with the cookie scoped to the preview's path, and never at a path on one with", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    const token = await previewToken(envId, appPort);
    const pathOnly = await startGateway(
      GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url } }),
      { logger: silentLogger },
    );
    try {
      const response = await fetch(`${pathOnly.url}/e/${envId}/p${appPort}/sub/page?hangar_token=${token}`);
      expect(await response.text()).toBe("app at /sub/page");
      expect(response.headers.get("set-cookie")).toContain(`Path=/e/${envId}/p${appPort}/`);
    } finally {
      await pathOnly.close();
    }
    // With host routing, a preview at a path would share the gateway's origin with every other route there.
    const refused = await fetch(`http://127.0.0.1:${gatewayPort}/e/${envId}/p${appPort}/sub/page?hangar_token=${token}`);
    expect(refused.status).toBe(404);
    // Other runtimes keep their path form, for a program with the token in a header.
    const control = ((await alice()<ConnectResponse>("POST", `/v1/environments/${envId}:connect`, { runtime: "control" })).body.endpoints[0] as { token: string }).token;
    expect((await fetch(`http://127.0.0.1:${gatewayPort}/e/${envId}/control/`, { headers: { "x-hangar-token": control } })).status).not.toBe(404);
  });

  it("refuses without a token, with another runtime's or port's token, or another environment's, and sends a browser to the console", async () => {
    const envId = await environment();
    const other = await environment();
    await expose(envId, appPort);
    await expose(envId, closedPort);
    await expose(other, appPort);
    const none = await at(previewUrl(envId, appPort));
    expect([none.status, none.headers["x-hangar-gateway"]]).toEqual([401, "token-rejected"]);
    // A person's browser goes to the console, which mints a token for whoever is signed in and comes back.
    const browser = await at(previewUrl(envId, appPort, "/deep?q=1"), { headers: { accept: "text/html,*/*" } });
    expect(browser.status).toBe(302);
    expect(browser.headers.location).toBe(`https://hangar.test/open/${envId}/p${appPort}?path=%2Fdeep%3Fq%3D1`);
    const control = ((await alice()<ConnectResponse>("POST", `/v1/environments/${envId}:connect`, { runtime: "control" })).body.endpoints[0] as { token: string }).token;
    for (const token of [control, await previewToken(envId, closedPort), await previewToken(other, appPort), "not-a-token"]) {
      const refused = await at(previewUrl(envId, appPort), { headers: { "x-hangar-token": token } });
      expect([refused.status, refused.headers["x-hangar-gateway"]]).toEqual([401, "token-rejected"]);
    }
    // A preview's token opens nothing but its preview: not the control runtime's route.
    const preview = await previewToken(envId, appPort);
    const onControl = await at(`http://${envId}--control.${SUFFIX}:${gatewayPort}/`, { headers: { "x-hangar-token": preview } });
    expect(onControl.status).toBe(401);
    // Only people who may connect get a token, and only for an exposed port.
    expect((await bob()("POST", `/v1/environments/${envId}:connect`, { runtime: `p${appPort}` })).status).toBe(404);
    const unexposed = await alice()<{ error: { message: string } }>("POST", `/v1/environments/${envId}:connect`, { runtime: "p4444" });
    expect(unexposed.status).toBe(404);
    expect(unexposed.body.error.message).toContain("hangar port preview");
  });

  it("says when nothing listens on the port: JSON for a program, a page for a person", async () => {
    const envId = await environment();
    await expose(envId, closedPort);
    const token = await previewToken(envId, closedPort);
    const program = await at(previewUrl(envId, closedPort), { headers: { "x-hangar-token": token } });
    expect([program.status, program.headers["x-hangar-gateway"]]).toEqual([502, "port-unavailable"]);
    expect(JSON.parse(program.text).error.message).toBe(`nothing listens on port ${closedPort} inside the environment`);
    const person = await at(previewUrl(envId, closedPort), { headers: { "x-hangar-token": token, accept: "text/html" } });
    expect(person.status).toBe(502);
    expect(person.headers["content-type"]).toContain("text/html");
    expect(person.text).toContain(`Nothing is listening on port ${closedPort}`);
    const ws = await socketTo(previewUrl(envId, closedPort), { "x-hangar-token": token });
    expect([ws.status, ws.verdict]).toEqual([502, "port-unavailable"]);
  });

  it("stops minting tokens once a port is closed", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    await alice()("DELETE", `/v1/environments/${envId}/ports/${appPort}`);
    expect((await alice()("POST", `/v1/environments/${envId}:connect`, { runtime: `p${appPort}` })).status).toBe(404);
  });
});

describe("what a preview's app may not do", () => {
  it("passes for the gateway, sets a cookie for every environment, or takes the gateway's cookie names", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    const token = await previewToken(envId, appPort);
    const response = await at(previewUrl(envId, appPort, "/cookies"), { headers: { "x-hangar-token": token } });
    expect(response.text).toBe("cookies");
    expect(response.headers["x-hangar-gateway"]).toBeUndefined();
    expect(response.headers["set-cookie"]).toEqual(["theme=dark; Path=/", "plain=1"]);
  });

  it("does none of that in the answer to a WebSocket upgrade either", async () => {
    const wsApp = createServer();
    new WebSocketServer({ server: wsApp }).on("headers", (headers) =>
      headers.push(`Set-Cookie: hangar_token=planted; Domain=${SUFFIX}; Path=/`, `Set-Cookie: theme=dark; Domain=${SUFFIX}; Path=/`, "X-Hangar-Gateway: token-rejected"),
    );
    await new Promise<void>((resolve) => wsApp.listen(0, "127.0.0.1", resolve));
    const wsPort = (wsApp.address() as AddressInfo).port;
    const envId = await environment();
    await expose(envId, wsPort);
    const token = await previewToken(envId, wsPort);
    const got = await new Promise<IncomingHttpHeaders>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${gatewayPort}/ws`, { headers: { host: `${envId}--p${wsPort}.${SUFFIX}:${gatewayPort}`, "x-hangar-token": token } });
      socket.on("upgrade", (res) => (resolve(res.headers), socket.close()));
      socket.on("error", reject);
    });
    wsApp.close();
    expect(got["x-hangar-gateway"]).toBeUndefined();
    expect(got["set-cookie"]).toEqual(["theme=dark; Path=/"]);
  });

  it("cannot shadow the gateway's cookie with one of the same name set for the whole suffix", async () => {
    const envId = await environment();
    await expose(envId, appPort);
    const token = await previewToken(envId, appPort);
    const response = await at(previewUrl(envId, appPort, "/x"), { headers: { cookie: `hangar_token=tossed; hangar_token=${token}` } });
    expect(response.text).toBe("app at /x");
  });

  it("cannot use a visitor's cookie for another environment's runtime, or another route of its own, from its page", async () => {
    const envId = await environment();
    const victim = await environment();
    await expose(envId, appPort);
    await expose(envId, closedPort);
    await expose(victim, appPort);
    const own = await previewToken(envId, appPort);
    const sibling = await previewToken(envId, closedPort);
    const victimToken = await previewToken(victim, appPort);
    const attacker = `http://${envId}--p${appPort}.${SUFFIX}:${gatewayPort}`;
    // A form post and a WebSocket from the attacker's page, each with the victim's cookie: refused.
    const post = await at(previewUrl(victim, appPort, "/echo"), { method: "POST", headers: { cookie: `hangar_token=${victimToken}`, origin: attacker }, body: "x" });
    expect(post.status).toBe(403);
    const ws = await socketTo(previewUrl(victim, appPort), { cookie: `hangar_token=${victimToken}`, origin: attacker });
    expect(ws.status).toBe(403);
    // The control runtime's route, with a control cookie: refused before anything is opened.
    const control = ((await alice()<ConnectResponse>("POST", `/v1/environments/${envId}:connect`, { runtime: "control" })).body.endpoints[0] as { token: string }).token;
    const shell = await socketTo(`http://${envId}--control.${SUFFIX}:${gatewayPort}/`, { cookie: `hangar_token=${control}`, origin: attacker });
    expect(shell.status).toBe(403);
    // A GET (a link, an image) is a navigation, not a change: it goes through.
    expect((await at(previewUrl(victim, appPort, "/img"), { headers: { cookie: `hangar_token=${victimToken}`, origin: attacker } })).status).toBe(200);
    // Previews of the same environment may call each other; a token the page sends itself is no cookie, so it is its own to use.
    const sameEnv = await at(previewUrl(envId, closedPort, "/api"), { method: "POST", headers: { cookie: `hangar_token=${sibling}`, origin: attacker } });
    expect(sameEnv.status).toBe(502);
    expect((await at(previewUrl(victim, appPort, "/echo"), { method: "POST", headers: { "x-hangar-token": victimToken, origin: attacker }, body: "y" })).text).toBe("y");
    expect((await at(previewUrl(envId, appPort, "/echo"), { method: "POST", headers: { cookie: `hangar_token=${own}`, origin: attacker }, body: "z" })).text).toBe("z");
  });

  it("cannot pass for the victim's origin with an X-Forwarded-Host of its own, nor get a credentialed preflight", async () => {
    const envId = await environment();
    const victim = await environment();
    await expose(victim, appPort);
    const victimToken = await previewToken(victim, appPort);
    const attacker = `http://${envId}--p${appPort}.${SUFFIX}:${gatewayPort}`;
    const victimHost = `${victim}--p${appPort}.${SUFFIX}`;
    // The header names the attacker's own host (or the victim's): the gateway goes by the Host the browser sent.
    for (const forwarded of [`${envId}--p${appPort}.${SUFFIX}`, victimHost]) {
      const post = await at(previewUrl(victim, appPort, "/echo"), { method: "POST", headers: { cookie: `hangar_token=${victimToken}`, origin: attacker, "x-forwarded-host": forwarded }, body: "csrf" });
      expect(post.status).toBe(403);
    }
    // A page on another origin gets no credentials for a request that changes something; the victim's own page does.
    const preflight = (origin: string, method = "POST") =>
      at(previewUrl(victim, appPort, "/echo"), { method: "OPTIONS", headers: { origin, "access-control-request-method": method, "access-control-request-headers": "x-forwarded-host, content-type" } });
    const foreign = await preflight(attacker);
    expect(foreign.status).toBe(204);
    expect(foreign.headers["access-control-allow-credentials"]).toBeUndefined();
    const own = await preflight(`http://${victimHost}:${gatewayPort}`);
    expect(own.headers["access-control-allow-credentials"]).toBe("true");
    // A read may carry the cookie from anywhere (the check lets it through), so its preflight allows credentials.
    expect((await preflight(attacker, "GET")).headers["access-control-allow-credentials"]).toBe("true");
  });
});

/**
 * A gateway as deployed with host routing: a public address (gatewayUrl) and runtimes' hostnames under one site,
 * so a browser counts every page on either as same-site and sends its SameSite=Lax cookies along.
 */
const PUBLIC_SUFFIX = "envs.example.test";
async function publicGateway() {
  const port = await freePort();
  const publicHost = `gw.example.test:${port}`;
  const gw = await startGateway(
    GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewayUrl: `http://${publicHost}`, gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port }, brokerUrl: broker.url, hostSuffix: PUBLIC_SUFFIX } }),
    { logger: silentLogger, linkCheckMs: 0 },
  );
  return { port, publicHost, close: () => gw.close(), host: (envId: string, runtime: string) => `${envId}--${runtime}.${PUBLIC_SUFFIX}:${port}` };
}

async function runtimeToken(envId: string, runtime: string): Promise<string> {
  const { status, body } = await alice()<ConnectResponse>("POST", `/v1/environments/${envId}:connect`, { runtime });
  if (status !== 200) throw new Error(`connect ${status}: ${JSON.stringify(body)}`);
  return (body.endpoints.find((e) => e.runtime === runtime) as { token: string }).token;
}

describe("the gateway's public host", () => {
  it("serves nothing a browser can open at a path when runtimes have hostnames of their own, and is no origin of theirs", async () => {
    const gw = await publicGateway();
    try {
      const envId = await environment();
      echoUrls.set(envId, `http://127.0.0.1:${appPort}`);
      const echo = await runtimeToken(envId, "echo");
      const page = `http://${gw.publicHost}/e/${envId}/echo/page`;
      // A browser's ways in, the query and the cookie, open nothing there: the page would be on the public host,
      // which every runtime's and preview's hostname counts as its own site.
      const byQuery = await at(`${page}?hangar_token=${echo}`, { port: gw.port });
      expect(byQuery.status).toBe(401);
      expect(cookieOf(byQuery.headers, "hangar_token")).toBeUndefined();
      expect((await at(page, { port: gw.port, headers: { cookie: `hangar_token=${echo}` } })).status).toBe(401);
      // A program's, a token in a header (the broker's own :run among them), still goes through.
      expect((await at(page, { port: gw.port, headers: { "x-hangar-token": echo } })).text).toBe("app at /page");
      expect((await at(page, { port: gw.port, headers: { authorization: `Bearer ${echo}` } })).text).toBe("app at /page");
      // In a browser the runtime opens at its own hostname.
      expect((await at(`http://${gw.host(envId, "echo")}/page?hangar_token=${echo}`, { port: gw.port })).text).toBe("app at /page");

      // And a page on the public host is no site of a preview's: its change with the visitor's cookie is refused,
      // its preflight gets no credentials.
      const victim = await environment();
      await expose(victim, appPort);
      const victimToken = await previewToken(victim, appPort);
      const victimUrl = `http://${gw.host(victim, `p${appPort}`)}/echo`;
      const origin = `http://${gw.publicHost}`;
      expect((await at(victimUrl, { port: gw.port, method: "POST", headers: { cookie: `hangar_token=${victimToken}`, origin }, body: "csrf" })).status).toBe(403);
      const preflight = await at(victimUrl, { port: gw.port, method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } });
      expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
    } finally {
      await gw.close();
    }
  });
});

/**
 * The attacks on a visitor's cookie, run in Chromium: a page on a same-site origin the attacker controls makes the
 * victim's browser send a change to the victim's preview. The victim's app must never get it.
 */
describe.skipIf(!chromium)("in a browser", () => {
  /** What the browser app was sent, by the preview host the gateway says it came in at. */
  const reached: { host: string; method: string; user: unknown; body: string }[] = [];
  let browserApp: Server;
  let browserAppPort = 0;
  beforeAll(async () => {
    browserApp = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://app");
      if (url.pathname === "/page") {
        // A page whose script is in its query: `window.result` is what it ends with.
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><script>window.result = (async () => { ${Buffer.from(url.searchParams.get("run") ?? "", "base64url").toString()} })().catch((e) => "rejected: " + e.message);</script>`);
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        reached.push({ host: String(req.headers["x-forwarded-host"]), method: req.method ?? "", user: req.headers["x-hangar-user"], body });
        res.end("done");
      });
    });
    await new Promise<void>((resolve) => browserApp.listen(0, "127.0.0.1", resolve));
    browserAppPort = (browserApp.address() as AddressInfo).port;
  });
  afterAll(() => void browserApp.close());

  const pageRunning = (script: string) => `/page?run=${Buffer.from(script).toString("base64url")}`;

  it("keeps a page on the gateway's public host, any environment's runtime opened with the attacker's own token, from changing a visitor's preview", async () => {
    const gw = await publicGateway();
    const browser = await chromium!.launch({ args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] });
    try {
      const victim = await environment();
      await expose(victim, browserAppPort);
      const victimHost = gw.host(victim, `p${browserAppPort}`);
      const target = `http://${victimHost}/api/delete-everything`;
      const attacker = await environment();
      echoUrls.set(attacker, `http://127.0.0.1:${browserAppPort}`);
      const attackerToken = await runtimeToken(attacker, "echo");
      const page = await browser.newPage();
      // The victim opens her preview: its cookie is now in her browser, and her own page may change things.
      const own = `return fetch(${JSON.stringify(target)}, { method: "POST", credentials: "include", body: "own" }).then((r) => r.status);`;
      expect((await page.goto(`http://${victimHost}${pageRunning(own)}&hangar_token=${await previewToken(victim, browserAppPort)}`))?.status()).toBe(200);
      expect(await page.evaluate("window.result")).toBe(200);
      expect(reached.filter((r) => r.host === victimHost && r.method === "POST")).toEqual([{ host: victimHost, method: "POST", user: "alice", body: "own" }]);
      reached.length = 0;
      // The lure: the attacker's runtime, at a path of the public host, opened with the attacker's own token.
      const lure = `return fetch(${JSON.stringify(target)}, { method: "POST", credentials: "include", body: "csrf" }).then(() => "sent");`;
      const lured = await page.goto(`http://${gw.publicHost}/e/${attacker}/echo${pageRunning(lure)}&hangar_token=${attackerToken}`);
      expect(lured?.status()).toBe(401);
      await Bun.sleep(300);
      expect(reached).toEqual([]);
      // Were it served, its POST would come from the public host: refused as well.
      const fromPublic = await at(target, { port: gw.port, method: "POST", headers: { cookie: `hangar_token=${await previewToken(victim, browserAppPort)}`, origin: `http://${gw.publicHost}` }, body: "csrf" });
      expect(fromPublic.status).toBe(403);
      expect(reached).toEqual([]);
    } finally {
      await browser.close();
      await gw.close();
    }
  }, 60_000);

  it("keeps another environment's preview page from changing a visitor's preview, with an X-Forwarded-Host of its own or without", async () => {
    const gw = await publicGateway();
    const browser = await chromium!.launch({ args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] });
    try {
      const victim = await environment();
      const attacker = await environment();
      await expose(victim, browserAppPort);
      await expose(attacker, browserAppPort);
      const victimHost = gw.host(victim, `p${browserAppPort}`);
      const target = JSON.stringify(`http://${victimHost}/api/delete-everything`);
      // The attacker names its own page's host as the one the request came in at, so that the origin would match.
      const attackerHost = gw.host(attacker, `p${browserAppPort}`);
      const page = await browser.newPage();
      expect((await page.goto(`http://${victimHost}/?hangar_token=${await previewToken(victim, browserAppPort)}`))?.status()).toBe(200);
      reached.length = 0;
      const attack = `
        const read = await fetch(${target}, { credentials: "include" }).then(() => "read", (e) => "read rejected: " + e.message);
        const simple = await fetch(${target}, { method: "POST", credentials: "include", body: "simple" }).then((r) => r.status, () => "rejected");
        const forwarded = await fetch(${target}, { method: "POST", credentials: "include", headers: { "x-forwarded-host": ${JSON.stringify(attackerHost)} }, body: "forwarded" }).then((r) => r.status, () => "rejected");
        return [read, simple, forwarded];`;
      const attackerPage = `http://${attackerHost}${pageRunning(attack)}&hangar_token=${await previewToken(attacker, browserAppPort)}`;
      expect((await page.goto(attackerPage))?.status()).toBe(200);
      const [, simple, forwarded] = (await page.evaluate("window.result")) as unknown[];
      // Sent with her cookie, refused by the gateway (whose answer says so to any origin); the other never leaves the browser, its preflight allowing no credentials.
      expect(simple).toBe(403);
      expect(forwarded).toBe("rejected");
      // The browser did send the victim's cookie along (a read gets through as her), so the refusals are the gateway's.
      const atVictim = reached.filter((r) => r.host === victimHost);
      expect(atVictim).toEqual([{ host: victimHost, method: "GET", user: "alice", body: "" }]);
    } finally {
      await browser.close();
      await gw.close();
    }
  }, 60_000);
});

describe("share links", () => {
  it("lets anyone with the link in, keeps it in a cookie on the preview's origin, and tells the app nothing of them", async () => {
    const envId = await environment();
    expect((await expose(envId, appPort, "link")).body.visibility).toBe("link");
    const { status, body: link } = await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/${appPort}/links`, { expiresIn: "2h" });
    expect(status).toBe(201);
    expect(link.url).toMatch(new RegExp(`^${previewUrl(envId, appPort).replace(/[.?]/g, "\\$&")}\\?hangar_link=hgl_`));
    expect(Date.parse(link.expiresAt) - clock).toBe(2 * 3600_000);
    const visit = await at(link.url, { headers: { accept: "text/html" } });
    expect(visit.status).toBe(200);
    expect(visit.text).toBe("app at /");
    expect(lastHeaders["x-hangar-user"]).toBeUndefined();
    expect(lastHeaders["x-hangar-assertion"]).toBeUndefined();
    const cookie = cookieOf(visit.headers, "hangar_link")!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).not.toMatch(/Domain/i);
    const back = await at(previewUrl(envId, appPort, "/later"), { headers: { cookie: cookie.split(";")[0]! } });
    expect(back.text).toBe("app at /later");
    // Links are listed without their secret.
    const listed = (await alice()<{ items: ExposedPort[] }>("GET", `/v1/environments/${envId}/ports`)).body.items[0]!;
    expect(listed.links).toEqual([{ id: link.id, createdAt: link.createdAt, expiresAt: link.expiresAt }]);
    expect(JSON.stringify(listed)).not.toContain("hgl_");
    // A link's visitor holds no token: the link opens this preview, not another of the same environment.
    const sibling = await at(previewUrl(envId, closedPort), { headers: { cookie: cookie.split(";")[0]! } });
    expect(sibling.status).toBe(401);
  });

  it("stops working when revoked, when its port goes private or is closed, and when it expires", async () => {
    const envId = await environment();
    await expose(envId, appPort, "link");
    const make = async () => (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/${appPort}/links`, {})).body.url;
    const revoked = await make();
    expect((await at(revoked)).status).toBe(200);
    expect((await alice()<{ revoked: number }>("DELETE", `/v1/environments/${envId}/ports/${appPort}/links`)).body).toEqual({ revoked: 1 });
    expect((await at(revoked)).status).toBe(401);

    const toPrivate = await make();
    expect((await at(toPrivate)).status).toBe(200);
    await expose(envId, appPort, "private");
    expect((await at(toPrivate)).status).toBe(401);

    await expose(envId, appPort, "link");
    const expiring = await make();
    expect((await at(expiring)).status).toBe(200);
    clock += 3600_000 + 1000;
    const expired = await at(expiring, { headers: { accept: "text/html" } });
    expect(expired.status).toBe(401);
    expect(expired.text).toContain("This preview needs access");

    const closed = await make();
    await alice()("DELETE", `/v1/environments/${envId}/ports/${appPort}`);
    expect((await at(closed)).status).toBe(401);
  });

  it("cuts a visitor's open WebSocket and stream once the link is revoked, its port is closed, or it expires", async () => {
    const echo = (socket: WebSocket, text: string) =>
      new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve("(no answer)"), 2000);
        socket.once("message", (data: Buffer) => (clearTimeout(timer), resolve(data.toString())));
        socket.send(text);
      });
    const closed = (socket: WebSocket) => new Promise<boolean>((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) return resolve(true);
      const timer = setTimeout(() => resolve(false), 5000);
      socket.once("close", () => (clearTimeout(timer), resolve(true)));
    });
    const envId = await environment();
    await expose(envId, appPort, "link");
    const visit = async () => {
      const url = (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/${appPort}/links`, { expiresIn: "2h" })).body.url;
      const cookie = `hangar_link=${new URL(url).searchParams.get("hangar_link")}`;
      const { socket } = await socketTo(previewUrl(envId, appPort, "/ws"), { cookie, origin: `http://${envId}--p${appPort}.${SUFFIX}:${gatewayPort}` });
      expect(await echo(socket!, "one")).toBe("one");
      return socket!;
    };
    const revoked = await visit();
    await alice()("DELETE", `/v1/environments/${envId}/ports/${appPort}/links`);
    expect(await closed(revoked)).toBe(true);

    const portClosed = await visit();
    await alice()("DELETE", `/v1/environments/${envId}/ports/${appPort}`);
    expect(await closed(portClosed)).toBe(true);

    await expose(envId, appPort, "link");
    const expiring = await visit();
    clock += 2 * 3600_000 + 1000;
    expect(await closed(expiring)).toBe(true);

    // A response the app keeps writing (server-sent events) ends the same way.
    const stream = createServer((_req, res) => (res.writeHead(200, { "content-type": "text/event-stream" }), res.write("data: hi\n\n")));
    await new Promise<void>((resolve) => stream.listen(0, "127.0.0.1", resolve));
    const streamPort = (stream.address() as AddressInfo).port;
    await expose(envId, streamPort, "link");
    const url = (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/${streamPort}/links`, {})).body.url;
    const p = new URL(url);
    const ended = await new Promise<boolean>((resolve) => {
      const r = httpRequest({ host: "127.0.0.1", port: gatewayPort, path: `${p.pathname}${p.search}`, headers: { host: p.host } }, (res) => {
        res.resume();
        void alice()("DELETE", `/v1/environments/${envId}/ports/${streamPort}/links`);
        const timer = setTimeout(() => resolve(false), 5000);
        res.once("close", () => (clearTimeout(timer), resolve(true)));
      });
      r.on("error", () => resolve(true));
      r.end();
    });
    expect(ended).toBe(true);
    stream.closeAllConnections();
    stream.close();
  }, 30_000);

  it("ends any preview's WebSocket after the longest a tunnel may live", async () => {
    const short = await startGateway(
      GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url, hostSuffix: SUFFIX } }),
      { logger: silentLogger, previewTunnelMaxMs: 300 },
    );
    try {
      const envId = await environment();
      await expose(envId, appPort);
      const token = await previewToken(envId, appPort);
      const socket = new WebSocket(`${short.url.replace("http", "ws")}/ws`, { headers: { host: `${envId}--p${appPort}.${SUFFIX}`, "x-hangar-token": token } });
      await new Promise((resolve, reject) => (socket.once("open", resolve), socket.once("error", reject)));
      const ended = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        socket.once("close", () => (clearTimeout(timer), resolve(true)));
      });
      expect(ended).toBe(true);
    } finally {
      await short.close();
    }
  });

  it("opens nothing at a path of the gateway's origin, by query or by cookie", async () => {
    const envId = await environment();
    await expose(envId, appPort, "link");
    const url = (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/${appPort}/links`, {})).body.url;
    const secret = new URL(url).searchParams.get("hangar_link")!;
    const byQuery = await fetch(`http://127.0.0.1:${gatewayPort}/e/${envId}/p${appPort}/page?hangar_link=${secret}`);
    expect(byQuery.status).toBe(404);
    expect(byQuery.headers.get("set-cookie")).toBeNull();
    const byCookie = await fetch(`http://127.0.0.1:${gatewayPort}/e/${envId}/p${appPort}/page`, { headers: { cookie: `hangar_link=${secret}` } });
    expect(byCookie.status).toBe(404);
  });

  it("refuses a made-up link like an invalid token", async () => {
    const envId = await environment();
    await expose(envId, appPort, "link");
    const made = await at(`${previewUrl(envId, appPort)}?hangar_link=hgl_madeup000000000000000000`);
    expect([made.status, made.headers["x-hangar-gateway"]]).toEqual([401, "token-rejected"]);
  });

  it("asks the broker again only after a while, and remembers a refusal briefly", async () => {
    let now = 0;
    const asked: string[] = [];
    let answer: () => Response = () => Response.json({ token: "t", tokenExpiresAt: new Date(10 * 60_000).toISOString(), expiresAt: new Date(3600_000).toISOString() });
    const redeem = linkRedeemer({ brokerUrl: "http://broker", gatewaySecret: "s", now: () => now, fetch: (async (_url: string, init: RequestInit) => (asked.push(String(init.body)), answer())) as typeof fetch });
    await redeem("env-a", 3000, "hgl_one");
    now = 29_000;
    await redeem("env-a", 3000, "hgl_one");
    expect(asked).toHaveLength(1);
    // Past 30 s it asks again: a revoked link stops within that.
    now = 31_000;
    answer = () => new Response("{}", { status: 401 });
    await expect(redeem("env-a", 3000, "hgl_one")).rejects.toThrow("the share link is not valid");
    expect(asked).toHaveLength(2);
    now = 33_000;
    await expect(redeem("env-a", 3000, "hgl_one")).rejects.toThrow("the share link is not valid");
    expect(asked).toHaveLength(2);
    // A paused environment and a broker that is down are not the link's fault.
    now = 40_000;
    answer = () => new Response("{}", { status: 409 });
    await expect(redeem("env-a", 3000, "hgl_one")).rejects.toThrow("paused");
  });
});

describe("a preview's channels", () => {
  /** An app that answers with a stream it never ends (server-sent events), and keeps each response. */
  async function streamingApp() {
    const pending: import("node:http").ServerResponse[] = [];
    const server = createServer((_req, res) => {
      pending.push(res);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hi\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, pending, close: () => (pending.forEach((res) => res.end()), server.close()) };
  }

  /** A request that resolves once its headers arrive, with a way to walk away from it. */
  function open(url: string, headers: Record<string, string>) {
    const p = new URL(url);
    return new Promise<{ status: number; abort: () => void }>((resolve) => {
      const r = httpRequest({ host: "127.0.0.1", port: gatewayPort, path: p.pathname, headers: { host: p.host, ...headers } }, (res) => resolve({ status: res.statusCode ?? 0, abort: () => r.destroy() }));
      r.on("error", () => resolve({ status: -1, abort: () => {} }));
      r.end();
    });
  }

  it("are closed when the visitor goes away mid-response, so the environment's channels are not used up", async () => {
    const app = await streamingApp();
    const envId = await environment();
    await expose(envId, app.port);
    const token = await previewToken(envId, app.port);
    const first = await Promise.all(Array.from({ length: 32 }, () => open(previewUrl(envId, app.port, "/events"), { "x-hangar-token": token })));
    expect(first.every((f) => f.status === 200)).toBe(true);
    for (const f of first) f.abort();
    const deadline = Date.now() + 5000;
    while (controls.get(envId)!.sessions().tcp > 0 && Date.now() < deadline) await Bun.sleep(25);
    expect(controls.get(envId)!.sessions().tcp).toBe(0);
    expect(app.pending.every((res) => res.destroyed || (res.socket?.destroyed ?? true))).toBe(true);
    const next = await open(previewUrl(envId, app.port, "/events"), { "x-hangar-token": token });
    expect(next.status).toBe(200);
    next.abort();
    app.close();
  }, 30_000);

  it("are rationed for share links' visitors before any is opened, so a flood of them leaves the owner's requests alone", async () => {
    const linkCookie = async (envId: string, port: number) => {
      await expose(envId, port, "link");
      const url = (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/${port}/links`, {})).body.url;
      return `hangar_link=${new URL(url).searchParams.get("hangar_link")}`;
    };
    const app = await streamingApp();
    const envId = await environment();
    const streaming = await linkCookie(envId, app.port);
    const held = await Promise.all(Array.from({ length: 16 }, () => open(previewUrl(envId, app.port, "/events"), { cookie: streaming })));
    expect(held.every((each) => each.status === 200)).toBe(true);
    // The gateway refuses the next before it asks the environment for a channel.
    const opened = app.pending.length;
    const more = await at(previewUrl(envId, app.port, "/events"), { headers: { cookie: streaming } });
    expect(more.status).toBe(429);
    expect(more.text).toContain("through this gateway");
    expect(app.pending.length).toBe(opened);
    for (const each of held) each.abort();
    app.close();

    // Hundreds of visitors at once against a quick app: every one of the owner's requests gets through.
    const cookie = await linkCookie(envId, appPort);
    const token = await previewToken(envId, appPort);
    let flooding = true;
    const flood = async () => {
      while (flooding) await at(previewUrl(envId, appPort, "/flood"), { headers: { cookie } }).catch(() => undefined);
    };
    const visitors = Array.from({ length: 300 }, flood);
    await Bun.sleep(300);
    const owner: number[] = [];
    for (let i = 0; i < 40; i++) owner.push((await at(previewUrl(envId, appPort, "/owner"), { headers: { "x-hangar-token": token } })).status);
    flooding = false;
    await Promise.all(visitors);
    expect(owner.filter((status) => status !== 200)).toEqual([]);
  }, 60_000);

  it("are closed when the visitor gives up on an upgrade the app has not answered, and such an upgrade times out", async () => {
    // An app that takes upgrades and never answers them.
    const held: import("node:net").Socket[] = [];
    const silent = createServer();
    silent.on("upgrade", (_req, socket: import("node:net").Socket) => held.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const port = (silent.address() as AddressInfo).port;
    const envId = await environment();
    await expose(envId, port);
    const token = await previewToken(envId, port);
    const until = async (done: () => boolean) => {
      for (const deadline = Date.now() + 5000; !done() && Date.now() < deadline; ) await Bun.sleep(10);
    };
    // More abandoned upgrades than a user's channels: each must give its channel back.
    for (let i = 0; i < 40; i++) {
      const socket = new WebSocket(`ws://127.0.0.1:${gatewayPort}/`, { headers: { host: new URL(previewUrl(envId, port)).host, "x-hangar-token": token } });
      socket.on("error", () => {});
      await until(() => held.length > i);
      expect(held.length).toBe(i + 1);
      socket.terminate();
    }
    await until(() => controls.get(envId)!.sessions().tcp === 0);
    expect(controls.get(envId)!.sessions().tcp).toBe(0);
    expect((await at(previewUrl(envId, appPort), { headers: { "x-hangar-token": await (expose(envId, appPort), previewToken(envId, appPort)) } })).status).toBe(200);

    // A visitor who waits is answered once the app has had its time, and the channel is closed.
    const quick = await startGateway(
      GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: broker.url, hostSuffix: SUFFIX } }),
      { logger: silentLogger, upgradeTimeoutMs: 300 },
    );
    try {
      const socket = new WebSocket(`${quick.url.replace("http", "ws")}/`, { headers: { host: new URL(previewUrl(envId, port)).host, "x-hangar-token": token } });
      const answer = await new Promise<{ status: number; verdict: unknown }>((resolve) => {
        socket.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0, verdict: res.headers["x-hangar-gateway"] }));
        socket.on("error", () => resolve({ status: -1, verdict: undefined }));
      });
      expect(answer).toEqual({ status: 502, verdict: "upstream-unavailable" });
      await until(() => controls.get(envId)!.sessions().tcp === 0);
      expect(controls.get(envId)!.sessions().tcp).toBe(0);
    } finally {
      await quick.close();
      for (const socket of held) socket.destroy();
      silent.close();
    }
  }, 30_000);
});
