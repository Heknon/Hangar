import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { startFakeIdp, type FakeIdp } from "../apps/broker/src/fake-idp.ts";
import { postgresDb } from "../apps/broker/src/broker/db.ts";
import { startPostgresContainer } from "../apps/broker/src/testkit.ts";
import { bundleFunction } from "../deploy/vercel/build-static.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { unusedPort } from "../packages/core/src/test-ports.ts";

/**
 * The hosted control plane as Vercel runs it, simulated (docs/operations/hosted.md, "What is verified where").
 * Three deployments, each served by test/vercel-sim.ts from vercel.json and the function bundle `vercel:build`
 * makes: production (Vercel Cron calling the ticks over HTTP with CRON_SECRET), dev (the sign-in redirect proxy)
 * and a preview, both behind Deployment Protection. Every function instance is a container with a read-only root
 * and a tmpfs /tmp, serves a batch of requests and is retired, and is killed at maxDuration. Postgres is reached
 * through PgBouncer in transaction mode (Neon's pooler) and migrated over the direct URL by db:migrate:deploy;
 * S3 is MinIO; Google is the fake identity provider. A real `islet agent` runs the Docker provider and a memory
 * provider whose create takes 90 seconds.
 *
 * Needs Docker; skipped cleanly without it.
 */

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "apps/cli/src/bin.ts");
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const RUN = `${process.pid}-${randomBytes(3).toString("hex")}`;
const PG = `islet-test-sim-pg-${RUN}`;
const PGB = `islet-test-sim-pgbouncer-${RUN}`;
const MINIO = `islet-test-sim-minio-${RUN}`;
const PREFIX = `islet-test-sim-${RUN}`;
const IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
const BYPASS = `bypass-${randomBytes(12).toString("hex")}`;
const CRON_SECRET = `cron-${randomBytes(16).toString("hex")}`;
const PERSON = { sub: "g-sim-1", email: "ada@example.test", email_verified: true, name: "Ada" };
const bridgeGateway = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";

let dir = "";
let idp: FakeIdp | undefined;
const children: ChildProcess[] = [];
let agent: ChildProcess | undefined;
const sites: Record<"production" | "dev" | "preview" | "quiet", { url: string; port: number; log: string }> = {} as never;
let token = "";
let agentStore = "";
let slowState = "";
let minioUrl = "";

/** S3 requests MinIO has served, by API (GetObject, PutObject, ...), from its Prometheus metrics. */
async function s3Requests(): Promise<Record<string, number>> {
  const text = await (await fetch(`${minioUrl}/minio/v2/metrics/cluster`)).text();
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^minio_s3_requests_total\{[^}]*api="([^"]+)"[^}]*\} ([0-9.e+]+)$/.exec(line);
    if (m) out[m[1]!] = (out[m[1]!] ?? 0) + Number(m[2]);
  }
  return out;
}

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });

function islet(...args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ISLET_CONFIG: join(dir, "cli.json") }, timeout: 5 * 60_000 });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Thrown from an `until` check to stop waiting at once. */
class GiveUp extends Error {}

async function until<T>(what: string, check: () => Promise<T | undefined> | T | undefined, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(check).catch((error: unknown) => {
      if (error instanceof GiveUp) throw error;
      return undefined;
    });
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(500);
  }
}

type Env = { envId: string; name: string; state: string; provider: string };
type Answer<T> = { status: number; body: T; headers: Headers };

