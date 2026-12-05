import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AgentEnrollment, AgentView, Environment } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { enroll, startAgent } from "../agent/agent.ts";
import { AgentPolicy } from "../agent/config.ts";
import { AgentState } from "../agent/state.ts";
import { tempDir, testBroker, TOKENS } from "../testkit.ts";
import { AgentPresence, memoryObjects } from "./presence.ts";
import { createHostedHandler } from "./vercel.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
});

const hash = (credential: string) => createHash("sha256").update(credential).digest("hex");
const CREDENTIAL = `isla_${"c".repeat(43)}`;

describe("an idle agent's poll, answered from its signal", () => {
  const setup = () => {
    let clock = Date.parse("2026-12-05T12:00:00Z");
    const objects = memoryObjects();
    const presence = new AgentPresence({ object: objects.object, idleSeconds: 30, now: () => clock });
    return { objects, presence, advance: (ms: number) => (clock += ms), at: () => new Date(clock).toISOString() };
  };
  const poll = { agentId: "ag-1", working: [], revocations: { after: "7" } };

  it("answers only a known credential with nothing in flight, nothing queued and nobody using the agent", async () => {
    const { presence, objects, at, advance } = setup();
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    await presence.registered("ag-1", hash(CREDENTIAL));
    // Never served from the database yet: the first poll goes there.
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    await presence.served("ag-1", at());
    await presence.revoked(7);
    advance(1000);
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toEqual({ calls: [], nextPollSeconds: 30, revocations: { items: [], cursor: "7" } });
    expect(await presence.answerIdlePoll(`isla_${"d".repeat(43)}`, poll)).toBeUndefined();
    expect(await presence.answerIdlePoll(CREDENTIAL, { ...poll, working: ["call-1"] })).toBeUndefined();
    expect(await presence.answerIdlePoll(CREDENTIAL, { ...poll, agentId: "ag-2" })).toBeUndefined();
    expect(await presence.answerIdlePoll(CREDENTIAL, { working: [] })).toBeUndefined();
    // The gateway behind on revocations, or a first poll without a cursor: the database answers.
    expect(await presence.answerIdlePoll(CREDENTIAL, { ...poll, revocations: { after: "6" } })).toBeUndefined();
    expect(await presence.answerIdlePoll(CREDENTIAL, { ...poll, revocations: {} })).toBeUndefined();
    // A call queued: the next poll goes to the database, and the agent stays hot after it is served.
    await presence.wake("ag-1", new Date(Date.parse(at()) + 120_000).toISOString());
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    // Served within the clocks' margin (5 s) of the wake still counts as not served.
    advance(1000);
    await presence.served("ag-1", at());
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    advance(5000);
    await presence.served("ag-1", at());
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    advance(120_000);
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeDefined();
    // An hour without a poll reaching the database: one goes there.
    advance(60 * 60_000);
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    await presence.served("ag-1", at());
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeDefined();
    // With the idle marker: the refresh waits for a tick that ran against the database after the last one.
    advance(60 * 60_000 + 1000);
    let awake: string | undefined;
    expect(await presence.answerIdlePoll(CREDENTIAL, poll, async () => awake)).toBeDefined();
    awake = new Date(Date.parse(at()) - 2 * 60 * 60_000).toISOString();
    expect(await presence.answerIdlePoll(CREDENTIAL, poll, async () => awake)).toBeDefined();
    awake = at();
    expect(await presence.answerIdlePoll(CREDENTIAL, poll, async () => awake)).toBeUndefined();
    awake = undefined;
    advance(24 * 60 * 60_000);
    expect(await presence.answerIdlePoll(CREDENTIAL, poll, async () => awake)).toBeUndefined();
    await presence.served("ag-1", at());
    // Revoked: never again.
    await presence.forget("ag-1");
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    expect(objects.data.get("ag-1")!.text).not.toContain(hash(CREDENTIAL));
  });

  it("writes the agent's last poll only every heartbeat, and never over a wake written meanwhile", async () => {
    const { presence, objects, at, advance } = setup();
    await presence.registered("ag-1", hash(CREDENTIAL));
    await presence.served("ag-1", at());
    await presence.revoked(7);
    const writes = objects.writes;
    for (let i = 0; i < 20; i++) {
      advance(30_000);
      expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeDefined();
      // A refresh after the hour: served again, as the database would.
      if (i === 10) await presence.served("ag-1", at());
    }
    // 20 polls 30 s apart: a heartbeat every 115 s is every fourth poll, and one for the hour's refresh.
    expect(objects.writes - writes).toBeLessThanOrEqual(6);
    expect(Date.parse(at()) - Date.parse((await presence.state("ag-1"))!.seenAt!)).toBeLessThan(120_000);
    // A wake lands between an idle poll's read and its heartbeat write: the heartbeat loses, the wake stays.
    const object = objects.object("ag-1");
    const original = object.read;
    let woke = false;
    const racing = new AgentPresence({
      object: (name) => ({
        read: async () => {
          const read = await original();
          if (!woke) {
            woke = true;
            await presence.wake("ag-1", at());
          }
          return read;
        },
        write: objects.object(name).write,
      }),
      idleSeconds: 30,
      now: () => Date.parse(at()) + 120_000,
    });
    await racing.answerIdlePoll(CREDENTIAL, poll);
    expect(JSON.parse(objects.data.get("ag-1")!.text).wakeAt).toBeDefined();
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
  });

  it("mends a registration whose signal was lost at the next poll the database answers, but never a revoked agent's", async () => {
    const { presence, objects, at, advance } = setup();
    await presence.revoked(7);
    // S3 refused the registration's write: every poll goes to the database, which writes servedAt and the hash.
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    await presence.served("ag-1", at(), hash(CREDENTIAL));
    advance(1000);
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeDefined();
    await presence.forget("ag-1");
    await presence.served("ag-1", at(), hash(CREDENTIAL));
    expect(await presence.answerIdlePoll(CREDENTIAL, poll)).toBeUndefined();
    expect(objects.data.get("ag-1")!.text).not.toContain(hash(CREDENTIAL));
  });

  it("keeps the newest revocation, never an older one", async () => {
    const { presence, objects } = setup();
    await presence.revoked(9);
    await presence.revoked(4);
    expect(JSON.parse(objects.data.get("_revocations")!.text)).toEqual({ v: 1, top: 9 });
  });
});

