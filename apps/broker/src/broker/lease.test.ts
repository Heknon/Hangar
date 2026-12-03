import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { assertLeaseHeld, holding } from "./lease.ts";
import { api, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

/**
 * The lifecycle lease: every change to an environment's lifecycle (pause, resume, archive steps, escalation,
 * ttl, recovery, delete, recreate) holds it, so none of them interleave. These drive the orders a race
 * would take, by holding one change inside its provider call while another tries.
 */

const HOUR = 3_600_000;
const LEASE_MS = 300;

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `leaseWaitMs`: these tests see a held lease refuse at once, but for the one about waiting. */
async function setup(leaseWaitMs = 0) {
  let now = Date.parse("2026-11-01T10:00:00Z");
  const memory = memoryProvider({ readyAfterMs: 0, now: () => now });
  const provider = spyClient(inProcessClient(memory));
  const call = provider.call;
  /**
   * The next call of a verb, held until released: `hold("resume")` holds it before the provider acts, and
   * `hold("status", "after")` after it answered, so the answer comes back late (as a slow GET's would).
   */
  const held = new Map<string, { entered: () => void; go: Promise<void>; after: boolean }>();
  provider.call = async (verb, request) => {
    const gate = held.get(verb);
    if (!gate) return call(verb, request);
    held.delete(verb);
    if (gate.after) {
      const answer = await call(verb, request).then((value) => ({ value }), (error: unknown) => ({ error }));
      gate.entered();
      await gate.go;
      if ("error" in answer) throw answer.error;
      return answer.value;
    }
    gate.entered();
    await gate.go;
    return call(verb, request);
  };
  const hold = (verb: string, when: "before" | "after" = "before") => {
    let release = () => {};
    let entered = () => {};
    const go = new Promise<void>((resolve) => (release = resolve));
    const arrived = new Promise<void>((resolve) => (entered = resolve));
    held.set(verb, { entered, go, after: when === "after" });
    return { release, arrived };
  };
  const policy = Policy.parse({ ...testPolicy({ running: 5, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } });
  const broker = await startBroker(testConfig(tempDir()), { db: testDb(), providers: { local: provider }, policy, templates: testTemplates(), eventPollMs: 20, reaper: false, now: () => now, leaseMs: LEASE_MS, leaseWaitMs });
  running.push(broker);
  const alice = api(broker.url, TOKENS.alice);
  const create = async (body: Record<string, unknown> = {}) => (await alice<Environment>("POST", "/v1/environments", { template: "default", ...body })).body;
  const calls = (verb: string, envId?: string) => provider.calls.filter((c) => c.verb === verb && (!envId || (c.request as { envId?: string }).envId === envId));
  /** An environment wanted running whose provider stopped it on its own: what recovery restarts. */
  const crashed = async () => {
    const env = await create();
    await memory.pause({ envId: env.envId } as never);
    return env;
  };
  /** What the bundle does as the environment pauses: upload a snapshot with its own credential. */
  const snapshot = async (envId: string) => {
    const token = [...provider.calls].reverse().find((c) => c.verb === "create" && (c.request as { envId?: string }).envId === undefined)!;
    const response = await fetch(`${broker.url}/v1/environment/snapshot?reason=pause`, {
      method: "PUT",
      headers: { authorization: `Bearer ${(token.request as { hangar: { token: string } }).hangar.token}`, "content-type": "application/gzip" },
      body: new Uint8Array(Buffer.from(envId)),
    });
    expect(response.status).toBe(201);
  };
  return { ...broker, alice, create, crashed, hold, calls, memory, snapshot, now: () => now, advance: (ms: number) => (now += ms) };
}

describe("the lifecycle lease", () => {
  it("keeps the reaper's next pause step off an environment a user is resuming, and the resume wins", async () => {
    const t = await setup();
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle: { pause: [{ idle: "1h" }, { after: "1h", level: "archive" }] } } } } });
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    t.advance(2 * HOUR);
    const pauses = t.calls("pause").length;
    const slow = t.hold("resume");
    const resuming = t.alice("POST", `/v1/environments/${env.envId}:resume`, {});
    await slow.arrived;
    // The step is due, but the user's resume holds the environment: the reaper leaves it for the next pass.
    await t.broker.reap();
    expect(t.calls("pause")).toHaveLength(pauses);
    // Nor did it write its step over the record the resume is about to clear.
    expect((await t.broker.store.getEnv(env.envId))!.pause).toMatchObject({ level: "stop", step: 0 });
    expect((await t.broker.store.getEnv(env.envId))!.pause).not.toHaveProperty("archive");
    slow.release();
    expect((await resuming).status).toBe(202);
    // The next pass finds it resumed: nothing to step any more.
    await t.broker.reap();
    expect([t.calls("pause").length, t.calls("delete").length]).toEqual([pauses, 0]);
    const row = (await t.broker.store.getEnv(env.envId))!;
    expect([row.desiredState, row.pause]).toEqual(["running", undefined]);
  });

  it("keeps a slow resume's lease alive past its length, so recovery does not start the environment a second time", async () => {
    const t = await setup();
    const env = await t.crashed();
    const slow = t.hold("resume");
    const resuming = t.alice("POST", `/v1/environments/${env.envId}:resume`, {});
    await slow.arrived;
    const holder = await t.broker.store.leaseHolder(env.envId);
    // Well past the lease's length, on the lease's clock; the holder renews it meanwhile.
    t.advance(4 * LEASE_MS);
    await wait(LEASE_MS / 2);
    expect(await t.broker.recover()).toEqual([]);
    expect(await t.broker.store.leaseHolder(env.envId)).toBe(holder);
    slow.release();
    expect((await resuming).status).toBe(202);
    expect(t.calls("resume", env.envId)).toHaveLength(1);
    expect(await t.broker.store.leaseHolder(env.envId)).toBeUndefined();
  });

  it("takes over a dead holder's lease once it runs out, and the dead holder's late release lets go of nothing", async () => {
    const t = await setup();
    const env = await t.crashed();
    // A holder that died: it took the lease and never renewed it.
    expect(await t.broker.store.acquireLease(env.envId, "dead-holder", LEASE_MS, new Date(Date.parse("2026-11-01T10:00:00Z")).toISOString())).toBeDefined();
    expect(await t.broker.recover()).toEqual([]);
    t.advance(2 * LEASE_MS);
    // Expired: recovery takes it over and restarts the environment, held inside its resume.
    const slow = t.hold("resume");
    const recovering = t.broker.recover();
    await slow.arrived;
    await t.broker.store.releaseLease(env.envId, "dead-holder");
    const holder = await t.broker.store.leaseHolder(env.envId);
    expect(holder).not.toBe("dead-holder");
    expect(holder).toBeDefined();
    // So a user's resume meanwhile is still told to wait.
    const meanwhile = await t.alice<{ error: { code: string; retryable: boolean } }>("POST", `/v1/environments/${env.envId}:resume`, {});
    expect([meanwhile.status, meanwhile.body.error.code, meanwhile.body.error.retryable]).toEqual([409, "conflict", true]);
    slow.release();
    expect(await recovering).toEqual([env.envId]);
    expect(t.calls("resume", env.envId)).toHaveLength(1);
  });

  it("lets a user's change wait out a short look by recovery instead of refusing it", async () => {
    const t = await setup(3000);
    const env = await t.create();
    // Recovery looks at every running environment, under its lease, for as long as its provider's status takes.
    const look = t.hold("status");
    const recovering = t.broker.recover();
    await look.arrived;
    const deleting = t.alice<{ error?: { code: string } }>("DELETE", `/v1/environments/${env.envId}`);
    await wait(150);
    look.release();
    expect(await recovering).toEqual([]);
    expect((await deleting).status).toBe(200);
  });

  it("asks for the lease less and less often while it waits, so many waiters do not hammer the database", async () => {
    const t = await setup(3000);
    const env = await t.create();
    const store = t.broker.store;
    const acquire = store.acquireLease.bind(store);
    let asked = 0;
    store.acquireLease = (...args: Parameters<typeof acquire>) => (asked++, acquire(...args));
    const look = t.hold("status");
    const recovering = t.broker.recover();
    await look.arrived;
    asked = 0;
    const deleting = t.alice("DELETE", `/v1/environments/${env.envId}`);
    await wait(1500);
    const meanwhile = asked;
    look.release();
    await recovering;
    expect((await deleting).status).toBe(200);
    // Every 50 ms would be 30 asks in 1.5 s; backing off 50, 100, then 200 ms is about 9.
    expect(meanwhile).toBeGreaterThan(3);
    expect(meanwhile).toBeLessThan(13);
  });

  it("makes every other lifecycle change wait while one runs, in each order", async () => {
    const t = await setup();
    const conflict = async (path: string, body = {}) => {
      const answer = await t.alice<{ error?: { code: string; retryable: boolean } }>("POST", path, body);
      return [answer.status, answer.body.error?.code, answer.body.error?.retryable];
    };

    // A resume during the reaper's archive step: told to wait; the archive goes on.
    const stepped = await t.create({ spec: { customizations: { hangar: { lifecycle: { pause: [{ idle: "1h" }, { after: "1h", level: "archive" }] } } } } });
    await t.alice("POST", `/v1/environments/${stepped.envId}:pause`, {});
    t.advance(2 * HOUR);
    const step = t.hold("status");
    const escalating = t.broker.reap();
    await step.arrived;
    expect(await conflict(`/v1/environments/${stepped.envId}:resume`)).toEqual([409, "conflict", true]);
    step.release();
    await escalating;
    expect((await t.broker.store.getEnv(stepped.envId))!.pause).toMatchObject({ level: "archive" });

    // A user's pause, and a delete, during a resume.
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    const slow = t.hold("resume");
    const resuming = t.alice("POST", `/v1/environments/${env.envId}:resume`, {});
    await slow.arrived;
    expect(await conflict(`/v1/environments/${env.envId}:pause`)).toEqual([409, "conflict", true]);
    expect((await t.alice<{ error: { code: string } }>("DELETE", `/v1/environments/${env.envId}`)).status).toBe(409);
    slow.release();
    expect((await resuming).status).toBe(202);

    // A resume during recovery's restart.
    const crashed = await t.crashed();
    const restart = t.hold("resume");
    const recovering = t.broker.recover();
    await restart.arrived;
    expect(await conflict(`/v1/environments/${crashed.envId}:resume`)).toEqual([409, "conflict", true]);
    restart.release();
    expect(await recovering).toEqual([crashed.envId]);

    // Recovery during a user's pause: the environment it would restart is being paused on purpose.
    const pausing = await t.create();
    const pauseCall = t.hold("pause");
    const userPause = t.alice("POST", `/v1/environments/${pausing.envId}:pause`, {});
    await pauseCall.arrived;
    await t.memory.pause({ envId: pausing.envId } as never);
    expect(await t.broker.recover()).toEqual([]);
    pauseCall.release();
    expect((await userPause).status).toBe(202);
    expect(t.calls("resume", pausing.envId)).toHaveLength(0);
  });

  it("keeps a rename off an environment being deleted, and a renamed name off a deleted one (X1)", async () => {
    const t = await setup();
    const env = await t.create({ name: "before" });
    const deleting = t.hold("delete");
    const deleted = t.alice("DELETE", `/v1/environments/${env.envId}`);
    await deleting.arrived;
    const renamed = await t.alice<{ error?: { code: string; retryable: boolean } }>("PATCH", `/v1/environments/${env.envId}`, { name: "after" });
    expect([renamed.status, renamed.body.error?.code, renamed.body.error?.retryable]).toEqual([409, "conflict", true]);
    deleting.release();
    expect((await deleted).status).toBe(200);
    // Deleted under the name it had; a rename now finds nothing to rename.
    expect((await t.broker.store.getEnv(env.envId))!.name).toBe("before");
    expect((await t.alice("PATCH", `/v1/environments/${env.envId}`, { name: "after" })).status).toBe(404);
  });

  it("never marks an environment deleted from a look that started before an archive deleted it on purpose (E1)", async () => {
    const t = await setup();
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle: { pause: [{ idle: "1h" }, { after: "1h", level: "archive" }] } } } } });
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    t.advance(2 * HOUR);
    // A GET reads the row (paused at stop) and asks the provider; its answer comes after the archive ran.
    const look = t.hold("status");
    const getting = t.alice<Environment>("GET", `/v1/environments/${env.envId}`);
    await look.arrived;
    await t.snapshot(env.envId);
    await t.broker.reap();
    await t.broker.reap();
    expect(t.calls("delete", env.envId)).toHaveLength(1);
    look.release();
    // Its status says not_found (the archive deleted it); that is the archive, not the environment going away.
    expect((await getting).status).toBe(200);
    const row = (await t.broker.store.getEnv(env.envId))!;
    expect([row.state, row.pause?.archived !== undefined]).toEqual(["paused", true]);
  });

  it("writes nothing a slow look saw once recovery has restarted the environment meanwhile", async () => {
    const t = await setup();
    const env = await t.crashed();
    const store = t.broker.store;
    // A GET reads the row and asks the provider, which says paused (it crashed); the answer comes back late.
    const look = t.hold("status", "after");
    const getting = t.alice<Environment>("GET", `/v1/environments/${env.envId}`);
    await look.arrived;
    // Meanwhile recovery restarts it.
    expect(await t.broker.recover()).toEqual([env.envId]);
    const restarted = (await store.getEnv(env.envId))!.state;
    expect(restarted).not.toBe("paused");
    look.release();
    await getting;
    // The GET's paused is from before the restart: it does not overwrite what recovery wrote.
    expect((await store.getEnv(env.envId))!.state).toBe(restarted);

    // Directly: a look from a state the row has left does not apply, nor one while someone else holds the lease.
    const at = new Date(t.now()).toISOString();
    const current = (await store.getEnv(env.envId))!;
    expect(await store.observeState(env.envId, { ...current, state: "failed" }, "paused", at, at)).toBe(false);
    await store.acquireLease(env.envId, "someone", LEASE_MS, at);
    expect(await store.observeState(env.envId, current, "paused", at, at)).toBe(false);
    expect((await store.getEnv(env.envId))!.state).toBe(restarted);
  });

  it("writes nothing a look saw before a pause and a resume brought the environment back to the same state (ABA)", async () => {
    const t = await setup();
    const env = await t.create();
    const store = t.broker.store;
    const before = (await store.getEnv(env.envId))!;
    // A pause and a resume happen while the look is out: the state is what the look read again, the generation is not.
    await store.setState(env.envId, "paused");
    await store.setState(env.envId, before.state);
    const after = (await store.getEnv(env.envId))!;
    expect([after.state, after.generation > before.generation]).toEqual([before.state, true]);
    const at = new Date(t.now()).toISOString();
    expect(await store.observeState(env.envId, before, "failed", at, at)).toBe(false);
    expect((await store.getEnv(env.envId))!.state).toBe(before.state);
    // The same look from the current generation applies.
    expect(await store.observeState(env.envId, after, "failed", at, at)).toBe(true);
  });

  it("stops a holder that lost its lease: its late writes do not apply, and it answers a retryable conflict (E2)", async () => {
    const t = await setup();
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    const store = t.broker.store;
    // The resume is held past its lease, and cannot renew it (as a broker cut off from the database).
    const renew = store.renewLease.bind(store);
    store.renewLease = async () => false;
    const slow = t.hold("resume");
    const resuming = t.alice<{ error?: { code: string; retryable: boolean } }>("POST", `/v1/environments/${env.envId}:resume`, {});
    await slow.arrived;
    t.advance(2 * LEASE_MS);
    // Another holder takes the expired lease over.
    expect(await store.acquireLease(env.envId, "next-holder", 60_000, new Date(t.now()).toISOString())).toBeDefined();
    slow.release();
    const answer = await resuming;
    expect([answer.status, answer.body.error?.code, answer.body.error?.retryable]).toEqual([409, "conflict", true]);
    // None of its writes applied: still paused, its pause record kept; the new holder still holds.
    const row = (await store.getEnv(env.envId))!;
    expect([row.desiredState, row.pause?.level]).toEqual(["paused", "stop"]);
    expect(await store.leaseHolder(env.envId)).toBe("next-holder");
    store.renewLease = renew;
  });
});

describe("assertLeaseHeld", () => {
  it("stops a call for the environment whose lease was lost, and only that one", async () => {
    const lease = { envId: "env-a", token: "t", lost: true };
    await holding(lease, async () => {
      expect(() => assertLeaseHeld("env-a")).toThrow(/lost its lease/);
      // Another environment's call, or one for no environment, is not this lease's to stop.
      expect(() => assertLeaseHeld("env-b")).not.toThrow();
      expect(() => assertLeaseHeld(undefined)).not.toThrow();
    });
    expect(() => assertLeaseHeld("env-a")).not.toThrow();
  });
});

