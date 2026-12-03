import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { WebSocket } from "ws";
import { startPostgresContainer } from "../apps/broker/src/testkit.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { assertFreshBundle } from "../packages/bundle/src/source.ts";

/**
 * T3 Code inside a real Hangar environment, from an image that has no Node, T3 Code or agent CLIs:
 * the bundle provides all of them. Opt in with a T3 Code linux-x64 archive (built from a checkout with
 * `node scripts/build-cli-archive.ts --platform linux --arch x64 ...`, or a release download):
 *
 *   HANGAR_E2E_T3_ARCHIVE=/path/t3-<v>-linux-x64.tar.gz bun test test/t3.test.ts
 *
 * or with a bundle already built with it (`HANGAR_E2E_T3_BUNDLE=packages/bundle/dist/opt/hangar`).
 */

const ROOT = resolve(import.meta.dirname, "..");
const ARCHIVE = process.env.HANGAR_E2E_T3_ARCHIVE;
const PREBUILT = process.env.HANGAR_E2E_T3_BUNDLE && resolve(process.env.HANGAR_E2E_T3_BUNDLE);
const IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
const PREFIX = `hangar-test-t3-${process.pid}`;
const POSTGRES = `hangar-test-t3-pg-${process.pid}`;
const TOKEN = "t3-e2e-token-0123456789abcdef";
const PROJECT = "github.com/acme/app";

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const bridgeGateway = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";
const enabled = dockerOk && !!bridgeGateway && (!!ARCHIVE || (!!PREBUILT && existsSync(join(PREBUILT, "components/t3/t3"))));

const processes: ChildProcess[] = [];
let dir = "";
let brokerUrl = "";

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${brokerUrl}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

interface Env {
  envId: string;
  state: string;
  message?: string;
  labels?: Record<string, string>;
}

async function createReady(body: unknown): Promise<Env> {
  const created = await api<Env>("POST", "/environments", body);
  return waitFor(`${created.envId} to be ready`, async () => {
    const env = await api<Env>("GET", `/environments/${created.envId}`);
    if (env.state === "failed") throw new Error(`${env.envId} failed: ${env.message}`);
    return env.state === "ready" ? env : undefined;
  }, 5 * 60_000);
}

const dockerExec = (container: string, args: string[], user?: string) =>
  spawnSync("docker", ["exec", ...(user ? ["-u", user] : []), container, ...args], { encoding: "utf8" });

