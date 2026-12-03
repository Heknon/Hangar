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
 * The whole system as a user runs it: the `hangar` CLI talks to `hangar server start`, which drives the
 * docker provider (`hangar provider serve docker`) over its CLI transport; traffic reaches the environment
 * through the gateway inside the same process.
 * Uses the real bundle when it has been built (`bun packages/bundle/src/build.ts`), else the docker
 * provider's fixture bundle.
 *
 * Deployment modes (next.md section 11), the same tests each time:
 *   HANGAR_E2E_BROKERS=2          two brokers (each with its gateway) on one Postgres, behind a round-robin
 *                                 load balancer for the API and another for the gateway (test/load-balancer.ts):
 *                                 one URL each. Every request and every WebSocket may land on either.
 *   HANGAR_E2E_BACKGROUND=external no broker runs background work on its own; the load balancer is also the
 *                                 scheduler, calling POST /internal/tick/<job> through itself all the while.
 */

const ROOT = resolve(import.meta.dirname, "..");
const REAL_BUNDLE = join(ROOT, "packages/bundle/dist/opt/hangar");
const FIXTURE_BUNDLE = join(ROOT, "providers/docker/test/fixture-bundle");
const useRealBundle = process.env.HANGAR_E2E_BUNDLE !== "fixture" && existsSync(join(REAL_BUNDLE, "bin/hangar"));
const BUNDLE = useRealBundle ? REAL_BUNDLE : FIXTURE_BUNDLE;
const IMAGE = useRealBundle ? "mirror.gcr.io/library/debian:bookworm-slim" : "mirror.gcr.io/library/busybox:1.36";
const PREFIX = `hangar-test-e2e-${process.pid}`;
const TOKEN = "e2e-token-0123456789abcdef";
const POSTGRES = `hangar-test-broker-e2e-pg-${process.pid}`;
const BROKERS = Number(process.env.HANGAR_E2E_BROKERS ?? 1);
const EXTERNAL_TICKS = process.env.HANGAR_E2E_BACKGROUND === "external";
const CRON_SECRET = "e2e-cron-secret-0123456789abcdef";
/** A load balancer in front: always with several brokers, and as the scheduler with external ticks. */
const BALANCED = BROKERS > 1 || EXTERNAL_TICKS;
type BalancerStats = { served: Record<string, number>; ticks: { ok: number; failed: string[] } };
const stats = async (url: string) => (await (await fetch(`${url.replace(/^ws/, "http")}/__lb`)).json()) as BalancerStats;
let gatewayUrl = "";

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

function start(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });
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

