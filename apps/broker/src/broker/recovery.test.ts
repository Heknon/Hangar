import { afterEach, describe, expect, it } from "bun:test";
import type { Environment, ProblemCode } from "@hangar/protocol";
import { HangarError } from "@hangar/protocol";
import { inProcessClient, problem, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { principal, readAudit, tempDir, testConfig, testDb, testPolicy, testTemplates } from "../testkit.ts";
import { silentLogger } from "@hangar/telemetry";

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

const alice = principal("alice");
const MIN = 60_000;

async function setup() {
  const clock = { now: Date.parse("2026-05-01T09:00:00Z") };
  const memory = memoryProvider({ readyAfterMs: 0, now: () => clock.now });
  const backend = { down: false };
  const inner = inProcessClient(memory);
  const client: ProviderClient = {
    description: inner.description,
    call: (verb, request) => (backend.down ? Promise.reject(new HangarError("backend_unavailable", "kubernetes API unreachable")) : inner.call(verb, request)),
  };
  const dataDir = tempDir();
  const running_ = await startBroker(testConfig(dataDir), {
    db: testDb(),
    providers: { local: client },
    policy: testPolicy({ running: 5, total: 5 }),
    templates: testTemplates(),
    reaper: false,
    now: () => clock.now,
    logger: silentLogger,
  });
  running.push(running_);
  const broker = running_.broker;
  const create = async (spec?: object) => (await broker.create(alice, spec ? { spec } : {})).envId;
  const crash = (envId: string, code: ProblemCode, options: { state?: "failed" | "paused"; degraded?: boolean } = {}) =>
    memory.crash(envId, problem(code, `went down: ${code}`, { since: new Date(clock.now).toISOString() }), options);
  const get = (envId: string): Promise<Environment> => broker.get(alice, envId);
  const advance = (ms: number) => (clock.now += ms);
  return { broker, memory, clock, create, crash, get, advance, dataDir, backend };
}

describe("recovery", () => {
  it("restarts an evicted environment, shows the recovery while it comes back, then clears it", async () => {
    const t = await setup();
    const envId = await t.create();
    t.crash(envId, "evicted");
    expect(await t.get(envId)).toMatchObject({ state: "failed", problem: { code: "evicted" } });
    expect(await t.broker.recover()).toEqual([envId]);

    const back = await t.get(envId);
    expect(back.state).toBe("ready");
    expect(back.recovery).toMatchObject({ attempt: 1, maxAttempts: 4, lastProblem: { code: "evicted" } });
    expect(back.problem).toMatchObject({ code: "evicted" });
    expect(readAudit(t.dataDir).at(-1)).toMatchObject({ user: "system", action: "recover", envId, result: "ok", problem: "evicted" });

    t.advance(MIN);
    expect(await t.broker.recover()).toEqual([]);
    const healthy = await t.get(envId);
    expect(healthy.recovery).toBeUndefined();
    expect(healthy.problem).toBeUndefined();
  });

  it("never restarts deterministic failures, or environments the user stopped", async () => {
    const t = await setup();
    const broken = await t.create();
    t.crash(broken, "bootstrap_failed");
    const stopped = await t.create();
    await t.broker.pause(alice, stopped);
    expect(await t.broker.recover()).toEqual([]);
    expect(await t.get(broken)).toMatchObject({ state: "failed", problem: { code: "bootstrap_failed", retryable: false } });
    expect((await t.get(broken)).recovery).toBeUndefined();
    expect((await t.get(stopped)).state).toBe("paused");
  });

  it("backs off 0 s, 30 s, 2 min, 10 min, then gives up", async () => {
    const t = await setup();
    const envId = await t.create();
    const attempts: number[] = [];
    const start = t.clock.now;
    for (const at of [0, 10_000, 31_000, 60_000, 2 * MIN + 1000, 9 * MIN, 10 * MIN + 1000, 11 * MIN]) {
      t.clock.now = start + at;
      t.crash(envId, "node_lost");
      if ((await t.broker.recover()).length) attempts.push(at);
    }
    expect(attempts).toEqual([0, 31_000, 2 * MIN + 1000, 10 * MIN + 1000]);
    const gaveUp = await t.get(envId);
    expect(gaveUp).toMatchObject({ state: "failed", recovery: { attempt: 4, maxAttempts: 4, gaveUp: true }, problem: { code: "node_lost", message: "went down: node_lost. Gave up after 4 attempts" } });
    t.advance(60 * MIN);
    expect(await t.broker.recover()).toEqual([]);

    await t.broker.resume(alice, envId, {});
    expect((await t.get(envId)).recovery).toBeUndefined();
  });

  it("tries out_of_memory once, and resets after the environment stays ready for 15 minutes", async () => {
    const t = await setup();
    const envId = await t.create();
    t.crash(envId, "out_of_memory");
    expect(await t.broker.recover()).toEqual([envId]);
    t.advance(MIN);
    t.crash(envId, "out_of_memory");
    expect(await t.broker.recover()).toEqual([]);
    expect(await t.get(envId)).toMatchObject({ state: "failed", recovery: { attempt: 1, maxAttempts: 1, gaveUp: true } });

    const other = await t.create();
    t.crash(other, "evicted");
    await t.broker.recover();
    await t.broker.recover();
    t.advance(16 * MIN);
    await t.broker.recover();
    t.crash(other, "evicted");
    expect(await t.broker.recover()).toEqual([other]);
    expect((await t.get(other)).recovery).toMatchObject({ attempt: 1 });
  });

  it("restarts a runtime that stays degraded for 90 s, and only then", async () => {
    const t = await setup();
    const envId = await t.create();
    t.crash(envId, "runtime_crashed", { degraded: true });
    expect(await t.broker.recover()).toEqual([]);
    t.advance(60_000);
    expect(await t.broker.recover()).toEqual([]);
    t.advance(31_000);
    expect(await t.broker.recover()).toEqual([envId]);
  });

  it("the reaper never stops an environment mid-recovery, and a restart is not activity", async () => {
    const t = await setup();
    const envId = await t.create({ customizations: { hangar: { lifecycle: { idleTimeout: "1h" } } } });
    t.advance(2 * 60 * MIN);
    t.crash(envId, "evicted");
    expect(await t.broker.recover()).toEqual([envId]);
    expect(await t.broker.reap()).toEqual([]);
    t.advance(MIN);
    await t.broker.recover();
    expect(await t.broker.reap()).toEqual([envId]);
  });

  it("shows an unreachable backend as a problem, and neither recovers nor reaps on it", async () => {
    const t = await setup();
    const envId = await t.create({ customizations: { hangar: { lifecycle: { idleTimeout: "1h" } } } });
    expect((await t.get(envId)).state).toBe("ready");
    t.advance(2 * 60 * MIN);
    t.backend.down = true;
    expect(await t.get(envId)).toMatchObject({ state: "ready", problem: { code: "backend_unavailable", retryable: true } });
    expect(await t.broker.recover()).toEqual([]);
    expect(await t.broker.reap()).toEqual([]);
  });
});