describe.skipIf(!enabled)("T3 Code in a Hangar environment", () => {
  let bundle = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "hangar-t3-e2e-"));
    if (PREBUILT) await assertFreshBundle(PREBUILT, { runtimes: ["t3-server"] });
    bundle = PREBUILT ?? (await buildBundle({ t3: { archive: resolve(ARCHIVE!) }, outDir: join(dir, "bundle") })).root;
    const databaseUrl = await startPostgresContainer(POSTGRES);
    const [brokerPort, gatewayPort] = [await freePort(), await freePort()];
    brokerUrl = `http://127.0.0.1:${brokerPort}`;
    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates/default.jsonc"), JSON.stringify({ image: IMAGE, remoteUser: "dev" }));
    writeFileSync(
      join(dir, "broker.yaml"),
      JSON.stringify({
        instanceName: "t3-e2e",
        publicUrl: brokerUrl,
        gatewayUrl: `ws://127.0.0.1:${gatewayPort}`,
        // Both on 127.0.0.1: the suite's sign-ins are its own.
        allowSharedHost: true,
        // T3 Code fetches the assertion keys from inside the environment.
        listen: { host: "0.0.0.0", port: brokerPort },
        environmentBrokerUrl: `http://${bridgeGateway}:${brokerPort}`,
        dataDir: join(dir, "data"),
        database: { url: databaseUrl },
        auth: { tokens: { [TOKEN]: { user: "alice" } } },
        providers: {
          docker: {
            cli: [process.execPath, join(ROOT, "apps/cli/src/bin.ts"), "provider", "serve", "docker"],
            env: { HANGAR_DOCKER_BUNDLE_DIR: bundle, HANGAR_DOCKER_NAME_PREFIX: PREFIX, HANGAR_DOCKER_NETWORKS: JSON.stringify({ open: "bridge" }), PATH: process.env.PATH ?? "" },
          },
        },
        templates: join(dir, "templates"),
        gatewaySecret: "t3-e2e-gateway-secret-0123456789",
        gateway: { listen: { host: "127.0.0.1", port: gatewayPort } },
      }),
    );
    for (const command of [["server", "start"], ["gateway", "start"]]) {
      const child = spawn(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), ...command, ...(command[0] === "server" ? ["--no-gateway"] : []), "--config", join(dir, "broker.yaml")], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
      processes.push(child);
    }
    await waitFor("the broker", async () => ((await fetch(`${brokerUrl}/healthz`)).ok ? true : undefined), 30_000);
    await waitFor("the gateway", async () => ((await fetch(`http://127.0.0.1:${gatewayPort}/healthz`)).ok ? true : undefined), 30_000);
  }, 10 * 60_000);

  afterAll(() => {
    for (const child of processes) child.kill("SIGTERM");
    for (const kind of [["ps", "-aq"], ["volume", "ls", "-q"]] as const) {
      const ids = spawnSync("docker", [...kind, "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
      if (ids) spawnSync("docker", [kind[0] === "ps" ? "rm" : "volume", ...(kind[0] === "ps" ? ["-fv"] : ["rm", "-f"]), ...ids.split("\n")]);
    }
    spawnSync("docker", ["rm", "-fv", POSTGRES]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("serves T3 Code from the bundle, signs the owner in through the gateway, and reports activity", async () => {
    // The image provides none of it.
    const bare = spawnSync("docker", ["run", "--rm", IMAGE, "sh", "-c", "command -v node t3 claude codex opencode"], { encoding: "utf8" });
    expect(bare.stdout.trim()).toBe("");

    const labels = { "t3code.project": PROJECT, "t3code.template": "" };
    const env = await createReady({ runtimes: ["t3-server"], labels });
    const container = `${PREFIX}-${env.envId}`;

    // The agent CLIs come from the bundle, on PATH for login shells.
    const versions = dockerExec(container, ["sh", "-lc", "claude --version && codex --version && opencode --version"], "dev");
    expect(versions.status, versions.stderr).toBe(0);
    expect(versions.stdout).toMatch(/Claude Code/);
    expect(versions.stdout).toMatch(/codex-cli/);

    const { endpoints } = await api<{ endpoints: { runtime: string; kind: string; url: string; token: string }[] }>("POST", `/environments/${env.envId}:connect`);
    const t3 = endpoints.find((e) => e.runtime === "t3-server" && e.kind === "ws")!;
    expect(t3.url).toContain(`/e/${env.envId}/t3-server/`);
    const http = t3.url.replace(/^ws/, "http");
    const gateway = { "x-hangar-token": t3.token };

    // The gateway forwards its verified assertion (replacing any the client sends); T3 Code checks it against the broker's keys.
    const signIn = await fetch(`${http}api/auth/hangar`, { method: "POST", headers: { ...gateway, "x-hangar-assertion": "forged" } });
    expect(signIn.status, await signIn.clone().text()).toBe(200);
    const { credential } = (await signIn.json()) as { credential: string };
    expect(credential).toEqual(expect.any(String));

    // What T3 clients do with the pairing credential: exchange it, mint a WebSocket ticket, open /ws.
    const exchange = await fetch(`${http}oauth/token`, {
      method: "POST",
      headers: { ...gateway, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: credential,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }),
    });
    expect(exchange.status, await exchange.clone().text()).toBe(200);
    const { access_token: accessToken } = (await exchange.json()) as { access_token: string };
    const authed = { ...gateway, authorization: `Bearer ${accessToken}` };
    const session = (await (await fetch(`${http}api/auth/session`, { headers: authed })).json()) as { authenticated: boolean };
    expect(session.authenticated).toBe(true);
    // The credential is one-time.
    expect((await fetch(`${http}oauth/token`, { method: "POST", headers: { ...gateway, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: credential, subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap", requested_token_type: "urn:ietf:params:oauth:token-type:access_token" }) })).status).toBeGreaterThanOrEqual(400);

    const ticket = await fetch(`${http}api/auth/websocket-ticket/rpc`, { method: "POST", headers: authed });
    expect(ticket.status, await ticket.clone().text()).toBe(200);
    const { ticket: wsTicket } = (await ticket.json()) as { ticket: string };
    const descriptor = (await (await fetch(`${http}.well-known/t3/environment`, { headers: gateway })).json()) as { serverVersion: string; orchestrationProtocolVersion: number };
    // The T3 Code the bundle carries (a checkout's build adds a -dev suffix to the server's version).
    const bundled = (JSON.parse(readFileSync(join(bundle, "runtimes/t3-server/runtime.json"), "utf8")) as { version: string }).version;
    expect(bundled.startsWith(descriptor.serverVersion)).toBe(true);
    const ws = new URL(`${t3.url}ws`);
    ws.searchParams.set("wsTicket", wsTicket);
    ws.searchParams.set("orchestrationProtocol", String(descriptor.orchestrationProtocolVersion));
    const socket = new WebSocket(ws, { headers: gateway });
    await new Promise<void>((done, fail) => {
      socket.on("open", () => done());
      socket.on("unexpected-response", (_request, response) => fail(new Error(`upgrade refused: ${response.statusCode}`)));
      socket.on("error", fail);
    });
    // One RPC round trip on the authenticated socket.
    const probe = new Promise<{ exit: { _tag: string } }>((done) =>
      socket.on("message", (data) => {
        const message = JSON.parse(String(data)) as { _tag: string; requestId?: string; exit: { _tag: string } };
        if (message._tag === "Exit" && message.requestId === "1") done(message);
      }),
    );
    socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] }));
    expect((await probe).exit._tag).toBe("Success");
    socket.close();

    // The busy signal: T3 Code gets the activity file (its environ is readable only by its own user), and a touch moves bootstrap.json's activeAt.
    const t3Env = dockerExec(container, ["sh", "-c", 'for p in /proc/[0-9]*; do [ "$p" = "/proc/$$" ] && continue; if grep -q "components/t3/t3" "$p/cmdline" 2>/dev/null; then tr "\\0" "\\n" < "$p/environ"; exit 0; fi; done; exit 1'], "dev");
    expect(t3Env.stdout).toContain("HANGAR_ACTIVITY_FILE=/run/hangar/activity/t3-server");
    const touchedAt = Date.now();
    expect(dockerExec(container, ["sh", "-c", "date -u +%FT%TZ > /run/hangar/activity/t3-server"], "dev").status).toBe(0);
    const activeAt = await waitFor("activeAt to advance", async () => {
      const report = JSON.parse(dockerExec(container, ["cat", "/run/hangar/bootstrap.json"]).stdout) as { activeAt?: string };
      return report.activeAt && Date.parse(report.activeAt) >= touchedAt - 1000 ? report.activeAt : undefined;
    }, 90_000);
    expect(Date.parse(activeAt)).toBeGreaterThanOrEqual(touchedAt - 1000);

    // Per-project reuse: T3 Code finds the project's environment by its labels.
    const other = await createReady({ runtimes: ["echo"], labels: { "t3code.project": "github.com/acme/other", "t3code.template": "" } });
    const query = new URLSearchParams([["label", `t3code.project=${PROJECT}`], ["label", "t3code.template="]]);
    const { items } = await api<{ items: Env[] }>("GET", `/environments?${query}`);
    expect(items.map((item) => item.envId)).toEqual([env.envId]);
    expect(items[0]!.labels).toMatchObject(labels);

    await api("DELETE", `/environments/${other.envId}`);
    await api("DELETE", `/environments/${env.envId}`);
  }, 10 * 60_000);
});