/** The API with the session's token, as a script calls it on production. */
async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, site = sites.production): Promise<Answer<T>> {
  const response = await fetch(`${site.url}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {}
  return { status: response.status, body: parsed as T, headers: response.headers };
}

const sim = async (path: string, method = "GET", site = sites.production): Promise<unknown> => {
  const text = await (await fetch(`${site.url}${path}`, { method })).text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

function startSite(name: keyof typeof sites, env: Record<string, string>, options: { crons?: boolean; protect?: boolean; host?: string }) {
  const config = {
    name,
    listen: { host: options.host ?? "127.0.0.1", port: sites[name].port },
    repo: ROOT,
    bun: process.execPath,
    image: IMAGE,
    env,
    instances: 2,
    batch: 25,
    ...(options.crons ? { crons: { minuteMs: 2000 } } : {}),
    ...(options.protect ? { protect: BYPASS } : {}),
  };
  const file = join(dir, `sim-${name}.json`);
  writeFileSync(file, JSON.stringify(config));
  const out = createWriteStream(sites[name].log, { flags: "a" });
  const child = spawn(process.execPath, [join(ROOT, "test/vercel-sim.ts"), file], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.pipe(out);
  child.stderr!.pipe(out);
  children.push(child);
}

const cookieOf = (response: Response, match: RegExp) => {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const [key, ...value] = pair!.split("=");
    if (match.test(key!)) return { name: key!, value: value.join("=") };
  }
  return undefined;
};

/** A browser signing in with Google (the fake), starting at `start`; protected sites get the bypass, as a signed-in Vercel member would. */
async function browserSignIn(start: (typeof sites)[keyof typeof sites], via: (typeof sites)[keyof typeof sites]) {
  const bypass = { "x-vercel-protection-bypass": BYPASS };
  const begun = await fetch(`${start.url}/v1/auth/oidc/google/start?return=/environments`, { redirect: "manual", headers: bypass });
  expect(begun.status).toBe(302);
  const flow = cookieOf(begun, /oidc/)!;
  const authorize = new URL(begun.headers.get("location")!);
  expect(authorize.searchParams.get("redirect_uri")).toBe(`${via.url}/api/auth/callback/google`);
  const back = new URL((await fetch(authorize, { redirect: "manual" })).headers.get("location")!);
  let callback = back;
  if (start !== via) {
    // The proxy (dev) sends the browser on to the deployment that started it, query unchanged.
    const forwarded = await fetch(back, { redirect: "manual", headers: bypass });
    expect(forwarded.status).toBe(302);
    callback = new URL(forwarded.headers.get("location")!);
    expect(callback.origin).toBe(start.url);
    expect(callback.search).toBe(back.search);
  }
  const done = await fetch(callback, { redirect: "manual", headers: { ...bypass, cookie: `${flow.name}=${flow.value}` } });
  expect(done.status).toBe(302);
  expect(done.headers.get("location")).toBe("/environments");
  return cookieOf(done, /session/)!;
}

describe.skipIf(!dockerOk)("the hosted control plane, simulated as Vercel runs it", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "islet-vercel-sim-"));
    bundleFunction();
    const bundle = (await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root;

    // Postgres, with a database per deployment as Neon gives a branch per deployment; PgBouncer in transaction mode.
    const direct = await startPostgresContainer(PG);
    const pgPort = new URL(direct).port;
    for (const db of ["dev", "preview", "quiet"]) expect(docker("exec", PG, "psql", "-U", "postgres", "-c", `create database ${db}`).status).toBe(0);
    // No autovacuum: its own transactions would count in pg_stat_database beside the control plane's, which the
    // measurements here are about (Neon runs it only while the compute is awake anyway).
    expect(docker("exec", PG, "psql", "-U", "postgres", "-c", "alter system set autovacuum = off").status).toBe(0);
    expect(docker("exec", PG, "psql", "-U", "postgres", "-c", "select pg_reload_conf()").status).toBe(0);
    const pgbPort = await unusedPort();
    expect(docker("run", "-d", "--name", PGB, "--network", "host", "-e", "DB_HOST=127.0.0.1", "-e", `DB_PORT=${pgPort}`, "-e", "DB_USER=postgres", "-e", "DB_PASSWORD=islet", "-e", "POOL_MODE=transaction", "-e", `LISTEN_PORT=${pgbPort}`, "-e", "AUTH_TYPE=scram-sha-256", "-e", "MAX_CLIENT_CONN=500", "-e", "DEFAULT_POOL_SIZE=10", "mirror.gcr.io/edoburu/pgbouncer:latest").status).toBe(0);
    const pooled = (db: string) => `postgres://postgres:islet@127.0.0.1:${pgbPort}/${db}`;
    const unpooled = (db: string) => `postgres://postgres:islet@127.0.0.1:${pgPort}/${db}`;
    await until("PgBouncer", async () => {
      const probe = postgresDb(pooled("islet"), { max: 1, pooler: "transaction" } as never);
      try {
        await probe.query("select 1");
        return true;
      } finally {
        await probe.close();
      }
    }, 60_000);

    // MinIO, with the bucket the kit would have made.
    const minioPort = await unusedPort();
    const minioConsole = await unusedPort();
    expect(docker("run", "-d", "--name", MINIO, "--network", "host", "-e", "MINIO_ROOT_USER=sim-access", "-e", "MINIO_ROOT_PASSWORD=sim-secret-0123456789", "-e", "MINIO_DEFAULT_BUCKETS=islet", "-e", "MINIO_PROMETHEUS_AUTH_TYPE=public", "-e", `MINIO_API_PORT_NUMBER=${minioPort}`, "-e", `MINIO_CONSOLE_PORT_NUMBER=${minioConsole}`, "mirror.gcr.io/bitnamilegacy/minio:2024.11.7").status).toBe(0);
    // The image starts MinIO, makes the bucket, stops it and starts it again: wait for the second start.
    await until("MinIO", async () => ((({ stdout, stderr }) => `${stdout}${stderr}`)(docker("logs", MINIO)).includes("** Starting MinIO **") && (await fetch(`http://127.0.0.1:${minioPort}/minio/health/live`).catch(() => undefined))?.ok ? true : undefined), 90_000);
    minioUrl = `http://127.0.0.1:${minioPort}`;

    // The kit runs db:migrate:deploy over the direct URL before each deploy.
    for (const db of ["islet", "dev", "preview", "quiet"]) {
      const migrated = spawnSync(process.execPath, ["run", "db:migrate:deploy"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, DATABASE_URL_UNPOOLED: unpooled(db), DATABASE_URL: "" } });
      expect(migrated.status, migrated.stderr).toBe(0);
      expect(migrated.stdout).toContain("applied migrations");
    }

    idp = await startFakeIdp({ clientId: "sim-google-client", clientSecret: "sim-google-secret-0123456789", person: PERSON });
    for (const name of ["production", "dev", "preview", "quiet"] as const) {
      const port = await unusedPort();
      sites[name] = { port, url: name === "preview" ? `http://127.0.0.1:${port}` : `http://localhost:${port}`, log: join(dir, `${name}.log`) };
    }
    const common = (db: string, secret: string, prefix: string) => ({
      ISLET_PROFILE: "vercel",
      DATABASE_URL: pooled(db),
      DATABASE_URL_UNPOOLED: unpooled(db),
      S3_BUCKET: "islet",
      S3_REGION: "us-east-1",
      S3_PREFIX: prefix,
      S3_ENDPOINT: `http://127.0.0.1:${minioPort}`,
      S3_ACCESS_KEY_ID: "sim-access",
      S3_SECRET_ACCESS_KEY: "sim-secret-0123456789",
      AUTH_SECRET: "sim-auth-secret-shared-by-dev-and-previews",
      AUTH_GOOGLE_ID: "sim-google-client",
      AUTH_GOOGLE_SECRET: "sim-google-secret-0123456789",
      AUTH_GOOGLE_ISSUER: idp!.issuer,
      ISLET_ENCRYPTION_SECRET: secret,
      ISLET_GATEWAY_SECRET: `gateway-${secret}`,
    });
    const production = "p".repeat(24) + randomBytes(12).toString("hex");
    const other = "n".repeat(24) + randomBytes(12).toString("hex");
    startSite("production", { ...common("islet", production, ""), APP_ENV: "production", APP_URL: sites.production.url, AUTH_URL: sites.production.url, CRON_SECRET, ...(bridgeGateway ? { ISLET_ENVIRONMENT_BROKER_URL: `http://${bridgeGateway}:${sites.production.port}` } : {}) }, { crons: true, host: bridgeGateway ? "0.0.0.0" : "127.0.0.1" });
    startSite("dev", { ...common("dev", other, "dev/"), APP_ENV: "dev", APP_URL: sites.dev.url, AUTH_URL: sites.dev.url, AUTH_REDIRECT_PROXY_URL: `${sites.dev.url}/api/auth` }, { protect: true });
    // A preview has no APP_URL on Vercel (its branch URL is https); here it is plain http on 127.0.0.1.
    startSite("preview", { ...common("preview", other, "preview/pr-1/"), APP_ENV: "preview", APP_URL: sites.preview.url, AUTH_REDIRECT_PROXY_URL: `${sites.dev.url}/api/auth` }, { protect: true });
    // A second production deployment no agent ever joins, on a database of its own: its crons find nothing to do.
    startSite("quiet", { ...common("quiet", production, "quiet/"), APP_ENV: "production", APP_URL: sites.quiet.url, AUTH_URL: sites.quiet.url, CRON_SECRET }, { crons: true });
    for (const site of Object.values(sites)) await until(`${site.url}`, async () => ((await fetch(`${site.url}/__sim`)).ok ? true : undefined), 30_000);

    agentStore = join(dir, "agent-snapshots");
    slowState = join(dir, "slow.json");
    const gatewayPort = await unusedPort();
    const snapshotPort = await unusedPort();
    writeFileSync(
      join(dir, "agent.yaml"),
      [
        "providers:",
        "  slow:",
        `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, memory]`,
        `    env: { ISLET_MEMORY_STATE: ${JSON.stringify(slowState)}, ISLET_MEMORY_SLOW: "create:90000" }`,
        "  docker:",
        `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, docker]`,
        `    env: { ISLET_DOCKER_BUNDLE_DIR: ${JSON.stringify(bundle)}, ISLET_DOCKER_NAME_PREFIX: ${JSON.stringify(PREFIX)}, ISLET_DOCKER_NETWORKS: '{"open":"bridge"}', PATH: ${JSON.stringify(process.env.PATH ?? "")} }`,
        "gateway:",
        `  listen: { host: 127.0.0.1, port: ${gatewayPort} }`,
        "snapshots:",
        `  listen: { host: ${bridgeGateway ? "0.0.0.0" : "127.0.0.1"}, port: ${snapshotPort} }`,
        `  url: http://${bridgeGateway || "127.0.0.1"}:${snapshotPort}`,
        `  store: { name: disk, filesystem: { dir: ${JSON.stringify(agentStore)} } }`,
        "",
      ].join("\n"),
    );
  }, 15 * 60_000);

  afterAll(async () => {
    agent?.kill("SIGKILL");
    for (const child of children) child.kill("SIGTERM");
    await Bun.sleep(500);
    for (const child of children) child.kill("SIGKILL");
    await idp?.close();
    const ours = docker("ps", "-a", "--format", "{{.Names}}").stdout.split("\n").filter((n) => n.startsWith(PREFIX) || n.startsWith("islet-sim-") && children.some((c) => n.includes(`-${c.pid}-`)));
    if (ours.length) docker("rm", "-fv", ...ours);
    const volumes = docker("volume", "ls", "-q", "--filter", `name=${PREFIX}`).stdout.trim();
    if (volumes) docker("volume", "rm", "-f", ...volumes.split("\n"));
    docker("rm", "-fv", PG, PGB, MINIO);
    if (dir && !process.env.ISLET_KEEP_SIM) rmSync(dir, { recursive: true, force: true });
  });

  it("serves the API from the function and everything else as static output", async () => {
    const health = await fetch(`${sites.production.url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });
    expect((await fetch(`${sites.production.url}/environments`)).headers.get("x-sim-static")).toBe("/console.html");
    expect((await fetch(`${sites.production.url}/`)).headers.get("x-sim-static")).toBe("/site/index.html");
    expect((await fetch(`${sites.production.url}/`, { headers: { cookie: "__Host-islet_session=x" } })).headers.get("x-sim-static")).toBe("/console.html");
    const wellKnown = (await (await fetch(`${sites.production.url}/.well-known/islet`)).json()) as { mode: string };
    expect(wellKnown.mode).toBe("cloud");
  }, 120_000);

  it("runs the ticks only when Vercel Cron calls them with CRON_SECRET, on production only", async () => {
    expect((await fetch(`${sites.production.url}/internal/tick/reap`)).status).toBe(401);
    expect((await fetch(`${sites.production.url}/internal/tick/reap`, { headers: { authorization: "Bearer wrong-secret-0123456789abcdef" } })).status).toBe(401);
    // Readiness says whether the scheduler calls: ok on production once Cron has, or idle once its ticks skip
    // Postgres (no agent online yet, nothing due: jobs that never ran then wait for work); off where the kit gives
    // no secret.
    await until("production's ticks", async () => {
      const ready = (await (await fetch(`${sites.production.url}/readyz`)).json()) as { ticks?: { state: string } };
      return ready.ticks?.state === "ok" || ready.ticks?.state === "idle" ? true : undefined;
    }, 120_000);
    const dev = (await (await fetch(`${sites.dev.url}/readyz`, { headers: { "x-vercel-protection-bypass": BYPASS } })).json()) as { ready: boolean; ticks?: { state: string } };
    expect(dev).toMatchObject({ ready: true, ticks: { state: "off" } });
    expect((await sim("/__sim")) as { cronFailures: string[] }).toMatchObject({ cronFailures: [] });
  }, 180_000);

  it("lets Postgres idle while no agent is online and nothing is due: Cron's ticks answer from the marker in S3", async () => {
    const quiet = sites.quiet;
    const xact = () => Number(docker("exec", PG, "psql", "-U", "postgres", "-d", "postgres", "-tAc", "select xact_commit + xact_rollback from pg_stat_database where datname = 'quiet'").stdout.trim());
    const tick = async () => (await (await fetch(`${quiet.url}/internal/tick/reap`, { headers: { authorization: `Bearer ${CRON_SECRET}` } })).json()) as { ran: boolean; reason?: string };
    // The first ticks run and write the marker (MinIO takes the conditional writes); then they skip.
    await until("the quiet deployment's ticks to skip Postgres", async () => ((await tick()).reason === "idle" ? true : undefined), 60_000);
    // Readiness never calls skipped ticks stale: "ok" while the jobs last ran within twice their interval (real
    // minutes, whatever Cron's pace here), "idle" after.
    const ready = (await (await fetch(`${quiet.url}/readyz`)).json()) as { ready: boolean; ticks: { state: string } };
    expect(ready.ready).toBe(true);
    expect(["ok", "idle"]).toContain(ready.ticks.state);
    // Postgres counts an idle connection's transactions up to 10 s late: readiness's own are in before the baseline.
    await Bun.sleep(12_000);
    const before = { xact: xact(), crons: ((await sim("/__sim", "GET", quiet)) as { cronCalls: number }).cronCalls };
    // Cron calls every job every 2 s here: 10 s of it, none reaching Postgres.
    await Bun.sleep(10_000);
    const after = { xact: xact(), crons: ((await sim("/__sim", "GET", quiet)) as { cronCalls: number }).cronCalls };
    expect(after.crons - before.crons).toBeGreaterThan(20);
    expect(after.xact - before.xact).toBe(0);

    // Any request that may make work (here one refused for want of a token) makes the next tick use Postgres.
    await sim("/__sim/crons?on=0", "POST", quiet);
    expect((await fetch(`${quiet.url}/v1/environments`)).status).toBe(401);
    const marked = xact();
    expect((await tick()).reason).not.toBe("idle");
    await until("the tick's transactions in pg_stat_database", () => (xact() > marked ? true : undefined), 20_000);
    // That tick computed the due time again: idle once more.
    expect((await tick()).reason).toBe("idle");
    await sim("/__sim/crons?on=1", "POST", quiet);
  }, 150_000);

  it("signs in with Google on production, and on a preview through the dev deployment's callback", async () => {
    // Dev and previews are behind Deployment Protection.
    expect((await fetch(`${sites.preview.url}/healthz`)).status).toBe(401);
    const previewSession = await browserSignIn(sites.preview, sites.dev);
    const view = await fetch(`${sites.preview.url}/v1/auth/session`, { headers: { "x-vercel-protection-bypass": BYPASS, cookie: `${previewSession.name}=${previewSession.value}` } });
    expect(view.status).toBe(200);
    expect(((await view.json()) as { user: { email: string } }).user.email).toBe(PERSON.email);
    expect(idp!.tokenRequests.at(-1)?.get("redirect_uri")).toBe(`${sites.dev.url}/api/auth/callback/google`);

    const session = await browserSignIn(sites.production, sites.production);
    const asCookie = (method: string, path: string, csrf?: string, body?: unknown) =>
      fetch(`${sites.production.url}${path}`, { method, headers: { cookie: `${session.name}=${session.value}`, ...(csrf ? { "x-islet-csrf": csrf } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const { csrf } = (await (await asCookie("GET", "/v1/auth/session")).json()) as { csrf: string };
    const made = await asCookie("POST", "/v1/me/tokens", csrf, { name: "sim" });
    expect(made.status).toBe(201);
    token = ((await made.json()) as { token: string }).token;
    expect(islet("login", sites.production.url, "--token", token).code).toBe(0);

    // An unverified email is refused.
    idp!.person = { ...PERSON, sub: "g-sim-2", email: "eve@example.test", email_verified: false };
    const begun = await fetch(`${sites.production.url}/v1/auth/oidc/google/start?return=/`, { redirect: "manual" });
    const flow = cookieOf(begun, /oidc/)!;
    const back = (await fetch(new URL(begun.headers.get("location")!), { redirect: "manual" })).headers.get("location")!;
    const refused = await fetch(back, { redirect: "manual", headers: { cookie: `${flow.name}=${flow.value}` } });
    expect(decodeURIComponent(refused.headers.get("location") ?? "")).toContain("has not verified this account's email address");
    idp!.person = PERSON;
  }, 180_000);

  it("enrolls an agent, which reaches a protected control plane with the bypass header too", async () => {
    const enrollment = await call<{ token: string }>("POST", "/v1/agents/enrollments", {});
    expect(enrollment.status).toBe(201);
    const out = createWriteStream(join(dir, "agent.log"), { flags: "a" });
    agent = spawn(process.execPath, [CLI, "agent", "start", "--config", join(dir, "agent.yaml"), "--state-dir", join(dir, "agent-state"), "--control-plane", sites.production.url, "--enroll", enrollment.body.token, "--name", "sim-agent"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    agent.stdout!.pipe(out);
    agent.stderr!.pipe(out);
    await until("the agent to be online", async () => {
      const { items } = (await call<{ items: { online: boolean; providers: unknown[] }[] }>("GET", "/v1/agents")).body;
      return items.some((a) => a.online && a.providers.length === 2) ? true : undefined;
    });
    // The CLI against the protected dev deployment: refused without the header, discovered with it.
    const config = join(dir, "cli-dev.json");
    const withoutHeader = spawnSync(process.execPath, [CLI, "login", sites.dev.url, "--token", "islt_unused"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ISLET_CONFIG: config } });
    expect(withoutHeader.status).not.toBe(0);
    expect(withoutHeader.stderr).toContain("401");
    const withHeader = spawnSync(process.execPath, [CLI, "login", sites.dev.url, "--token", "islt_unused"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ISLET_CONFIG: config, ISLET_CONTROL_PLANE_HEADERS: JSON.stringify({ "x-vercel-protection-bypass": BYPASS }) } });
    expect(withHeader.stderr).not.toContain("401");
    expect(`${withHeader.stdout}${withHeader.stderr}`).not.toContain(BYPASS);
  }, 180_000);

  it("measures what one idle agent costs: function requests, their time, Postgres statements and S3 requests per minute", async () => {
    const stats = async () => {
      const counters = (await sim("/__sim")) as { functionRequests: number; cronCalls: number; paths: Record<string, number>; pathMs: Record<string, number>; answeredBySignal: number };
      const xact = docker("exec", PG, "psql", "-U", "postgres", "-tAc", "select xact_commit + xact_rollback from pg_stat_database where datname = 'islet'").stdout.trim();
      return { at: Date.now(), functions: counters.functionRequests, crons: counters.cronCalls, xact: Number(xact), paths: counters.paths, pathMs: counters.pathMs, bySignal: counters.answeredBySignal, s3: await s3Requests() };
    };
    // Cron is paused for the measurement, here and on the quiet deployment (which shares the bucket): the
    // simulation calls it every 2 s, not once a minute.
    await fetch(`${sites.production.url}/__sim/crons?on=0`, { method: "POST" });
    await fetch(`${sites.quiet.url}/__sim/crons?on=0`, { method: "POST" });
    // Postgres logs every statement, with its database, for the measurement: pg_stat_database's transaction count
    // also moves with no statement run (pgbouncer's checks, statistics flushed late), so statements are counted.
    docker("exec", PG, "psql", "-U", "postgres", "-c", "alter system set log_statement = 'all'", "-c", "alter system set log_line_prefix = '%m [%p] db=%d '", "-c", "select pg_reload_conf()");
    // ISLET_SIM_TRACE=<file>: also every S3 request, from MinIO's trace.
    const trace = process.env.ISLET_SIM_TRACE;
    const s3Trace = trace ? spawn("docker", ["exec", MINIO, "sh", "-c", `mc alias set sim ${minioUrl} sim-access sim-secret-0123456789 >/dev/null && exec mc admin trace sim`], { stdio: ["ignore", "pipe", "pipe"] }) : undefined;
    if (s3Trace && trace) s3Trace.stdout!.pipe(createWriteStream(`${trace}.s3`));
    const logSince = new Date().toISOString();
    await Bun.sleep(3000);
    const before = await stats();
    await Bun.sleep(120_000);
    const after = await stats();
    await fetch(`${sites.production.url}/__sim/crons?on=1`, { method: "POST" });
    await fetch(`${sites.quiet.url}/__sim/crons?on=1`, { method: "POST" });
    const logs = docker("logs", "--since", logSince, PG);
    docker("exec", PG, "psql", "-U", "postgres", "-c", "alter system reset log_statement", "-c", "alter system reset log_line_prefix", "-c", "select pg_reload_conf()");
    s3Trace?.kill();
    if (trace) writeFileSync(trace, `${logs.stdout}${logs.stderr}`);
    const statements = `${logs.stdout}${logs.stderr}`
      .split("\n")
      .map((line) => /^(\S+ \S+) UTC \[\d+\] db=islet LOG:\s+(statement|execute [^:]*):/.exec(line))
      .filter((m): m is RegExpExecArray => !!m && Date.parse(`${m[1]!.replace(" ", "T")}Z`) >= before.at && Date.parse(`${m[1]!.replace(" ", "T")}Z`) <= after.at).length;
    const minutes = (after.at - before.at) / 60_000;
    const perMinute = (n: number) => Number((n / minutes).toFixed(1));
    const polls = (after.paths["/v1/agent/poll"] ?? 0) - (before.paths["/v1/agent/poll"] ?? 0);
    const measured = {
      minutes: Number(minutes.toFixed(2)),
      agentRequestsPerMinute: perMinute(after.functions - before.functions),
      postgresStatementsPerMinute: perMinute(statements),
      postgresTransactionsPerMinute: perMinute(after.xact - before.xact),
      paths: Object.fromEntries(Object.entries(after.paths).map(([path, n]) => [path, n - (before.paths[path] ?? 0)]).filter(([, n]) => Number(n) > 0)),
      pollsAnsweredFromS3: after.bySignal - before.bySignal,
      // S3 requests a minute, by API: the agent's signal and the newest revocation read on each poll, its last
      // poll written every fourth.
      s3PerMinute: Object.fromEntries(Object.entries(after.s3).map(([api, n]) => [api, perMinute(n - (before.s3[api] ?? 0))]).filter(([, n]) => Number(n) > 0)),
      // The function's time per poll, on average.
      msPerPoll: Math.round(((after.pathMs["/v1/agent/poll"] ?? 0) - (before.pathMs["/v1/agent/poll"] ?? 0)) / Math.max(1, polls)),
    };
    console.log(`measured: ${JSON.stringify(measured)}`);
    if (process.env.ISLET_SIM_REPORT) writeFileSync(process.env.ISLET_SIM_REPORT, JSON.stringify(measured, null, 2));
    // Adaptive polling: an idle agent polls every 30 s, answered from its signal in S3, so Postgres runs nothing
    // for it and no instance is held open between polls.
    expect(measured.agentRequestsPerMinute).toBeGreaterThan(1);
    expect(measured.agentRequestsPerMinute).toBeLessThan(4);
    expect(measured.pollsAnsweredFromS3).toBe(polls);
    expect(measured.postgresStatementsPerMinute).toBe(0);
    expect(measured.msPerPoll).toBeLessThan(1000);
    expect(measured.s3PerMinute.getobject).toBeGreaterThan(0);
    expect(measured.s3PerMinute.getobject).toBeLessThan(10);
  }, 200_000);

  it("creates a Docker environment on the agent, opens a shell through the agent's gateway, snapshots to the agent's store, and the cron reaper pauses it", async () => {
    const spec = { image: IMAGE, customizations: { islet: { state: ["~/notes"], lifecycle: { idleTimeout: "1m" } } } };
    // When the agent took a call: its audit line's time, less how long it ran.
    const pickedUp = (verb: string, after: number) =>
      readFileSync(join(dir, "agent-state", "audit.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { ts: string; verb: string; ms?: number })
        .filter((line) => line.verb === verb)
        .map((line) => Date.parse(line.ts) - (line.ms ?? 0))
        .find((at) => at >= after - 1000);
    // The agent has been idle (the measurement before): the create waits for its next poll, at most 30 s.
    const posted = Date.now();
    let created = await call<Env & { pending?: { requestId?: string } }>("POST", "/v1/environments", { name: "d1", provider: "docker", spec, runtimes: ["control"] });
    // A cold image pull can take longer than the inline wait: the answer is then pending, and asked again.
    while (created.status === 202 && created.body.pending) {
      await Bun.sleep(5000);
      created = await call("POST", "/v1/environments", { name: "d1", provider: "docker", spec, runtimes: ["control"], requestId: created.body.pending.requestId });
    }
    expect([201, 202]).toContain(created.status);
    await until("d1 to be ready", async () => {
      const { state } = (await call<Env>("GET", "/v1/environments/d1")).body;
      if (state === "failed") throw new GiveUp("d1 failed; see the environment container's log");
      return state === "ready" ? true : undefined;
    }, 5 * 60_000);
    const cold = pickedUp("create", posted)! - posted;
    const ran = islet("run", "d1", "--", "sh", "-c", "mkdir -p ~/notes && echo kept > ~/notes/a && echo hello from $(hostname)");
    expect(ran.code, ran.err).toBe(0);
    expect(ran.out).toStartWith("hello from ");

    // Hot now (a call was queued for it in the last 2 minutes): the snapshot's call is taken by a held poll at once.
    const snapshotAt = Date.now();
    const saved = await call<{ id: string; store?: string }>("POST", "/v1/environments/d1/snapshots", { name: "before" });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const hotPicked = pickedUp("control.run", snapshotAt)!;
    const hot = hotPicked - snapshotAt;
    // From the call's row in the queue: what polling adds, without the request's own work before it queued the call.
    const queuedAt = Number(docker("exec", PG, "psql", "-U", "postgres", "-d", "islet", "-tAc", `select floor(extract(epoch from created_at) * 1000) from agent_calls where verb = 'control.run' and created_at >= to_timestamp(${(snapshotAt - 1000) / 1000}) order by created_at limit 1`).stdout.trim());
    const hotQueued = hotPicked - queuedAt;
    console.log(`pickup: cold ${cold} ms (idle interval 30 s), hot ${hot} ms from the request, ${hotQueued} ms from the queue`);
    if (process.env.ISLET_SIM_PICKUP_REPORT) writeFileSync(process.env.ISLET_SIM_PICKUP_REPORT, JSON.stringify({ coldMs: cold, hotMs: hot, hotFromQueueMs: hotQueued }));
    expect(cold).toBeLessThan(31_000);
    // A held poll looks at the queue every pollIntervalMs (1 s).
    expect(hotQueued).toBeLessThan(1500);
    expect(hot).toBeLessThan(5000);
    await until("the snapshot in the agent's store", () => (existsSync(agentStore) && readdirSync(agentStore, { recursive: true }).some((f) => String(f).endsWith(".tar.gz")) ? true : undefined), 120_000);
    // Nothing of it reached the control plane's bucket.
    const bucket = docker("exec", MINIO, "sh", "-c", "ls -R /bitnami/minio/data/islet 2>/dev/null || true").stdout;
    expect(bucket).not.toContain(".tar.gz");

    // Idle for its timeout: the reaper, ticked by Cron over HTTP, pauses it on the agent.
    await until("the reaper to pause d1", async () => ((await call<Env>("GET", "/v1/environments/d1")).body.state === "paused" ? true : undefined), 5 * 60_000);

    const deleted = await call("DELETE", "/v1/environments/d1");
    expect([200, 202, 204]).toContain(deleted.status);
    await until("d1 to be gone", async () => ((await call("GET", "/v1/environments/d1")).status === 404 ? true : undefined), 5 * 60_000);
    expect(docker("ps", "-aq", "--filter", `name=${PREFIX}`).stdout.trim()).toBe("");
  }, 15 * 60_000);

  it("never rides a 90-second create to the function's limit: 202 pending, an instance killed mid-request, and it is finished once", async () => {
    const requestId = crypto.randomUUID();
    const body = { name: "slow1", provider: "slow", spec: { image: IMAGE }, runtimes: ["control"], requestId };
    const first = call("POST", "/v1/environments", body);
    // The request is in flight on one instance: kill that instance, as Vercel may stop one at any time.
    const inFlight = await until("the create to be in flight", async () => {
      const state = (await sim("/__sim")) as { live: { inFlight: { path: string }[] }[] };
      return state.live.flatMap((i) => i.inFlight.map((r) => r.path)).find((path) => /_islet_path=(%2F|\/)v1(%2F|\/)environments(&|$)/.test(path));
    }, 30_000);
    await Bun.sleep(3000);
    const killed = await fetch(`${sites.production.url}/__sim/kill?path=${encodeURIComponent(inFlight)}`, { method: "POST" });
    expect(killed.status).toBe(200);
    expect((await first).status).toBe(502);

    // The caller sends the same request again: it attaches to the call already queued, and is answered pending
    // well before maxDuration, never with a timeout.
    const started = Date.now();
    let answer = await call<{ pending?: { requestId?: string; operation: string } } & Partial<Env>>("POST", "/v1/environments", body);
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(answer.status).toBe(202);
    expect(answer.body.pending).toMatchObject({ operation: "create", requestId });
    expect(answer.headers.get("retry-after")).toBe("5");
    while (answer.body.pending) {
      await Bun.sleep(5000);
      answer = await call("POST", "/v1/environments", body);
      expect(answer.status).not.toBe(504);
    }
    expect(answer.body.name).toBe("slow1");
    await until("slow1 to be ready", async () => ((await call<Env>("GET", "/v1/environments/slow1")).body.state === "ready" ? true : undefined), 120_000);
    // One environment on the provider: created once, adopted, never deleted as an orphan.
    const state = JSON.parse(readFileSync(slowState, "utf8")) as { envs: Record<string, unknown> };
    expect(Object.keys(state.envs)).toHaveLength(1);
    const counters = (await sim("/__sim")) as { timeouts: number; instancesStarted: number; instancesKilled: number };
    expect(counters.timeouts).toBe(0);
    expect(counters.instancesStarted).toBeGreaterThanOrEqual(3);
    expect(counters.instancesKilled).toBeGreaterThanOrEqual(1);
    expect((await call("DELETE", "/v1/environments/slow1")).status).toBeLessThan(300);
  }, 6 * 60_000);

  it("ends an event stream before maxDuration, so the platform never cuts it", async () => {
    const started = Date.now();
    const response = await fetch(`${sites.production.url}/v1/environments/events`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } });
    expect(response.status).toBe(200);
    const text = await response.text();
    const took = Date.now() - started;
    expect(took).toBeGreaterThan(45_000);
    expect(took).toBeLessThan(60_000);
    expect(text).toContain("retry: 1000");
    expect(((await sim("/__sim")) as { timeouts: number }).timeouts).toBe(0);
  }, 120_000);

  it("keeps every instance well under the function's memory, 2 GB with no swap, which each instance ran with", async () => {
    let peak = 0;
    let memoryMb = 0;
    for (const site of Object.values(sites)) {
      const counters = (await sim("/__sim", "GET", site)) as { memoryMb: number; peakRssBytes: number };
      memoryMb = counters.memoryMb;
      peak = Math.max(peak, counters.peakRssBytes);
    }
    console.log(`peak resident memory of an instance: ${(peak / 2 ** 20).toFixed(0)} MB of ${memoryMb} MB`);
    if (process.env.ISLET_SIM_MEMORY_REPORT) writeFileSync(process.env.ISLET_SIM_MEMORY_REPORT, JSON.stringify({ memoryMb, peakRssMb: Math.round(peak / 2 ** 20) }));
    expect(peak).toBeGreaterThan(0);
    // Half of it at most: room for a heavier request than the simulation makes, and for the platform's own share.
    expect(peak).toBeLessThan((memoryMb * 2 ** 20) / 2);
  });

  it("wrote nothing outside /tmp, and no account's credential reached a log", async () => {
    // Every instance had a read-only root: a write outside /tmp would have failed the request that made it.
    for (const site of Object.values(sites)) {
      const log = readFileSync(site.log, "utf8");
      expect(log).not.toContain(BYPASS);
      expect(log).not.toContain(CRON_SECRET);
    }
    expect(readFileSync(join(dir, "agent.log"), "utf8")).not.toContain(BYPASS);
  });
});