function expectOk(r: { code: number; out: string; err: string }) {
  expect(r.code, r.err || r.out).toBe(0);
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
    if (useRealBundle) await assertFreshBundle(REAL_BUNDLE, { runtimes: ["control", "agents", "echo"] });
    dir = mkdtempSync(join(tmpdir(), "hangar-e2e-"));
    const databaseUrl = await startPostgresContainer(POSTGRES);
    // The URLs clients and environments use; with several brokers, the proxies' ports.
    const [brokerPort, gatewayPort] = [await freePort(), await freePort()];
    brokerUrl = `http://127.0.0.1:${brokerPort}`;
    const backends: { broker: number; gateway: number }[] = [];
    gatewayUrl = `ws://127.0.0.1:${gatewayPort}`;
    for (let i = 0; i < BROKERS; i++) backends.push(BALANCED ? { broker: await freePort(), gateway: await freePort() } : { broker: brokerPort, gateway: gatewayPort });
    // GitHub's user API, so the broker can check a personal access token.
    forgeApi = createHttpServer((req, res) => {
      const ok = req.url === "/api/user" && req.headers.authorization === "Bearer pat-e2e";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json", "x-oauth-scopes": "repo" });
      res.end(JSON.stringify(ok ? { login: "alice-gh" } : { message: "Bad credentials" }));
    });
    await new Promise<void>((done) => forgeApi!.listen(0, "127.0.0.1", done));
    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates/default.jsonc"), `// Plain image for end-to-end tests\n${JSON.stringify({ image: IMAGE, remoteUser: "dev" })}\n`);
    const listenHost = bridgeGateway ? "0.0.0.0" : "127.0.0.1";
    const config = (backend: { broker: number; gateway: number }) =>
      JSON.stringify({
        instanceName: "e2e",
        publicUrl: brokerUrl,
        gatewayUrl: `ws://127.0.0.1:${gatewayPort}`,
        // Both on 127.0.0.1: the suite's sign-ins are its own.
        allowSharedHost: true,
        // Several brokers share one key for secrets at rest, and trust the proxy's X-Forwarded-For.
        ...(BROKERS > 1 ? { encryptionKey: "ZTJlLXNoYXJlZC1lbmNyeXB0aW9uLWtleS0wMTIzNDU=", trustedProxyHops: 1 } : {}),
        ...(EXTERNAL_TICKS ? { background: { mode: "external" } } : {}),
        listen: { host: BALANCED ? "127.0.0.1" : listenHost, port: backend.broker },
        ...(bridgeGateway ? { environmentBrokerUrl: `http://${bridgeGateway}:${brokerPort}` } : {}),
        forges: [{ host: "github.test", kind: "github", apiUrl: `http://127.0.0.1:${(forgeApi!.address() as AddressInfo).port}/api` }],
        dataDir: join(dir, `data-${backend.broker}`),
        database: { url: databaseUrl },
        auth: { tokens: { [TOKEN]: { user: "alice" } } },
        providers: {
          docker: {
            cli: [process.execPath, join(ROOT, "apps/cli/src/bin.ts"), "provider", "serve", "docker"],
            env: { HANGAR_DOCKER_BUNDLE_DIR: BUNDLE, HANGAR_DOCKER_NAME_PREFIX: PREFIX, HANGAR_DOCKER_NETWORKS: JSON.stringify({ open: "bridge" }), PATH: process.env.PATH ?? "" },
          },
        },
        templates: join(dir, "templates"),
        gatewaySecret: "e2e-gateway-secret-0123456789",
        gateway: { listen: { host: "127.0.0.1", port: backend.gateway }, activityIntervalSeconds: 1 },
      });
    // Each process: a broker, with the gateway inside it (broker.yaml has a gateway section). One at a time,
    // so the first migrates the database.
    for (const backend of backends) {
      writeFileSync(join(dir, `broker-${backend.broker}.yaml`), config(backend));
      start([join(ROOT, "apps/cli/src/bin.ts"), "server", "start", "--config", join(dir, `broker-${backend.broker}.yaml`)], EXTERNAL_TICKS ? { CRON_SECRET } : {});
      await waitHealthy(`http://127.0.0.1:${backend.broker}/healthz`);
      await waitHealthy(`http://127.0.0.1:${backend.gateway}/healthz`);
    }
    if (BALANCED) {
      const balancer = join(ROOT, "test/load-balancer.ts");
      start([balancer, listenHost, String(brokerPort), ...backends.map((b) => String(b.broker)), ...(EXTERNAL_TICKS ? ["--tick", CRON_SECRET] : [])]);
      start([balancer, "127.0.0.1", String(gatewayPort), ...backends.map((b) => String(b.gateway))]);
      await waitHealthy(`${brokerUrl}/healthz`);
      await waitHealthy(`http://127.0.0.1:${gatewayPort}/healthz`);
    }
  }, 120_000);

  afterAll(() => {
    for (const child of processes) child.kill("SIGTERM");
    forgeApi?.close();
    const leftovers = spawnSync("docker", ["ps", "-aq", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (leftovers) spawnSync("docker", ["rm", "-fv", ...leftovers.split("\n")]);
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (volumes) spawnSync("docker", ["volume", "rm", "-f", ...volumes.split("\n")]);
    spawnSync("docker", ["rm", "-fv", POSTGRES]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("signs in, creates with hangar new, opens through the gateway, pauses, resumes, renames and deletes", async () => {
    expect(hangar("login", brokerUrl, "--token", TOKEN).code).toBe(0);
    expect(hangarJson<{ id: string }>("whoami").id).toBe("alice");

    const connected = await fetch(`${brokerUrl}/v1/forges/github.test/token`, { method: "PUT", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ token: "pat-e2e" }) });
    expect(await connected.json()).toMatchObject({ connected: true, account: "alice-gh", via: "token" });

    const env = hangarJson<{ envId: string; name: string; state: string }>("new", "e2e-app", "--runtime", "echo");
    expect(env.state).toBe("ready");
    if (useRealBundle && bridgeGateway) {
      const container = `${PREFIX}-${env.envId}`;
      const read = (path: string) => spawnSync("docker", ["exec", container, "cat", path], { encoding: "utf8" }).stdout;
      expect(JSON.parse(read("/run/hangar/bootstrap.json")).forge).toMatchObject({ hosts: ["github.test"], lastRefreshAt: expect.any(String) });
      expect(read("/run/hangar/forge/gh/hosts.yml")).toContain('oauth_token: "pat-e2e"');
    }

    const connect = async () => {
      // open --json prints the endpoint it would open, its gateway token included.
      const echo = hangarJson<{ runtime: string; kind: string; url: string; token: string }>("open", "e2e-app", "echo");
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

    expect(hangarJson<{ state: string }>("pause", "e2e-app").state).toBe("paused");
    expect(hangarJson<{ state: string }>("resume", "e2e-app").state).toBe("ready");
    if (useRealBundle && bridgeGateway) {
      // The restart rotated the environment's credential; the new one works.
      const report = JSON.parse(spawnSync("docker", ["exec", `${PREFIX}-${env.envId}`, "cat", "/run/hangar/bootstrap.json"], { encoding: "utf8" }).stdout);
      expect(report.forge).toEqual({ hosts: ["github.test"], lastRefreshAt: expect.any(String) });
    }
    echo = await connect();
    expect((await fetch(echo.url.replace(/^ws/, "http"), { headers: { "x-hangar-token": echo.token } })).status).toBeLessThan(500);

    expect(hangarJson<{ name: string }>("rename", "e2e-app", "e2e-api").name).toBe("e2e-api");
    expect(hangarJson<{ items: { name: string }[] }>("list").items.map((e) => e.name)).toEqual(["e2e-api"]);
    expectOk(hangar("delete", "e2e-api", "--yes"));
    expect(hangar("delete", env.envId).code).toBe(3);
    expect(hangar("status", env.envId).code).toBe(3);
  }, 10 * 60_000);

  type Created = { envId: string; name: string; state: string; runtimes: { name: string }[]; running?: { name: string; kind: string; healthy: boolean }[] };
  type Report = { components?: { name: string; source: string }[] };
  const report = (envId: string): Report => JSON.parse(spawnSync("docker", ["exec", `${PREFIX}-${envId}`, "cat", "/run/hangar/bootstrap.json"], { encoding: "utf8" }).stdout) as Report;
  /** What connect lists to a client that names no runtime (the console, hangar open). */
  const endpoints = async (envId: string) => {
    const response = await fetch(`${brokerUrl}/v1/environments/${envId}:connect`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
    return ((await response.json()) as { endpoints: { runtime: string; url: string; token: string }[] }).endpoints;
  };
  const names = (list: { name: string }[] | undefined) => (list ?? []).map((r) => r.name);

  it.skipIf(!useRealBundle)("starts an environment with control alone: healthy, nothing to connect to, nothing but python and uv, and hangar run works", async () => {
    expect(hangar("login", brokerUrl, "--token", TOKEN).code).toBe(0);
    const env = hangarJson<Created>("new", "e2e-bare", "--runtime", "control");
    expect(env.state).toBe("ready");
    expect(names(env.runtimes)).toEqual(["control"]);
    expect(hangarJson<Created>("status", "e2e-bare").running).toEqual([{ name: "control", kind: "ws", healthy: true }]);
    expect(await endpoints(env.envId)).toEqual([]);
    expect(names(report(env.envId).components)).toEqual(["python", "uv"]);
    // Control runs as the environment's user, not root, and is all hangar run needs.
    const dev = spawnSync("docker", ["exec", `${PREFIX}-${env.envId}`, "id", "-u", "dev"], { encoding: "utf8" }).stdout.trim();
    const ran = hangar("run", "e2e-bare", "--", "id", "-u");
    expect([ran.code, ran.out.trim()]).toEqual([0, dev]);
    const uid = spawnSync("docker", ["exec", `${PREFIX}-${env.envId}`, "sh", "-c", 'for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline 2>/dev/null)" in *"$1$2"*) awk "/^Uid:/ {print \\$2}" $p/status;; esac; done | sort -u', "sh", "linux-x64/ha", "ngar environment control"], { encoding: "utf8" }).stdout.trim();
    expect(uid).toBe(dev);
    expectOk(hangar("delete", "e2e-bare", "--yes"));
  }, 5 * 60_000);

  it.skipIf(!useRealBundle)("runs the agent CLIs by default, and T3 Code and VS Code only when chosen", async () => {
    expect(hangar("login", brokerUrl, "--token", TOKEN).code).toBe(0);
    const plain = hangarJson<Created>("new", "e2e-plain");
    expect(names(plain.runtimes)).toEqual(["control", "agents"]);
    expect(names(report(plain.envId).components)).toEqual(["node", "claude-code", "codex", "opencode", "python", "uv"]);
    // What no chosen runtime needs is hidden from the container: T3 Code's and code-server's directories are empty.
    const listed = spawnSync("docker", ["exec", `${PREFIX}-${plain.envId}`, "sh", "-c", "ls -A /opt/hangar/components/t3 /opt/hangar/components/code-server 2>/dev/null | grep -v : | grep -c . || true"], { encoding: "utf8" }).stdout.trim();
    expect(listed).toBe("0");
    expect(await endpoints(plain.envId)).toEqual([]);
    expectOk(hangar("delete", "e2e-plain", "--yes"));

    if (existsSync(join(BUNDLE, "components/t3/t3"))) {
      const t3 = hangarJson<Created>("new", "e2e-t3", "--runtime", "t3-server");
      expect(names(t3.runtimes)).toEqual(["control", "t3-server"]);
      expect(hangarJson<Created>("status", "e2e-t3").running).toEqual([
        { name: "control", kind: "ws", healthy: true },
        { name: "agents", kind: "none", healthy: true },
        { name: "t3-server", kind: "ws", healthy: true },
      ]);
      expect((await endpoints(t3.envId)).map((e) => e.runtime)).toEqual(["t3-server"]);
      expectOk(hangar("delete", "e2e-t3", "--yes"));
    } else console.warn("this bundle has no T3 Code: the t3-server part is not run");

    if (existsSync(join(BUNDLE, "components/code-server/bin/code-server"))) {
      const code = hangarJson<Created>("new", "e2e-code", "--runtime", "code-server");
      expect(names(code.runtimes)).toEqual(["control", "code-server"]);
      expect(names(report(code.envId).components)).toEqual(["python", "uv", "code-server"]);
      expect((await endpoints(code.envId)).map((e) => e.runtime)).toEqual(["code-server"]);
      // open --json prints the endpoint it would open, its gateway token included.
      const { url, token } = hangarJson<{ url: string; token: string }>("open", "e2e-code", "code-server");
      expect(url).toContain(`/e/${code.envId}/code-server/`);
      const base = url.replace(/^ws/, "http");
      const health = await fetch(`${base}healthz`, { headers: { "x-hangar-token": token } });
      expect(health.status).toBe(200);
      const page = await fetch(`${base}?folder=/workspace`, { headers: { "x-hangar-token": token } });
      expect([page.status, (await page.text()).includes("vscode")]).toEqual([200, true]);
      // Why a share cannot leave out the control runtime and keep the account (next.md section 17): code-server
      // (like T3 Code and the agents) runs as the environment's user too, and its terminal is a shell as that user.
      const container = `${PREFIX}-${code.envId}`;
      const dev = spawnSync("docker", ["exec", container, "id", "-u", "dev"], { encoding: "utf8" }).stdout.trim();
      const uids = spawnSync("docker", ["exec", container, "sh", "-c", 'for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline 2>/dev/null)" in *"$1$2"*) awk "/^Uid:/ {print \\$2}" $p/status;; esac; done | sort -u', "sh", "code-se", "rver"], { encoding: "utf8" }).stdout.trim();
      expect(uids).toBe(dev);
      expectOk(hangar("delete", "e2e-code", "--yes"));
    } else console.warn("this bundle has no code-server (build it with --code-server): the code-server part is not run");
  }, 10 * 60_000);

  it.skipIf(!BALANCED)("ran on every broker and gateway, and the scheduler's ticks were answered", async () => {
    const api = await stats(brokerUrl);
    const gateway = await stats(gatewayUrl);
    console.log(`deployment: ${BROKERS} broker(s), background ${EXTERNAL_TICKS ? "external" : "in-process"}; API served ${JSON.stringify(api.served)}, gateway served ${JSON.stringify(gateway.served)}; ticks ok ${api.ticks.ok}, failed ${JSON.stringify(api.ticks.failed)}`);
    // Each broker and each gateway served part of the run.
    for (const counts of [api.served, gateway.served]) {
      expect(Object.keys(counts).length).toBe(BROKERS);
      for (const n of Object.values(counts)) expect(n).toBeGreaterThan(0);
    }
    if (EXTERNAL_TICKS) {
      expect(api.ticks.failed).toEqual([]);
      expect(api.ticks.ok).toBeGreaterThan(5);
      // A wrong secret is refused.
      const refused = await fetch(`${brokerUrl}/internal/tick/reap`, { method: "POST", headers: { authorization: "Bearer not-the-secret" } });
      expect(refused.status).toBe(401);
    }
  });
});