describe("adaptive polling through the hosted handler (review S8)", () => {
  it("answers an idle agent without the database, and picks up a user's call within one interval, then at once while hot", async () => {
    const objects = memoryObjects();
    const presence = new AgentPresence({ object: objects.object, idleSeconds: 1, revocationsCacheMs: 0 });
    const t = await testBroker({
      config: { agents: { pollWaitSeconds: 2, pollIntervalMs: 50, offlineAfterSeconds: 5, leaseSeconds: 10, backgroundWaitSeconds: 1, pollIdleSeconds: 1, hotSeconds: 3 }, telemetry: { gaugeRefresh: "tick" } },
      agentSignals: presence,
    });
    closers.push(t.close);
    const handler = createHostedHandler({}, { logger: silentLogger, broker: async () => t.broker, idleGate: false, agentPresence: presence });
    closers.push(() => handler.close());
    const front = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => handler.fetch(request) });
    closers.push(() => front.stop(true));
    const url = `http://127.0.0.1:${front.port}`;

    const alice = t.as(TOKENS.alice);
    const created = await alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
    const dir = tempDir();
    const state = new AgentState(join(dir, "state"));
    const credential = await enroll({ controlPlane: url, token: created.body.token, name: "idle-agent", version: "test" });
    state.saveCredential(credential);
    const polls: number[] = [];
    const counting = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await fetch(input, init);
      if (new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname === "/v1/agent/poll") polls.push(Date.now());
      return response;
    }) as typeof fetch;
    const agent = await startAgent({
      controlPlane: url,
      state,
      credential,
      providers: { mem: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
      gateway: { listen: { host: "127.0.0.1", port: 0 } },
      fetch: counting,
      policy: AgentPolicy.parse({}),
      auditPath: join(dir, "audit.jsonl"),
      version: "test",
      logger: silentLogger,
    });
    closers.push(() => agent.close());
    // Settle: the first polls reach the database (registration, the gateway's first revocations).
    await Bun.sleep(2500);

    // Idle: polls every second, and not one query.
    const db = t.broker.store.db;
    const query = db.query.bind(db);
    let queries = 0;
    db.query = ((...args: Parameters<typeof query>) => (queries++, query(...args))) as typeof db.query;
    const before = polls.length;
    await Bun.sleep(4000);
    const idlePolls = polls.length - before;
    expect(idlePolls).toBeGreaterThanOrEqual(3);
    expect(idlePolls).toBeLessThanOrEqual(6);
    expect(queries).toBe(0);
    db.query = query;
    // The agent is online for the console, from its signal.
    const views = await alice<{ items: AgentView[] }>("GET", "/v1/agents");
    expect(views.body.items.find((a) => a.name === "idle-agent")?.online).toBe(true);

    // A user's call: the idle agent picks it up within one interval.
    const started = Date.now();
    const env = await alice<Environment>("POST", "/v1/environments", { name: "s8", provider: "mem" });
    expect([201, 202]).toContain(env.status);
    for (let i = 0; i < 100 && (await alice<Environment>("GET", "/v1/environments/s8")).body.state !== "ready"; i++) await Bun.sleep(50);
    const cold = Date.now() - started;
    expect(cold).toBeLessThan(1000 + 1500);
    // Hot now: the next call is picked up at once, by a held poll.
    const hotStarted = Date.now();
    expect((await alice("POST", "/v1/environments/s8:pause", {})).status).toBeLessThan(300);
    for (let i = 0; i < 100 && (await alice<Environment>("GET", "/v1/environments/s8")).body.state !== "paused"; i++) await Bun.sleep(20);
    const hot = Date.now() - hotStarted;
    expect(hot).toBeLessThan(1000);
    console.log(`S8 in-process: ${idlePolls} idle polls in 4 s, ${queries} queries; cold pickup ${cold} ms (interval 1 s), hot ${hot} ms`);
  }, 30_000);
});

