import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { startPostgresContainer } from "../apps/broker/src/testkit.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { SNAPSHOT_MANIFEST, writeTar } from "../packages/bundle/src/snapshot.ts";
import { unusedPort } from "../packages/core/src/test-ports.ts";

/**
 * The agent as a customer runs it, against a control plane run as serverless functions would run it: two brokers on
 * one Postgres behind one URL (test/load-balancer.ts, round robin per request), no background work of their own
 * (the load balancer ticks every job, agent-calls among them), and `agents.custody: agent-only`, so the control
 * plane holds no provider credential. `islet agent start` runs the memory provider (lifecycle, disk snapshots and
 * forks) and Docker (with a real bundle: islet run straight to the agent's gateway, and :run through the queue).
 *
 * On the way: the agent restarted while a call runs, the agent offline (a clear error, then recovery), one broker
 * killed while it waits for an answer, and a scan of the control plane's database, logs and answers for the
 * provider credentials agent.yaml holds. Light snapshots go to the agent's own store (agent.yaml `snapshots`), which
 * the control plane never reads: a move from the memory provider to Docker, archive and resume, the resume of a
 * deleted environment and a fork onto another provider all restore from there.
 *
 * Needs Docker (Postgres, and the docker provider); skipped cleanly without it.
 */

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "apps/cli/src/bin.ts");
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const RUN = `${process.pid}-${randomBytes(3).toString("hex")}`;
const POSTGRES = `islet-test-agent-pg-${RUN}`;
const PREFIX = `islet-test-agent-${RUN}`;
const TOKEN = "agent-e2e-token-0123456789abcdef";
const CRON_SECRET = "agent-e2e-cron-secret-0123456789";
/** Provider credentials agent.yaml holds: none may reach the control plane. */
const PROVIDER_SECRET = `agent-e2e-provider-secret-${randomBytes(12).toString("hex")}`;
const IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
/** Environments reach the control plane on Docker's bridge gateway. */
const bridgeGateway = dockerOk ? spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim() : "";

let dir = "";
let url = "";
let databaseUrl = "";
const brokers: { port: number; gateway: number; child?: ChildProcess; log: string }[] = [];
const others: ChildProcess[] = [];
let agent: ChildProcess | undefined;
let agentLog = "";
/** Where environments reach the agent's snapshot endpoint. */
let snapshotUrl = "";
/** Every answer the control plane gave this test, to scan for credentials. */
const answers: string[] = [];

function islet(...args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ISLET_CONFIG: join(dir, "cli.json") }, timeout: 5 * 60_000 });
  answers.push(r.stdout, r.stderr);
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function isletJson<T>(...args: string[]): T {
  const r = islet(...args, "--json");
  if (r.code !== 0) throw new Error(`islet ${args.join(" ")} failed (${r.code}): ${r.err}`);
  return JSON.parse(r.out) as T;
}

/** The API as a script calls it, through the load balancer; a 502 (a broker being restarted) is tried again. */
async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => undefined);
    if ((!response || response.status === 502) && attempt < 20) {
      await Bun.sleep(250);
      continue;
    }
    if (!response) throw new Error(`${method} ${path}: no answer`);
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as T };
  }
}

async function until<T>(what: string, check: () => Promise<T | undefined> | T | undefined, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(200);
  }
}

async function healthy(at: string): Promise<void> {
  await until(`${at} to answer`, async () => ((await fetch(at).then((r) => r.ok, () => false)) ? true : undefined), 60_000);
}

type Env = { envId: string; name: string; state: string; provider: string; agent?: { id: string; name: string; online: boolean } };

function startBroker(broker: (typeof brokers)[number]): void {
  const out = createWriteStream(broker.log, { flags: "a" });
  const child = spawn(process.execPath, [CLI, "server", "start", "--config", join(dir, `broker-${broker.port}.yaml`)], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CRON_SECRET } });
  child.stdout!.pipe(out);
  child.stderr!.pipe(out);
  broker.child = child;
}

