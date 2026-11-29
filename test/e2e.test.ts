import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { WebSocket } from "ws";
import { startPostgresContainer } from "../apps/broker/src/testkit.ts";
import { assertFreshBundle } from "../packages/bundle/src/source.ts";

/**
 * The whole system as a user runs it: the `hangar` CLI talks to `hangar-broker`, which drives the
 * docker provider over its CLI transport; traffic reaches the environment through `hangar-broker gateway`.
 * Uses the real bundle when it has been built (`bun packages/bundle/src/build.ts`), else the docker
 * provider's fixture bundle.
 */

const ROOT = resolve(import.meta.dirname, "..");
const REAL_BUNDLE = join(ROOT, "packages/bundle/dist/opt/hangar");
const FIXTURE_BUNDLE = join(ROOT, "providers/docker/test/fixture-bundle");
const useRealBundle = process.env.HANGAR_E2E_BUNDLE !== "fixture" && existsSync(join(REAL_BUNDLE, "bin/hangar-init"));
const BUNDLE = useRealBundle ? REAL_BUNDLE : FIXTURE_BUNDLE;
const IMAGE = useRealBundle ? "mirror.gcr.io/library/debian:bookworm-slim" : "mirror.gcr.io/library/busybox:1.36";
const PREFIX = `hangar-test-e2e-${process.pid}`;
const TOKEN = "e2e-token-0123456789abcdef";
const POSTGRES = `hangar-test-broker-e2e-pg-${process.pid}`;

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const processes: ChildProcess[] = [];
let dir = "";
let brokerUrl = "";
let forgeApi: Server | undefined;
/** Environments reach the broker on Docker's bridge gateway, for their forge tokens. */
const bridgeGateway = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

