import { afterEach, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentEnrollment, Environment } from "@islet/protocol";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { api, removeContainers, startPostgresContainer, tempDir, testBroker, TOKENS } from "../testkit.ts";
import { enroll, startAgent } from "../agent/agent.ts";
import { AgentPolicy } from "../agent/config.ts";
import { AgentState } from "../agent/state.ts";
import { postgresDb } from "./db.ts";
import { inBackground } from "./agents.ts";

/**
 * The call queue's answers stay tied to the operation they answer (review rv-agent B1, B2, S1, S4, S5): a later
 * operation never takes an earlier one's answer, a call being run never expires, a create nobody recorded is
 * deleted, and an offline agent never holds anyone up.
 */

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
});

const AGENTS = { pollWaitSeconds: 1, pollIntervalMs: 50, offlineAfterSeconds: 3600, leaseSeconds: 30, backgroundWaitSeconds: 1 };

/** A memory provider whose verbs can be slowed, counting what the agent ran. */
function counted(memory = inProcessClient(memoryProvider({ readyAfterMs: 0 }))) {
  const ran: string[] = [];
  const slow = new Map<string, number>();
  const client: ProviderClient = {
    description: "counted",
    call: (async (verb: string, request: Record<string, unknown>, options?: unknown) => {
      ran.push(verb);
      const ms = slow.get(verb);
      if (ms) await Bun.sleep(ms);
      return memory.call(verb as never, request as never, options as never);
    }) as ProviderClient["call"],
  };
  return { client, memory, ran, slow };
}

async function agentFor(url: string, client: ProviderClient, as: ReturnType<typeof api>) {
  const dir = tempDir();
  const state = new AgentState(join(dir, "state"));
  const created = await as<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
  const credential = await enroll({ controlPlane: url, token: created.body.token, version: "test" });
  state.saveCredential(credential);
  const start = () => startAgent({ controlPlane: url, state, credential, providers: { mem: client }, policy: AgentPolicy.parse({}), auditPath: join(dir, "audit.jsonl"), version: "test", logger: silentLogger });
  const agent = await start();
  closers.push(() => agent.close());
  return { agent, start };
}

async function reach(as: ReturnType<typeof api>, name: string, want: string): Promise<Environment> {
  let last: Environment | undefined;
  for (let i = 0; i < 300; i++) {
    last = (await as<Environment>("GET", `/v1/environments/${name}`)).body;
    if (last.state === want) return last;
    await Bun.sleep(50);
  }
  throw new Error(`${name} is ${last?.state}, not ${want}`);
}