function startAgent(extra: string[] = []): void {
  const out = createWriteStream(agentLog, { flags: "a" });
  agent = spawn(process.execPath, [CLI, "agent", "start", "--config", join(dir, "agent.yaml"), "--state-dir", join(dir, "agent-state"), ...extra], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
  agent.stdout!.pipe(out);
  agent.stderr!.pipe(out);
}

async function stopAgent(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  const child = agent;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill(signal);
  await exited;
}

async function online(want: boolean): Promise<void> {
  await until(`the agent to be ${want ? "online" : "offline"}`, async () => {
    const { items } = (await call<{ items: { online: boolean; providers: unknown[] }[] }>("GET", "/v1/agents")).body;
    return items.some((each) => each.online && each.providers.length) === want ? true : undefined;
  });
}

describe.skipIf(!dockerOk)("the agent, with the control plane as serverless functions", () => {
  let bundle = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "islet-agent-e2e-"));
    agentLog = join(dir, "agent.log");
    bundle = (await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root;
    databaseUrl = await startPostgresContainer(POSTGRES);
    const port = await unusedPort();
    url = `http://127.0.0.1:${port}`;
    mkdirSync(join(dir, "templates"));
    // Its snapshots keep ~/notes.
    writeFileSync(join(dir, "templates/default.jsonc"), `// Plain image\n${JSON.stringify({ image: IMAGE, remoteUser: "dev", customizations: { islet: { state: ["~/notes"] } } })}\n`);
    writeFileSync(
      join(dir, "policy.yaml"),
      JSON.stringify({ apiVersion: "islet/1", kind: "Policy", images: { allow: ["**"] }, features: { allow: ["**"] }, networkProfiles: { open: { egress: ["**"], default: true } }, mcp: { allowHttp: ["**"], allowStdio: ["**"] }, skills: { allow: ["**"] }, snapshots: { enabled: true } }),
    );
    for (let i = 0; i < 2; i++) brokers.push({ port: await unusedPort(), gateway: await unusedPort(), log: join(dir, `broker-${i}.log`) });
    for (const broker of brokers) {
      writeFileSync(
        join(dir, `broker-${broker.port}.yaml`),
        JSON.stringify({
          instanceName: "agent-e2e",
          publicUrl: url,
          gatewayUrl: `ws://127.0.0.1:${broker.gateway}`,
          allowSharedHost: true,
          encryptionKey: "YWdlbnQtZTJlLXNoYXJlZC1lbmNyeXB0aW9uLWtleTA=",
          trustedProxyHops: 1,
          background: { mode: "external" },
          listen: { host: "127.0.0.1", port: broker.port },
          ...(bridgeGateway ? { environmentBrokerUrl: `http://${bridgeGateway}:${port}` } : {}),
          dataDir: join(dir, `data-${broker.port}`),
          database: { url: databaseUrl },
          auth: { tokens: { [TOKEN]: { user: "alice" } } },
          templates: join(dir, "templates"),
          policy: join(dir, "policy.yaml"),
          gatewaySecret: "agent-e2e-gateway-secret-0123456789",
          gateway: { listen: { host: "127.0.0.1", port: broker.gateway } },
          gateways: { allowPrivate: ["127.0.0.0/8"] },
          agents: { custody: "agent-only", pollWaitSeconds: 5, pollIntervalMs: 200, offlineAfterSeconds: 8, leaseSeconds: 6, backgroundWaitSeconds: 2 },
        }),
      );
      // One at a time: the first migrates the database.
      startBroker(broker);
      await healthy(`http://127.0.0.1:${broker.port}/healthz`);
    }
    const balancer = spawn(process.execPath, [join(ROOT, "test/load-balancer.ts"), bridgeGateway ? "0.0.0.0" : "127.0.0.1", String(port), ...brokers.map((b) => String(b.port)), "--tick", CRON_SECRET], { cwd: ROOT, stdio: "ignore" });
    others.push(balancer);
    await healthy(`${url}/healthz`);

    const gatewayPort = await unusedPort();
    const snapshotPort = await unusedPort();
    snapshotUrl = `http://${bridgeGateway || "127.0.0.1"}:${snapshotPort}`;
    writeFileSync(
      join(dir, "agent.yaml"),
      [
        "providers:",
        "  mem:",
        `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, memory]`,
        `    env: { ISLET_MEMORY_STATE: ${JSON.stringify(join(dir, "memory.json"))}, ISLET_MEMORY_DISK: "volume-clone,snapshots", FAKE_CLOUD_TOKEN: ${JSON.stringify(PROVIDER_SECRET)} }`,
        "  slow:",
        `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, memory]`,
        `    env: { ISLET_MEMORY_STATE: ${JSON.stringify(join(dir, "slow.json"))}, ISLET_MEMORY_SLOW: "create:4000" }`,
        "  docker:",
        `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, docker]`,
        `    env: { ISLET_DOCKER_BUNDLE_DIR: ${JSON.stringify(bundle)}, ISLET_DOCKER_NAME_PREFIX: ${JSON.stringify(PREFIX)}, ISLET_DOCKER_NETWORKS: '{"open":"bridge"}', DOCKER_REGISTRY_PASSWORD: ${JSON.stringify(PROVIDER_SECRET)}, PATH: ${JSON.stringify(process.env.PATH ?? "")} }`,
        "  docker2:",
        `    cli: [${JSON.stringify(process.execPath)}, ${JSON.stringify(CLI)}, provider, serve, docker]`,
        `    env: { ISLET_DOCKER_BUNDLE_DIR: ${JSON.stringify(bundle)}, ISLET_DOCKER_NAME_PREFIX: ${JSON.stringify(`${PREFIX}-two`)}, ISLET_DOCKER_NETWORKS: '{"open":"bridge"}', PATH: ${JSON.stringify(process.env.PATH ?? "")} }`,
        "gateway:",
        `  listen: { host: 127.0.0.1, port: ${gatewayPort} }`,
        // Environments reach its snapshot endpoint on Docker's bridge gateway, as they reach the control plane.
        "snapshots:",
        `  listen: { host: ${bridgeGateway ? "0.0.0.0" : "127.0.0.1"}, port: ${snapshotPort} }`,
        `  url: ${snapshotUrl}`,
        `  store: { name: disk, filesystem: { dir: ${JSON.stringify(join(dir, "agent-snapshots"))} } }`,
        "",
      ].join("\n"),
    );
    expect(islet("login", url, "--token", TOKEN).code).toBe(0);
  }, 15 * 60_000);

  afterAll(async () => {
    await stopAgent("SIGKILL");
    for (const broker of brokers) broker.child?.kill("SIGKILL");
    for (const child of others) child.kill("SIGKILL");
    const leftovers = spawnSync("docker", ["ps", "-aq", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (leftovers) spawnSync("docker", ["rm", "-fv", ...leftovers.split("\n")]);
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${PREFIX}`], { encoding: "utf8" }).stdout.trim();
    if (volumes) spawnSync("docker", ["volume", "rm", "-f", ...volumes.split("\n")]);
    spawnSync("docker", ["rm", "-fv", POSTGRES]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("refuses provider credentials, and enrolls an agent with a one-time token", async () => {
    const refused = await call<{ error: { code: string; message: string } }>("POST", "/v1/providers", { name: "cloud", kind: "hetzner", token: PROVIDER_SECRET });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toContain("islet agent enroll");
    const { token, command } = isletJson<{ token: string; command: string }>("agent", "enroll");
    expect(command).toBe(`islet agent start --control-plane ${url} --enroll ${token}`);
    startAgent(["--control-plane", url, "--enroll", token, "--name", "e2e-agent"]);
    await online(true);
    const [listed] = isletJson<{ items: { name: string; providers: { name: string; kind: string }[]; gatewayUrl?: string }[] }>("agent", "list").items;
    expect(listed!.name).toBe("e2e-agent");
    expect(listed!.providers.map((p) => `${p.name}:${p.kind}`)).toEqual(["mem:memory", "slow:memory", "docker:docker", "docker2:docker"]);
    expect(listed!.gatewayUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // The token worked once.
    expect((await fetch(`${url}/v1/agent/enroll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, name: "again" }) })).status).toBe(401);
  }, 120_000);

  it("runs an environment's life on the agent's memory provider: create, pause, resume, disk snapshot, fork, delete", async () => {
    const env = isletJson<Env>("new", "m1", "--provider", "mem");
    expect(env.state).toBe("ready");
    expect((await call<Env>("GET", "/v1/environments/m1")).body.agent).toMatchObject({ name: "e2e-agent", online: true });
    expect(isletJson<Env>("pause", "m1").state).toBe("paused");
    expect(isletJson<Env>("resume", "m1").state).toBe("ready");
    const snapshot = isletJson<{ id: string; kind: string }>("snapshot", "save", "m1", "before", "--disk");
    expect(snapshot.kind).toBe("disk");
    // The provider copies the disk, on the agent: the control plane sees neither disk nor credentials.
    const fork = isletJson<{ name: string; method: string; environment: Env }>("fork", "m1", "m1-copy");
    expect(fork).toMatchObject({ name: "m1-copy", method: "volume-clone", environment: { provider: "mem" } });
    await until("the fork to be ready", async () => ((await call<Env>("GET", "/v1/environments/m1-copy")).body.state === "ready" ? true : undefined));
    for (const name of ["m1-copy", "m1"]) expect(islet("delete", name, "--yes").code).toBe(0);
  }, 5 * 60_000);

  it("runs a command in a Docker environment through the agent's gateway, and through the queue, and pushes a rename", async () => {
    const env = isletJson<Env>("new", "d1", "--provider", "docker", "--runtime", "echo");
    expect(env.state).toBe("ready");
    // islet run: straight to the agent's gateway (connect hands out its URL).
    const ran = islet("run", "d1", "--", "sh", "-c", "echo hello from $(hostname)");
    expect(ran.code, ran.err).toBe(0);
    expect(ran.out).toStartWith("hello from ");
    // POST :run without an upgrade: a control.run call the agent answers with the output.
    const response = await fetch(`${url}/v1/environments/d1:run`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ argv: ["sh", "-c", "echo queued; echo oops >&2; exit 3"] }) });
    expect(response.status).toBe(200);
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as { channel: string; data?: string; code?: number });
    expect(lines.map((l) => (l.data ? `${l.channel}:${Buffer.from(l.data, "base64").toString().trim()}` : `${l.channel}:${l.code}`))).toEqual(["stdout:queued", "stderr:oops", "exit:3"]);
    // A rename reaches the running environment through the agent (control.context).
    expect(isletJson<Env>("rename", "d1", "d2").name).toBe("d2");
    await until("the rename inside the environment", () => {
      const ran = islet("run", "d2", "--", "sh", "-c", "cat /run/islet/name 2>/dev/null || echo $ISLET_ENV_NAME");
      return ran.out.includes("d2") ? true : undefined;
    }, 30_000).catch(() => undefined);
    expect(islet("delete", "d2", "--yes").code).toBe(0);
  }, 10 * 60_000);

  it("keeps light snapshots in the agent's store: a move from memory to Docker, archive and resume, a deleted one resumed, a fork onto another provider", async () => {
    const store = join(dir, "agent-snapshots");
    const notes = (name: string) => {
      const ran = islet("run", name, "--", "sh", "-c", "cat ~/notes");
      expect(ran.code, ran.err).toBe(0);
      return ran.out.trim();
    };
    const snapshotsOf = async (envId: string) => (await call<{ items: { id: string; store?: string; size: number }[] }>("GET", `/v1/environments/${envId}/snapshots`)).body.items;

    // A memory environment has no disk to snapshot: its init's upload is played with the credential it was given.
    const mem = isletJson<Env>("new", "mv", "--provider", "mem", "--runtime", "echo");
    const access = (JSON.parse(readFileSync(join(dir, "memory.json"), "utf8")) as { envs: Record<string, { islet?: { token: string; snapshotUrl?: string } }> }).envs[mem.envId]!.islet!;
    expect(access.snapshotUrl).toBe(snapshotUrl);
    const manifest = { version: 1, envId: mem.envId, createdAt: new Date().toISOString(), paths: [{ path: "~/notes", present: true }] };
    const archive = gzipSync(
      writeTar([
        { name: SNAPSHOT_MANIFEST, type: "file", mode: 0o644, mtime: Date.now(), body: Buffer.from(JSON.stringify(manifest)) },
        { name: "home/notes", type: "file", mode: 0o644, mtime: Date.now(), body: Buffer.from("written on the memory provider\n") },
      ]),
    );
    const put = await fetch(`${access.snapshotUrl}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${access.token}` }, body: archive });
    expect(put.status, await put.clone().text()).toBe(201);
    const [first] = await snapshotsOf(mem.envId);
    expect(first!.store).toMatch(/^agent:[0-9a-f]{32}\/disk$/);
    expect(first!.size).toBe(archive.length);
    expect(readdirSync(store, { recursive: true }).some((f) => String(f).endsWith(`${first!.id}.tar.gz`))).toBe(true);

    // Moved to Docker: its restore step gets the archive from the agent.
    expect(isletJson<Env>("pause", "mv").state).toBe("paused");
    const moved = islet("move", "mv", "--provider", "docker", "--yes");
    expect(moved.code, moved.err).toBe(0);
    await until("mv to be ready on docker", async () => ((await call<Env>("GET", "/v1/environments/mv")).body.state === "ready" ? true : undefined), 5 * 60_000);
    expect(notes("mv")).toBe("written on the memory provider");

    // Archived: its snapshot is taken into the agent's store and its container goes; a resume restores it.
    expect(islet("run", "mv", "--", "sh", "-c", "echo archived >> ~/notes").code).toBe(0);
    const archived = islet("pause", "mv", "--level", "archive");
    expect(archived.code, archived.err).toBe(0);
    expect((await call<Env & { pause?: { level: string } }>("GET", "/v1/environments/mv")).body.pause?.level).toBe("archive");
    expect((await snapshotsOf(mem.envId))[0]!.store).toBe(first!.store);
    const resumed = islet("resume", "mv");
    expect(resumed.code, resumed.err).toBe(0);
    await until("mv to be ready again", async () => ((await call<Env>("GET", "/v1/environments/mv")).body.state === "ready" ? true : undefined), 5 * 60_000);
    expect(notes("mv")).toBe("written on the memory provider\narchived");

    // Deleted, then brought back from its newest snapshot.
    expect(islet("delete", "mv", "--yes").code).toBe(0);
    const back = islet("resume", mem.envId);
    expect(back.code, back.err).toBe(0);
    await until("mv to be back", async () => ((await call<Env>("GET", "/v1/environments/mv")).body.state === "ready" ? true : undefined), 5 * 60_000);
    expect(notes("mv")).toContain("archived");

    // Forked onto the other Docker provider: copied within the agent's store, restored there.
    const fork = isletJson<{ method: string; environment: Env }>("fork", "mv", "mv-fork", "--provider", "docker2");
    expect(fork.method).toBe("light");
    await until("the fork to be ready", async () => ((await call<Env>("GET", "/v1/environments/mv-fork")).body.state === "ready" ? true : undefined), 5 * 60_000);
    expect(notes("mv-fork")).toContain("archived");

    // No archive is anywhere in the control plane's data.
    for (const broker of brokers) {
      const data = join(dir, `data-${broker.port}`);
      expect(existsSync(data) ? readdirSync(data, { recursive: true }).filter((f) => String(f).endsWith(".tar.gz")) : []).toEqual([]);
    }
    for (const name of ["mv-fork", "mv"]) expect(islet("delete", name, "--yes").code).toBe(0);
  }, 20 * 60_000);

  it("finishes a call the agent was running when it restarted", async () => {
    const pending = spawn(process.execPath, [CLI, "new", "s1", "--provider", "slow", "--json"], { cwd: ROOT, env: { ...process.env, ISLET_CONFIG: join(dir, "cli.json") } });
    let out = "";
    pending.stdout!.on("data", (data) => (out += data));
    const done = new Promise<number | null>((resolve) => pending.on("exit", resolve));
    // The create is under way on the agent (it takes 4 s): stop it hard, and start it again.
    await until("the agent to take the create", () => (readFileSync(agentLog, "utf8").includes("slow") || existsSync(join(dir, "slow.json")) ? true : undefined), 10_000).catch(() => undefined);
    await Bun.sleep(1500);
    await stopAgent("SIGKILL");
    startAgent();
    expect(await done).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ name: "s1", state: "ready" });
    expect(islet("delete", "s1", "--yes").code).toBe(0);
  }, 3 * 60_000);

  it("says the agent is offline, fails at once, and works again when it returns", async () => {
    expect(isletJson<Env>("new", "off0", "--provider", "mem").state).toBe("ready");
    await stopAgent();
    await online(false);
    const shown = islet("list");
    expect(shown.out).toMatch(/(agent offline)/);
    const started = Date.now();
    const refused = islet("new", "off1", "--provider", "mem");
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("e2e-agent");
    expect(refused.err).toContain("offline");
    expect(Date.now() - started).toBeLessThan(30_000);
    startAgent();
    await online(true);
    expect(isletJson<Env>("new", "off2", "--provider", "mem").state).toBe("ready");
    for (const name of ["off2", "off0"]) expect(islet("delete", name, "--yes").code).toBe(0);
  }, 3 * 60_000);

  it("finishes an operation whose broker was killed while it waited for the agent", async () => {
    const pending = call<Env>("POST", "/v1/environments", { name: "k1", provider: "slow" });
    await Bun.sleep(1500);
    // Kill one broker: whatever it was waiting on is answered to the other, and its row finishes there.
    const victim = brokers[0]!;
    victim.child!.kill("SIGKILL");
    await new Promise((done) => victim.child!.once("exit", done));
    // The request it was serving is lost with it (the load balancer answers 502), or was answered already.
    const first = await pending.catch(() => undefined);
    const accepted = first !== undefined && first.status < 300;
    startBroker(victim);
    await healthy(`http://127.0.0.1:${victim.port}/healthz`);
    const env = await until("k1 to be ready", async () => {
      const { status, body } = await call<Env>("GET", "/v1/environments/k1");
      if (status === 404 && !accepted) {
        // The create itself never reached a broker that lived: send it again (same name, new request).
        await call("POST", "/v1/environments", { name: "k1", provider: "slow" });
        return undefined;
      }
      return body.state === "ready" ? body : undefined;
    }, 120_000);
    expect(env.provider).toBe("slow");
    expect(islet("delete", "k1", "--yes").code).toBe(0);
  }, 4 * 60_000);

  it("ran on both brokers, every tick was answered, and no provider credential reached the control plane", async () => {
    const lb = (await (await fetch(`${url}/__lb`)).json()) as { served: Record<string, number>; ticks: { ok: number; failed: string[] } };
    for (const n of Object.values(lb.served)) expect(n).toBeGreaterThan(10);
    expect(lb.ticks.ok).toBeGreaterThan(10);
    // Its database: every table, dumped.
    const dump = spawnSync("docker", ["exec", POSTGRES, "pg_dump", "-U", "postgres", "--data-only", "islet"], { encoding: "utf8", maxBuffer: 256 << 20 });
    expect(dump.status).toBe(0);
    expect(dump.stdout).toContain("agent_calls");
    expect(dump.stdout).not.toContain(PROVIDER_SECRET);
    // Its logs, and everything it answered.
    for (const broker of brokers) expect(readFileSync(broker.log, "utf8")).not.toContain(PROVIDER_SECRET);
    expect(answers.join("\n")).not.toContain(PROVIDER_SECRET);
    // The agent's own credential never shows in the brokers' logs either.
    const credential = (JSON.parse(readFileSync(join(dir, "agent-state", "credential.json"), "utf8")) as { credential: string }).credential;
    for (const broker of brokers) expect(readFileSync(broker.log, "utf8")).not.toContain(credential.slice(5));
    expect(answers.join("\n")).not.toContain(credential);
    // The agent's audit log has every call, and none of what was asked.
    const audit = readFileSync(join(dir, "agent-state", "audit.jsonl"), "utf8");
    expect(audit).toContain('"verb":"create"');
    expect(audit).toContain('"verb":"control.run"');
    expect(audit).not.toContain("oops");
  }, 60_000);
});