async function waitHealthy(url: string) {
  for (let i = 0; i < 100; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${url} never became healthy`);
}

function start(args: string[]) {
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  processes.push(child);
}

function hangar(...args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HANGAR_CONFIG: join(dir, "cli.json") },
    timeout: 5 * 60_000,
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function hangarJson<T>(...args: string[]): T {
  const r = hangar(...args, "--json");
  if (r.code !== 0) throw new Error(`hangar ${args.join(" ")} failed: ${r.err}`);
  return JSON.parse(r.out) as T;
}

describe.skipIf(!dockerOk)(`end to end (${useRealBundle ? "real bundle" : "fixture bundle"})`, () => {
  beforeAll(async () => {
    // A dist built from another tree fails later in a container, obscurely: refuse it here, saying what to do.
    // The default create runs agents, so the bundle must carry them (t3-server and code-server parts say when it does not).
    if (useRealBundle) assertFreshBundle(REAL_BUNDLE, { runtimes: ["control", "agents", "echo"] });
    dir = mkdtempSync(join(tmpdir(), "hangar-e2e-"));
    const databaseUrl = await startPostgresContainer(POSTGRES);
    const [brokerPort, gatewayPort] = [await freePort(), await freePort()];
    brokerUrl = `http://127.0.0.1:${brokerPort}`;
    // GitHub's user API, so the broker can check a personal access token.
    forgeApi = createHttpServer((req, res) => {
      const ok = req.url === "/api/user" && req.headers.authorization === "Bearer pat-e2e";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json", "x-oauth-scopes": "repo" });
      res.end(JSON.stringify(ok ? { login: "alice-gh" } : { message: "Bad credentials" }));
    });
    await new Promise<void>((done) => forgeApi!.listen(0, "127.0.0.1", done));
    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates/default.jsonc"), `// Plain image for end-to-end tests\n${JSON.stringify({ image: IMAGE, remoteUser: "dev" })}\n`);
    writeFileSync(
      join(dir, "broker.yaml"),
      JSON.stringify({
        instanceName: "e2e",
        publicUrl: brokerUrl,
        gatewayUrl: `ws://127.0.0.1:${gatewayPort}`,
        listen: { host: bridgeGateway ? "0.0.0.0" : "127.0.0.1", port: brokerPort },
        ...(bridgeGateway ? { environmentBrokerUrl: `http://${bridgeGateway}:${brokerPort}` } : {}),
        forges: [{ host: "github.test", kind: "github", apiUrl: `http://127.0.0.1:${(forgeApi.address() as AddressInfo).port}/api` }],
        dataDir: join(dir, "data"),
        database: { url: databaseUrl },
        auth: { tokens: { [TOKEN]: { user: "alice" } } },
        providers: {
          docker: {
            cli: [process.execPath, join(ROOT, "providers/docker/src/bin.ts")],
            env: { HANGAR_DOCKER_BUNDLE_DIR: BUNDLE, HANGAR_DOCKER_NAME_PREFIX: PREFIX, HANGAR_DOCKER_NETWORKS: JSON.stringify({ open: "bridge" }), PATH: process.env.PATH ?? "" },
          },
        },
        templates: join(dir, "templates"),
        gatewaySecret: "e2e-gateway-secret-0123456789",
        gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, activityIntervalSeconds: 1 },
      }),
    );
    start([join(ROOT, "apps/broker/src/bin.ts"), "serve", "--config", join(dir, "broker.yaml")]);
    start([join(ROOT, "apps/broker/src/bin.ts"), "gateway", "--config", join(dir, "broker.yaml")]);
    await waitHealthy(`${brokerUrl}/healthz`);
    await waitHealthy(`http://127.0.0.1:${gatewayPort}/healthz`);
  }, 120_000);

  afterAll(() => {
    for (const child of processes) child.kill("SIGTERM");
    forgeApi?.close();
    const leftovers = spawnSync("docker", ["ps", "-aq", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (leftovers) spawnSync("docker", ["rm", "-f", ...leftovers.split("\n")]);
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (volumes) spawnSync("docker", ["volume", "rm", "-f", ...volumes.split("\n")]);
    spawnSync("docker", ["rm", "-f", POSTGRES]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("logs in, creates, connects through the gateway, stops, starts and deletes", async () => {
    expect(hangar("login", brokerUrl, "--token", TOKEN).code).toBe(0);
    expect(hangarJson<{ user: { id: string } }>("hello").user.id).toBe("alice");

    const connected = await fetch(`${brokerUrl}/v1/forges/github.test/token`, { method: "PUT", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ token: "pat-e2e" }) });
    expect(await connected.json()).toMatchObject({ connected: true, account: "alice-gh", via: "token" });

    const env = hangarJson<{ envId: string; state: string }>("create", "--runtime", "echo", "--wait");
    expect(env.state).toBe("ready");
    if (useRealBundle && bridgeGateway) {
      const container = `${PREFIX}-${env.envId}`;
      const read = (path: string) => spawnSync("docker", ["exec", container, "cat", path], { encoding: "utf8" }).stdout;
      expect(JSON.parse(read("/run/hangar/bootstrap.json")).forge).toMatchObject({ hosts: ["github.test"], lastRefreshAt: expect.any(String) });
      expect(read("/run/hangar/forge/gh/hosts.yml")).toContain('oauth_token: "pat-e2e"');
    }

    const connect = async () => {
      const { endpoints } = hangarJson<{ endpoints: { runtime: string; kind: string; url: string; token: string }[] }>("connect", env.envId);
      const echo = endpoints.find((e) => e.runtime === "echo")!;
      expect(echo.url).toContain(`/e/${env.envId}/echo/`);
      return echo;
    };

    let echo = await connect();
    const httpUrl = echo.url.replace(/^ws/, "http");
    expect((await fetch(httpUrl)).status).toBe(401);
    const page = await fetch(httpUrl, { headers: { "x-hangar-token": echo.token } });
    expect(page.status).toBeLessThan(500);

    if (useRealBundle) {
      const socket = new WebSocket(echo.url, { headers: { "x-hangar-token": echo.token } });
      const reply = await new Promise<string>((done, fail) => {
        socket.on("open", () => socket.send("hello hangar"));
        socket.on("message", (data) => done(String(data)));
        socket.on("error", fail);
      });
      socket.close();
      expect(reply).toContain("hello hangar");
    }

    expect(hangarJson<{ state: string }>("stop", env.envId, "--wait").state).toBe("paused");
    expect(hangarJson<{ state: string }>("start", env.envId, "--wait").state).toBe("ready");
    if (useRealBundle && bridgeGateway) {
      // The restart rotated the environment's credential; the new one works.
      const report = JSON.parse(spawnSync("docker", ["exec", `${PREFIX}-${env.envId}`, "cat", "/run/hangar/bootstrap.json"], { encoding: "utf8" }).stdout);
      expect(report.forge).toEqual({ hosts: ["github.test"], lastRefreshAt: expect.any(String) });
    }
    echo = await connect();
    expect((await fetch(echo.url.replace(/^ws/, "http"), { headers: { "x-hangar-token": echo.token } })).status).toBeLessThan(500);

    expect(hangar("delete", env.envId).code).toBe(0);
    expect(hangar("status", env.envId).code).not.toBe(0);
  }, 10 * 60_000);

  type Created = { envId: string; state: string; runtimes: { name: string }[]; running?: { name: string; kind: string; healthy: boolean }[] };
  type Report = { components?: { name: string; source: string }[] };
  const report = (envId: string): Report => JSON.parse(spawnSync("docker", ["exec", `${PREFIX}-${envId}`, "cat", "/run/hangar/bootstrap.json"], { encoding: "utf8" }).stdout) as Report;
  const endpoints = (envId: string) => hangarJson<{ endpoints: { runtime: string; url: string; token: string }[] }>("connect", envId).endpoints;
  const names = (list: { name: string }[] | undefined) => (list ?? []).map((r) => r.name);

  it.skipIf(!useRealBundle)("starts an environment with control alone: healthy, nothing to connect to, nothing but python and uv", async () => {
    expect(hangar("login", brokerUrl, "--token", TOKEN).code).toBe(0);
    const env = hangarJson<Created>("create", "--runtime", "control", "--wait");
    expect(env.state).toBe("ready");
    expect(names(env.runtimes)).toEqual(["control"]);
    expect(hangarJson<Created>("status", env.envId).running).toEqual([{ name: "control", kind: "ws", healthy: true }]);
    expect(endpoints(env.envId)).toEqual([]);
    expect(names(report(env.envId).components)).toEqual(["python", "uv"]);
    // The control runtime runs as the environment's user, not root.
    const uid = spawnSync("docker", ["exec", `${PREFIX}-${env.envId}`, "sh", "-c", 'for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline 2>/dev/null)" in *"$1$2"*) awk "/^Uid:/ {print \\$2}" $p/status;; esac; done | sort -u', "sh", "linux-x64/ha", "ngar control"], { encoding: "utf8" }).stdout.trim();
    expect(uid).toBe(spawnSync("docker", ["exec", `${PREFIX}-${env.envId}`, "id", "-u", "dev"], { encoding: "utf8" }).stdout.trim());
    expect(hangar("delete", env.envId).code).toBe(0);
  }, 5 * 60_000);

  it.skipIf(!useRealBundle)("runs the agent CLIs by default, and T3 Code and VS Code only when chosen", async () => {
    expect(hangar("login", brokerUrl, "--token", TOKEN).code).toBe(0);
    const plain = hangarJson<Created>("create", "--wait");
    expect(names(plain.runtimes)).toEqual(["control", "agents"]);
    expect(names(report(plain.envId).components)).toEqual(["node", "claude-code", "codex", "opencode", "python", "uv"]);
    // What no chosen runtime needs is hidden from the container: T3 Code's and code-server's directories are empty.
    const listed = spawnSync("docker", ["exec", `${PREFIX}-${plain.envId}`, "sh", "-c", "ls -A /opt/hangar/components/t3 /opt/hangar/components/code-server 2>/dev/null | grep -v : | grep -c . || true"], { encoding: "utf8" }).stdout.trim();
    expect(listed).toBe("0");
    expect(endpoints(plain.envId)).toEqual([]);
    expect(hangar("delete", plain.envId).code).toBe(0);

    if (existsSync(join(BUNDLE, "components/t3/t3"))) {
      const t3 = hangarJson<Created>("create", "--runtime", "t3-server", "--wait");
      expect(names(t3.runtimes)).toEqual(["control", "t3-server"]);
      expect(hangarJson<Created>("status", t3.envId).running).toEqual([
        { name: "control", kind: "ws", healthy: true },
        { name: "agents", kind: "none", healthy: true },
        { name: "t3-server", kind: "ws", healthy: true },
      ]);
      expect(endpoints(t3.envId).map((e) => e.runtime)).toEqual(["t3-server"]);
      expect(hangar("delete", t3.envId).code).toBe(0);
    } else console.warn("this bundle has no T3 Code: the t3-server part is not run");

    if (existsSync(join(BUNDLE, "components/code-server/bin/code-server"))) {
      const code = hangarJson<Created>("create", "--runtime", "code-server", "--wait");
      expect(names(code.runtimes)).toEqual(["control", "code-server"]);
      expect(names(report(code.envId).components)).toEqual(["python", "uv", "code-server"]);
      const listed = endpoints(code.envId);
      expect(listed.map((e) => e.runtime)).toEqual(["code-server"]);
      const { url, token } = listed[0]!;
      expect(url).toContain(`/e/${code.envId}/code-server/`);
      const base = url.replace(/^ws/, "http");
      const health = await fetch(`${base}healthz`, { headers: { "x-hangar-token": token } });
      expect(health.status).toBe(200);
      const page = await fetch(`${base}?folder=/workspace`, { headers: { "x-hangar-token": token } });
      expect([page.status, (await page.text()).includes("vscode")]).toEqual([200, true]);
      expect(hangar("delete", code.envId).code).toBe(0);
    } else console.warn("this bundle has no code-server (build it with --code-server): the code-server part is not run");
  }, 10 * 60_000);
});
