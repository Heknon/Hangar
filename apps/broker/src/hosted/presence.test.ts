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