describe("S3 state errs only toward Postgres (second review)", () => {
  async function setup(gateway = false) {
    let clock = Date.parse("2026-12-05T12:00:00Z");
    const objects = memoryObjects();
    const presence = new AgentPresence({ object: objects.object, idleSeconds: 30, now: () => clock });
    const t = await testBroker({
      // The hosted profile's adaptive settings: 30 s idle, 300 s offline, 120 s hot; lease 120 s.
      config: { agents: { pollWaitSeconds: 25, pollIntervalMs: 50, offlineAfterSeconds: 300, leaseSeconds: 120, backgroundWaitSeconds: 1, pollIdleSeconds: 30, hotSeconds: 120 } },
      agentSignals: presence,
      now: () => clock,
    });
    closers.push(t.close);
    const alice = t.as(TOKENS.alice);
    const created = await alice<{ token: string }>("POST", "/v1/agents/enrollments", {});
    const done = await t.as(undefined)<{ agentId: string; credential: string }>("POST", "/v1/agent/enroll", { token: created.body.token, name: "laptop" });
    const { agentId, credential } = done.body;
    const agent = t.as(credential);
    const registered = await agent<{ gatewayId?: string }>("POST", "/v1/agent/register", { version: "test", providers: [], ...(gateway ? { gateway: { url: "https://gw.example.test" } } : {}) });
    expect(registered.status).toBe(200);
    const calls = async () => (await t.broker.store.db.query<{ state: string }>("select state from agent_calls where agent_id = $1", [agentId])).rows.map((r) => r.state);
    return { t, alice, agent, agentId, credential, presence, objects, gatewayId: registered.body.gatewayId, calls, advance: (ms: number) => (clock += ms), now: () => clock };
  }

  it("B1: a wake S3 refuses fails the call, and none is queued; a wake that lands sends the next poll to Postgres", async () => {
    const s = await setup();
    await s.agent("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 });
    s.advance(1000);
    expect(await s.presence.answerIdlePoll(s.credential, { agentId: s.agentId, working: [] })).toBeDefined();
    s.objects.failWrites = true;
    // Before: queued, then every idle poll answered "nothing" until the call expired (E1).
    const refused = await s.t.broker.agents.call(s.agentId, "mem", "create", { envId: "env-rv" }, { timeoutMs: 600_000 }).then(() => undefined, (error: Error & { code?: string; retryable?: boolean }) => error);
    expect(refused?.code).toBe("backend_unavailable");
    expect(refused?.retryable).toBe(true);
    expect(await s.calls()).toEqual([]);
    s.objects.failWrites = false;
    void s.t.broker.agents.call(s.agentId, "mem", "create", { envId: "env-rv" }, { timeoutMs: 600_000 }).catch(() => undefined);
    for (let i = 0; i < 100 && !(await s.calls()).length; i++) await Bun.sleep(10);
    expect(await s.calls()).toEqual(["queued"]);
    s.advance(30_000);
    expect(await s.presence.answerIdlePoll(s.credential, { agentId: s.agentId, working: [] })).toBeUndefined();
  }, 30_000);

  it("B2: a lapsed lease is requeued only after the agent is woken, by the agent-calls job and by a poll", async () => {
    const s = await setup();
    await s.agent("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 });
    s.advance(1000);
    void s.t.broker.agents.call(s.agentId, "mem", "create", { envId: "env-rv" }, { timeoutMs: 600_000 }).catch(() => undefined);
    for (let i = 0; i < 100 && !(await s.calls()).length; i++) await Bun.sleep(10);
    s.advance(5000);
    const claimed = await s.agent<{ calls: { id: string }[] }>("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 });
    expect(claimed.body.calls).toHaveLength(1);
    // The agent dies holding it; once no longer hot its polls are answered from S3.
    s.advance(130_000);
    await s.agent("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 });
    // (that poll found the lapsed lease itself and requeued it after a wake: claim it again and lapse it once more)
    expect(await s.calls()).toEqual(["leased"]);
    s.advance(130_000);
    // S3 refuses: the job leaves it leased (and lapsed) rather than queue a call the idle polls would not see.
    s.objects.failWrites = true;
    expect((await s.t.broker.agents.tick()).requeued).toBe(0);
    expect(await s.calls()).toEqual(["leased"]);
    s.objects.failWrites = false;
    expect((await s.t.broker.agents.tick()).requeued).toBe(1);
    // Before: the restarted agent's idle polls were all answered "nothing" and the call expired (E2).
    s.advance(30_000);
    expect(await s.presence.answerIdlePoll(s.credential, { agentId: s.agentId, working: [] })).toBeUndefined();
    const again = await s.agent<{ calls: { id: string }[] }>("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 });
    expect(again.body.calls).toHaveLength(1);
  }, 30_000);

  it("S1: a revocation is marked pending in S3 before it is saved; S3 refusing the mark refuses the revocation", async () => {
    const s = await setup(true);
    const first = await s.agent<{ revocations: { cursor: string } }>("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0, revocations: {} });
    await s.t.broker.store.addRevocations([{ envId: "env-a", user: "bob", scope: "all" }]);
    const second = await s.agent<{ revocations: { cursor: string } }>("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0, revocations: { after: first.body.revocations.cursor } });
    const known = second.body.revocations.cursor;
    s.advance(11_000);
    const idle = { agentId: s.agentId, working: [], revocations: { after: known } };
    expect(await s.presence.answerIdlePoll(s.credential, idle)).toBeDefined();
    // Before: saved, the signal's write failed, and idle polls said "nothing new" for an hour (E3).
    s.objects.failWrites = true;
    expect(await s.t.broker.store.addRevocations([{ envId: "env-b", user: "bob", scope: "all" }]).then(() => "saved", (e: Error & { code?: string }) => e.code)).toBe("backend_unavailable");
    s.objects.failWrites = false;
    expect((await s.t.broker.revocations(known, s.gatewayId!)).cursor).toBe(known);
    // The mark lands and the save does, but the newest id's write fails: the mark stays, polls ask Postgres.
    const objects = s.objects;
    const write = objects.object("_revocations").write;
    let writes = 0;
    const presence = new AgentPresence({
      object: (name) => (name === "_revocations" ? { read: objects.object(name).read, write: async (body, etag) => (++writes === 2 ? Promise.reject(new Error("refused")) : write(body, etag)) } : objects.object(name)),
      idleSeconds: 30,
      now: s.now,
      revocationsCacheMs: 0,
    });
    s.t.broker.store.onRevoking = () => presence.revoking();
    s.t.broker.store.onRevoked = (top, startedAt) => presence.revoked(top, startedAt).catch(() => undefined);
    await s.t.broker.store.addRevocations([{ envId: "env-c", user: "bob", scope: "all" }]);
    for (let i = 0; i < 3; i++) {
      s.advance(30_000);
      expect(await presence.answerIdlePoll(s.credential, idle)).toBeUndefined();
    }
    // A poll Postgres answers writes the newest id and, once the mark is older than 2 minutes, clears it.
    await presence.revocationsServed(Number((await s.t.broker.revocations(known, s.gatewayId!)).cursor));
    expect(await presence.answerIdlePoll(s.credential, idle)).toBeUndefined();
    s.advance(60_000);
    await presence.revocationsServed(Number((await s.t.broker.revocations(known, s.gatewayId!)).cursor));
    const newest = (await s.t.broker.revocations(known, s.gatewayId!)).cursor;
    expect(await presence.answerIdlePoll(s.credential, { ...idle, revocations: { after: newest } })).toBeDefined();
  }, 30_000);

  it("S1: a change that takes access away marks the revocation first; S3 refusing the mark leaves it unmade", async () => {
    const s = await setup(true);
    const made = await s.alice<{ id: string }>("POST", "/v1/networks", { name: "rv-net" });
    expect(made.status).toBe(201);
    s.objects.failWrites = true;
    // Before: the change was saved first, so a refused revocation failed the request after the network was gone.
    const refused = await s.alice<{ error: { code: string } }>("DELETE", "/v1/networks/rv-net");
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe("backend_unavailable");
    expect((await s.alice("GET", "/v1/networks/rv-net")).status).toBe(200);
    s.objects.failWrites = false;
    expect((await s.alice("DELETE", "/v1/networks/rv-net")).status).toBeLessThan(300);
    expect((await s.alice("GET", "/v1/networks/rv-net")).status).toBe(404);
  }, 30_000);

  it("S6: a revoke S3 refuses changes nothing; one that lands sends every poll to Postgres, which refuses it", async () => {
    const s = await setup();
    await s.agent("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 });
    s.objects.failWrites = true;
    // Before: revoked in Postgres, the forget's write failed, and S3 answered its polls 200 for 50 minutes (E4).
    expect((await s.alice("DELETE", `/v1/agents/${s.agentId}`)).status).toBe(503);
    s.objects.failWrites = false;
    expect((await s.agent("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 })).status).toBe(200);
    expect((await s.alice("DELETE", `/v1/agents/${s.agentId}`)).status).toBe(200);
    s.advance(30_000);
    expect(await s.presence.answerIdlePoll(s.credential, { agentId: s.agentId, working: [] })).toBeUndefined();
    expect((await s.agent("POST", "/v1/agent/poll", { agentId: s.agentId, working: [], waitSeconds: 0 })).status).toBe(401);
    // A rotation S3 refuses keeps the old credential.
    const other = await setup();
    other.objects.failWrites = true;
    expect((await other.agent("POST", "/v1/agent/credential:rotate", {})).status).toBe(503);
    other.objects.failWrites = false;
    expect((await other.agent("POST", "/v1/agent/poll", { agentId: other.agentId, working: [], waitSeconds: 0 })).status).toBe(200);
  }, 30_000);

  it("N1: a registration that lost the race to a revoke never un-forgets the agent", async () => {
    const objects = memoryObjects();
    const clock = Date.parse("2026-12-05T12:00:00Z");
    const presence = new AgentPresence({ object: objects.object, idleSeconds: 30, now: () => clock + 1000 });
    await presence.registered("ag-1", hash(CREDENTIAL));
    await presence.served("ag-1", new Date(clock).toISOString(), hash(CREDENTIAL));
    await presence.forget("ag-1");
    // Before: registered() dropped `forgotten`, and the revoked agent's idle polls were answered again (E5).
    await presence.registered("ag-1", hash(CREDENTIAL));
    await presence.served("ag-1", new Date(clock).toISOString(), hash(CREDENTIAL));
    expect(await presence.answerIdlePoll(CREDENTIAL, { agentId: "ag-1", working: [] })).toBeUndefined();
    expect(JSON.parse(objects.data.get("ag-1")!.text).forgotten).toBe(true);
  });
});
