import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { AgentEnrollment, Environment, PendingAnswer } from "@islet/protocol";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { api, tempDir, testBroker, TOKENS } from "../testkit.ts";
import { enroll, startAgent } from "../agent/agent.ts";
import { AgentPolicy } from "../agent/config.ts";
import { AgentState } from "../agent/state.ts";
import { createHostedHandler } from "../hosted/vercel.ts";
import { inlineRemaining, Pending, stopWaitingIfDue, withInlineWait } from "./pending.ts";

/**
 * Pending operations (the hosted profile's bounded requests): a lifecycle request that waits on an agent longer
 * than `agents.inlineWaitSeconds` answers 202 with the operation pending, never a timeout; the caller's retry takes
 * the answer, and without one the agent-calls job finishes it from the agent's answer (adopt, not delete).
 */

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
});

const AGENTS = { pollWaitSeconds: 1, pollIntervalMs: 50, offlineAfterSeconds: 3600, leaseSeconds: 30, backgroundWaitSeconds: 1, inlineWaitSeconds: 1 };

function slowed(options: Parameters<typeof memoryProvider>[0] = {}) {
  const memory = inProcessClient(memoryProvider({ readyAfterMs: 0, ...options }));
  const ran: string[] = [];
  const slow = new Map<string, number>();
  const client: ProviderClient = {
    description: "slowed",
    call: (async (verb: string, request: Record<string, unknown>, options?: unknown) => {
      ran.push(verb);
      const ms = slow.get(verb);
      if (ms) await Bun.sleep(ms);
      return memory.call(verb as never, request as never, options as never);
    }) as ProviderClient["call"],
  };
  return { client, memory, ran, slow };
}

async function setup(memory: Parameters<typeof memoryProvider>[0] = {}) {
  const t = await testBroker({ config: { agents: AGENTS } });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const provider = slowed(memory);
  const dir = tempDir();
  const state = new AgentState(join(dir, "state"));
  const created = await alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
  const credential = await enroll({ controlPlane: t.url, token: created.body.token, version: "test" });
  state.saveCredential(credential);
  const agent = await startAgent({ controlPlane: t.url, state, credential, providers: { mem: provider.client }, policy: AgentPolicy.parse({}), auditPath: join(dir, "audit.jsonl"), version: "test", logger: silentLogger });
  closers.push(() => agent.close());
  return { t, alice, provider };
}

async function reach(as: ReturnType<typeof api>, name: string, want: string | undefined): Promise<Environment | undefined> {
  let last: { status: number; body: Environment } | undefined;
  for (let i = 0; i < 300; i++) {
    last = await as<Environment>("GET", `/v1/environments/${name}`);
    if (want === undefined ? last.status === 404 : last.body.state === want) return last.body;
    await Bun.sleep(50);
  }
  throw new Error(`${name} is ${last?.status} ${last?.body.state}, not ${want ?? "gone"}`);
}

/** Runs the agent-calls job's part until nothing is left pending. */
async function adoptAll(t: Awaited<ReturnType<typeof setup>>["t"], waitMs = 15_000) {
  for (const until = Date.now() + waitMs; Date.now() < until; ) {
    const { rows } = await t.broker.store.db.query("select count(*)::int as n from pending_ops");
    if (Number(rows[0]!.n) === 0) return;
    // The job looks at each operation a few seconds after it was answered: let the test's clock skip that.
    await t.broker.store.db.query("update pending_ops set next_at = $1", [new Date(0).toISOString()]);
    await t.broker.adoptPending();
    await Bun.sleep(200);
  }
  throw new Error("pending operations were never finished");
}

describe("the inline bound", () => {
  it("throws Pending only inside a bounded request, once its time is up", async () => {
    expect(inlineRemaining()).toBeUndefined();
    expect(() => stopWaitingIfDue("x")).not.toThrow();
    await withInlineWait(20, async () => {
      expect(inlineRemaining()).toBeGreaterThan(0);
      await Bun.sleep(40);
      expect(() => stopWaitingIfDue("the move")).toThrow(Pending);
    });
  });
});