it("never answers a pause with an earlier pause's answer after the environment moved on (e1)", async () => {
  let offset = 0;
  // The clock jumps two hours for the reaper; the agent stays online across it.
  const t = await testBroker({ now: () => Date.now() + offset, config: { agents: { ...AGENTS, offlineAfterSeconds: 4 * 3600 } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const provider = counted();
  await agentFor(t.url, provider.client, alice);
  expect((await alice("POST", "/v1/environments", { name: "idle", provider: "mem", spec: { customizations: { islet: { lifecycle: { idleTimeout: "1m" } } } } })).status).toBe(202);
  const envId = (await reach(alice, "idle", "ready")).envId;
  const state = async () => ((await provider.memory.call("status", { protocol: "islet/1", envId } as never)) as { state: string }).state;

  // The reaper pauses it; the agent takes longer than the job waits, so nobody takes that answer.
  provider.slow.set("pause", 2500);
  offset = 2 * 3600_000;
  await inBackground(() => t.broker.reap());
  await Bun.sleep(3500);
  provider.slow.clear();
  expect(await state()).toBe("paused");

  // Resumed, then paused again by its user: that pause reaches the agent, and the environment is paused.
  expect((await alice("POST", "/v1/environments/idle:resume")).status).toBe(202);
  await reach(alice, "idle", "ready");
  expect(await state()).toBe("ready");
  const pauses = provider.ran.filter((verb) => verb === "pause").length;
  await alice("POST", "/v1/environments/idle:pause");
  expect(provider.ran.filter((verb) => verb === "pause").length).toBe(pauses + 1);
  expect(await state()).toBe("paused");
}, 60_000);

it("never expires a call the agent is running, so a job's next pass never runs it twice; a late answer is still recorded (e2)", async () => {
  const t = await testBroker({ config: { agents: { ...AGENTS, callTtlSeconds: 2 } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(t.close);
  const provider = counted();
  provider.slow.set("delete", 4000);
  const { agent } = await agentFor(t.url, provider.client, t.as(TOKENS.alice));
  const pass = () => inBackground(() => t.broker.agents.call(agent.agentId, "mem", "delete", { protocol: "islet/1", envId: "env-abc123" })).then(() => "answered", (error: Error) => error.message);
  // The job's first pass: the agent takes it and works on it past the call's TTL.
  expect(await pass()).toContain("queued for agent");
  await Bun.sleep(1500);
  expect((await t.broker.agents.tick()).expired).toBe(0);
  await Bun.sleep(3000);
  // The next pass takes the agent's answer rather than queue the delete again.
  expect(await pass()).toBe("answered");
  await Bun.sleep(500);
  expect(provider.ran.filter((verb) => verb === "delete")).toHaveLength(1);
}, 60_000);

it("records a late answer to a call that expired, for a repeat to take", async () => {
  const t = await testBroker({ config: { agents: AGENTS }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const created = await alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
  const enrolled = await t.as(undefined)<{ agentId: string; credential: string }>("POST", "/v1/agent/enroll", { token: created.body.token, name: "manual" });
  const as = api(t.url, enrolled.body.credential);
  const memory = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
  expect((await as("POST", "/v1/agent/register", { version: "test", providers: [{ name: "mem", capabilities: await memory.call("capabilities", {}) }] })).status).toBe(200);
  const db = t.broker.store.db;
  const id = `call-${randomBytes(6).toString("hex")}`;
  await db.query(
    `insert into agent_calls (id, agent_id, owner, provider, verb, dedupe, background, request, state, created_at, expires_at, finished_at, env_id)
     values ($1, $2, 'alice', 'mem', 'pause', 'pause:env-late:', true, $3, 'expired', now(), now(), now(), 'env-late')`,
    [id, enrolled.body.agentId, t.broker.store.seal(JSON.stringify({ protocol: "islet/1", envId: "env-late" }))],
  );
  expect((await as<{ accepted: boolean }>("POST", `/v1/agent/calls/${id}/result`, { response: { state: "paused" } })).body).toEqual({ accepted: true });
  // The job's next pass takes it rather than pause again.
  expect(await inBackground(() => t.broker.agents.call(enrolled.body.agentId, "mem", "pause", { protocol: "islet/1", envId: "env-late", level: "" }))).toEqual({ state: "paused" });
});

it("deletes an environment a create made that no broker recorded, once nobody can take the answer (B2)", async () => {
  let offset = 0;
  const t = await testBroker({ now: () => Date.now() + offset, config: { agents: { ...AGENTS, attachWindowSeconds: 60 } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(t.close);
  const provider = counted();
  provider.slow.set("create", 1500);
  const { agent } = await agentFor(t.url, provider.client, t.as(TOKENS.alice));
  // The broker waiting for it gives up (it died, or its function hit its maximum duration) while the agent creates.
  const lost = await t.broker.agents.call(agent.agentId, "mem", "create", { protocol: "islet/1", requestId: randomUUID().replace(/-/g, ""), owner: "alice", spec: {}, specHash: "h", labels: {}, runtimes: [], secrets: {} }, { signal: AbortSignal.timeout(300) }).catch((error: Error) => error.message);
  expect(lost).toContain("did not answer");
  await Bun.sleep(2000);
  const listed = async () => ((await provider.memory.call("list", {} as never)) as { items: { envId: string }[] }).items.map((each) => each.envId);
  expect(await listed()).toHaveLength(1);
  // Within the attach window a retry could still take it: nothing is deleted.
  expect((await inBackground(() => t.broker.agents.tick())).orphans).toBe(0);
  expect(await listed()).toHaveLength(1);
  offset = 120_000;
  expect((await inBackground(() => t.broker.agents.tick())).orphans).toBe(1);
  expect(await listed()).toEqual([]);
  // Settled: later passes leave it alone.
  expect((await inBackground(() => t.broker.agents.tick())).orphans).toBe(0);
}, 30_000);

it("queues no status for an offline agent, takes at most one per environment once it is back, and never holds a user up (S4, S5)", async () => {
  const t = await testBroker({ config: { agents: { ...AGENTS, offlineAfterSeconds: 2 } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const provider = counted();
  const { agent, start } = await agentFor(t.url, provider.client, alice);
  expect((await alice("POST", "/v1/environments", { name: "away", provider: "mem" })).status).toBe(202);
  const envId = (await reach(alice, "away", "ready")).envId;
  await agent.close();
  await Bun.sleep(2500);
  const since = new Date().toISOString();
  const statuses = async () => Number((await t.broker.store.db.query<{ n: number }>("select count(*)::int as n from agent_calls where verb = 'status' and env_id = $1 and created_at > $2", [envId, since])).rows[0]!.n);

  // Recovery passes while it is away: no status queued, and none waits on it.
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    await inBackground(() => t.broker.recover());
    expect(performance.now() - started).toBeLessThan(1000);
  }
  expect(await statuses()).toBe(0);

  // A user's request while recovery holds the environment's lease fails at once, saying the agent is offline.
  const token = randomUUID();
  expect(await t.broker.store.acquireLease(envId, token, 30_000)).toBeDefined();
  const started = performance.now();
  const refused = await alice("POST", "/v1/environments/away:pause");
  expect(performance.now() - started).toBeLessThan(1000);
  expect(refused.status).toBe(503);
  expect(JSON.stringify(refused.body)).toContain("is offline");
  await t.broker.store.releaseLease(envId, token);

  // Back: nothing was left waiting for it, and passes at once take one status between them.
  const back = await start();
  closers.push(() => back.close());
  expect(await statuses()).toBe(0);
  await Promise.all([0, 1, 2, 3].map(() => inBackground(() => t.broker.recover())));
  expect(await statuses()).toBeLessThanOrEqual(1);
}, 60_000);

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

it.skipIf(!dockerOk)("deletes the environment a create made when the broker waiting for it is killed (e9, kill -9)", async () => {
  const container = `islet-test-orphan-pg-${process.pid}-${randomBytes(3).toString("hex")}`;
  closers.push(() => removeContainers(container));
  const pgUrl = await startPostgresContainer(container);
  const key = randomBytes(32).toString("base64");
  const secret = `orphan-cron-${randomBytes(8).toString("hex")}`;
  const child = () => {
    const proc = spawn(process.execPath, [join(import.meta.dirname, "../agent/orphan-fixture.ts"), pgUrl, key, tempDir()], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, CRON_SECRET: secret } });
    closers.push(() => void proc.kill("SIGKILL"));
    return new Promise<{ url: string; kill: () => void }>((done) => {
      let out = "";
      proc.stdout!.on("data", (data) => {
        out += data;
        const url = /URL (\S+)/.exec(out)?.[1];
        if (url) done({ url, kill: () => void proc.kill("SIGKILL") });
      });
    });
  };
  const a = await child();
  const b = await child();
  const provider = counted();
  provider.slow.set("create", 3000);
  await agentFor(b.url, provider.client, api(b.url, TOKENS.alice));
  // The user's create goes to A, which is killed while the agent creates.
  const pending = api(a.url, TOKENS.alice)("POST", "/v1/environments", { name: "lost", provider: "mem" }).catch(() => undefined);
  await Bun.sleep(1000);
  a.kill();
  await pending;
  await Bun.sleep(3000);
  const listed = async () => ((await provider.memory.call("list", {} as never)) as { items: { envId: string }[] }).items.map((each) => each.envId);
  expect(await listed()).toHaveLength(1);
  // B's agent-calls job, past the attach window, finds the environment no broker recorded and deletes it.
  const known = async () => (await api(b.url, TOKENS.alice)<{ items: { envId: string }[] }>("GET", "/v1/environments")).body.items.map((each) => each.envId);
  for (let i = 0; i < 40 && (await listed()).length; i++) {
    await fetch(`${b.url}/internal/tick/agent-calls`, { method: "POST", headers: { authorization: `Bearer ${secret}` } });
    await Bun.sleep(250);
  }
  expect(await listed()).toEqual([]);
  expect(await known()).toEqual([]);
  const db = postgresDb(pgUrl, { max: 1 });
  closers.push(() => db.close());
  expect((await db.query("select settled_at is not null as settled from agent_calls where verb = 'create'")).rows).toEqual([{ settled: true }]);
}, 120_000);

it.skipIf(!dockerOk)("never hands a retry the id of an environment the orphan pass is deleting (r2 race)", async () => {
  const container = `islet-test-orphan-race-${process.pid}-${randomBytes(3).toString("hex")}`;
  closers.push(() => removeContainers(container));
  const pgUrl = await startPostgresContainer(container);
  const key = randomBytes(32).toString("base64");
  const proc = spawn(process.execPath, [join(import.meta.dirname, "../agent/orphan-fixture.ts"), pgUrl, key, tempDir()], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, CRON_SECRET: "unused" } });
  closers.push(() => void proc.kill("SIGKILL"));
  const a = await new Promise<string>((done) => {
    let out = "";
    proc.stdout!.on("data", (data) => {
      out += data;
      const url = /URL (\S+)/.exec(out)?.[1];
      if (url) done(url);
    });
  });
  // B, in this process, on a database whose "take the answer" round trip can be held up, as a slow round trip
  // to another instance's database would be.
  const db = postgresDb(pgUrl);
  const gate = { on: false };
  const query = db.query.bind(db);
  (db as { query: typeof db.query }).query = (async (sql: string, params?: unknown[]) => {
    if (gate.on && /^update agent_calls set consumed_at = \$2 where id = \$1 and consumed_at is null/.test(sql)) await Bun.sleep(3000);
    return query(sql as never, params as never);
  }) as typeof db.query;
  const b = await testBroker({ db, config: { database: { url: pgUrl }, encryptionKey: key, agents: { ...AGENTS, offlineAfterSeconds: 60, attachWindowSeconds: 3 } }, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  closers.push(b.close);
  const provider = counted();
  provider.slow.set("create", 3000);
  await agentFor(b.url, provider.client, api(b.url, TOKENS.alice));
  const listed = async () => ((await provider.memory.call("list", {} as never)) as { items: { envId: string }[] }).items.map((each) => each.envId);
  const known = async () => (await api(b.url, TOKENS.alice)<{ items: { envId: string; state: string }[] }>("GET", "/v1/environments")).body.items.filter((each) => each.state !== "deleted").map((each) => each.envId);

  // The create goes to A, which dies while the agent creates.
  const body = { name: "edge", provider: "mem", requestId: "req-edge-1" };
  const pending = api(a, TOKENS.alice)("POST", "/v1/environments", body).catch(() => undefined);
  await Bun.sleep(1000);
  proc.kill("SIGKILL");
  await pending;
  const done = async () => (await db.query("select 1 from agent_calls where verb = 'create' and state = 'done'")).rows.length > 0;
  for (let i = 0; i < 200 && !(await done()); i++) await Bun.sleep(50);
  const finished = Date.now();
  // The client's retry attaches inside the attach window, but takes the answer only after the orphan pass ran.
  await Bun.sleep(2500);
  gate.on = true;
  const retry = api(b.url, TOKENS.alice)("POST", "/v1/environments", body);
  await Bun.sleep(Math.max(0, finished + 3600 - Date.now()));
  expect((await inBackground(() => b.broker.agents.tick())).orphans).toBe(1);
  const refused = await retry;
  gate.on = false;
  expect(refused.status, JSON.stringify(refused.body)).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("send the request again");
  expect(await listed()).toEqual([]);
  expect(await known()).toEqual([]);
  // Sent again, it makes a new one, which is recorded.
  const again = await api(b.url, TOKENS.alice)<Environment>("POST", "/v1/environments", body);
  expect(again.status, JSON.stringify(again.body)).toBe(202);
  expect(await listed()).toEqual([again.body.envId]);
  expect(await known()).toEqual([again.body.envId]);
}, 120_000);