describe("pending lifecycle operations", () => {
  it("answers a slow create 202 pending with its requestId, and the same request again takes the environment", async () => {
    const { alice, provider } = await setup();
    provider.slow.set("create", 3000);
    const started = Date.now();
    const first = await alice<PendingAnswer>("POST", "/v1/environments", { name: "slow", provider: "mem" });
    expect(Date.now() - started).toBeLessThan(2900);
    expect(first.status).toBe(202);
    expect(first.body.pending).toMatchObject({ operation: "create", retryAfterSeconds: 5 });
    const requestId = first.body.pending.requestId!;
    expect(requestId).toBeTruthy();
    await Bun.sleep(3000);
    const again = await alice<Environment>("POST", "/v1/environments", { name: "slow", provider: "mem", requestId });
    expect(again.status).toBe(202);
    expect(again.body.name).toBe("slow");
    await reach(alice, "slow", "ready");
    // One create on the agent; nothing deleted as an orphan.
    expect(provider.ran.filter((v) => v === "create")).toHaveLength(1);
    expect(provider.ran).not.toContain("delete");
  });

  it("finishes a create nobody came back for from the agent's answer (adopted, not deleted)", async () => {
    const { t, alice, provider } = await setup();
    provider.slow.set("create", 2500);
    const first = await alice<PendingAnswer>("POST", "/v1/environments", { name: "left", provider: "mem" });
    expect(first.status).toBe(202);
    expect((await alice("GET", "/v1/environments/left")).status).toBe(404);
    await Bun.sleep(2700);
    await adoptAll(t);
    const env = await reach(alice, "left", "ready");
    expect(env?.owner).toBe("alice");
    expect(provider.ran.filter((v) => v === "create")).toHaveLength(1);
    expect(provider.ran).not.toContain("delete");
    // The orphan sweep leaves it alone: it is recorded.
    await t.broker.store.db.query("update agent_calls set expires_at = $1", [new Date(0).toISOString()]);
    await t.broker.agents.tick();
    expect(provider.ran).not.toContain("delete");
  });

  it("answers a slow pause with the environment pausing, and the job finishes it", async () => {
    const { t, alice, provider } = await setup();
    expect((await alice("POST", "/v1/environments", { name: "p", provider: "mem" })).status).toBe(202);
    await reach(alice, "p", "ready");
    provider.slow.set("pause", 2500);
    const paused = await alice<PendingAnswer>("POST", "/v1/environments/p:pause", {});
    expect(paused.status).toBe(202);
    expect(paused.body.pending.operation).toBe("pause");
    expect(paused.body.environment).toMatchObject({ name: "p", state: "pausing" });
    await Bun.sleep(2700);
    await adoptAll(t);
    await reach(alice, "p", "paused");
    expect(provider.ran.filter((v) => v === "pause")).toHaveLength(1);
  });

  it("answers a slow delete pending, and the job finishes it", async () => {
    const { t, alice, provider } = await setup();
    expect((await alice("POST", "/v1/environments", { name: "d", provider: "mem" })).status).toBe(202);
    await reach(alice, "d", "ready");
    provider.slow.set("delete", 2500);
    const deleted = await alice<PendingAnswer>("DELETE", "/v1/environments/d");
    expect(deleted.status).toBe(202);
    expect(deleted.body.pending.operation).toBe("delete");
    await Bun.sleep(2700);
    await adoptAll(t);
    await reach(alice, "d", undefined);
  });

  it("drops a pending pause that another operation superseded, running nothing twice", async () => {
    const { t, alice, provider } = await setup();
    expect((await alice("POST", "/v1/environments", { name: "s", provider: "mem" })).status).toBe(202);
    await reach(alice, "s", "ready");
    provider.slow.set("pause", 2500);
    expect((await alice("POST", "/v1/environments/s:pause", {})).status).toBe(202);
    await Bun.sleep(2700);
    provider.slow.clear();
    // The user came back: the retry took the answer, so the job has nothing left to do.
    await alice("POST", "/v1/environments/s:pause", {});
    await reach(alice, "s", "paused");
    await adoptAll(t);
    expect(provider.ran.filter((v) => v === "pause")).toHaveLength(1);
  });

  it("R-recreate: a slow recreate through the function answers 202 pending in time, not 503, and the job adopts it", async () => {
    const { t, alice, provider } = await setup();
    expect((await alice("POST", "/v1/environments", { name: "r", provider: "mem" })).status).toBe(202);
    const before = (await reach(alice, "r", "ready"))!;
    expect((await alice("DELETE", "/v1/environments/r")).status).toBe(200);
    provider.slow.set("create", 4000);
    // The bridge's limit is 3 s here; before, the recreate rode it and answered 503 while the work went on.
    const handler = createHostedHandler({}, { broker: async () => t.broker, idleGate: false, requestTimeoutMs: 3000 });
    closers.push(() => handler.close());
    const started = Date.now();
    const res = await handler.fetch(new Request(`http://localhost/v1/environments/${before.envId}:recreate`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}` } }));
    expect(Date.now() - started).toBeLessThan(2900);
    expect(res.status).toBe(202);
    const answer = (await res.json()) as PendingAnswer;
    expect(answer.pending).toMatchObject({ operation: "recreate" });
    expect(answer.pending.requestId).toBeTruthy();
    // Nobody comes back (the instance froze after answering): the job finishes it from the agent's answer.
    await Bun.sleep(4200);
    await adoptAll(t);
    const again = (await reach(alice, "r", "ready"))!;
    expect(again.envId).not.toBe(before.envId);
    expect(provider.ran.filter((v) => v === "create")).toHaveLength(2);
    expect(provider.ran.filter((v) => v === "delete")).toHaveLength(1);
    // The same requestId again gets the same environment, and runs nothing.
    const retried = await alice<Environment>("POST", `/v1/environments/${before.envId}:recreate`, { requestId: answer.pending.requestId });
    expect(retried.status).toBe(202);
    expect(retried.body.envId).toBe(again.envId);
    expect(provider.ran.filter((v) => v === "create")).toHaveLength(2);
  });

  it("answers a slow fork 202 pending with its requestId, and the same request again takes the fork", async () => {
    const { alice, provider } = await setup({ disk: { methods: ["volume-clone"] } });
    expect((await alice("POST", "/v1/environments", { name: "src", provider: "mem" })).status).toBe(202);
    await reach(alice, "src", "ready");
    provider.slow.set("create", 3000);
    const creates = provider.ran.filter((v) => v === "create").length;
    const first = await alice<PendingAnswer>("POST", "/v1/environments/src:fork", { name: "copy" });
    expect(first.status).toBe(202);
    expect(first.body.pending).toMatchObject({ operation: "fork" });
    const requestId = first.body.pending.requestId!;
    await Bun.sleep(3000);
    const again = await alice<{ envId: string; name: string; method: string }>("POST", "/v1/environments/src:fork", { name: "copy", requestId });
    expect(again.status).toBe(202);
    expect(again.body.name).toBe("copy");
    await reach(alice, "copy", "ready");
    // A retry after it is made gets it back rather than "you already have an environment named copy".
    const third = await alice<{ envId: string }>("POST", "/v1/environments/src:fork", { name: "copy", requestId });
    expect(third.status).toBe(202);
    expect(third.body.envId).toBe(again.body.envId);
    expect(provider.ran.filter((v) => v === "create").length - creates).toBe(1);
  });

  it("waits as long as it always did without a bound (islet server start)", async () => {
    const t = await testBroker({ config: { agents: { ...AGENTS, inlineWaitSeconds: undefined } } });
    closers.push(t.close);
    expect(t.broker.inlineWaitMs).toBeUndefined();
  });
});
