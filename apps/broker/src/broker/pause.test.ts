import { afterEach, describe, expect, it } from "bun:test";
import { HangarError, Policy, type Environment, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { capturingLogger } from "@hangar/telemetry/testing";
import { api, readAudit, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(options: { snapshots?: boolean; lifecycle?: Record<string, unknown>; readyAfterMs?: number; fail?: { verb: string; times: number; code?: "backend_unavailable"; before?: boolean }; logger?: ReturnType<typeof capturingLogger> } = {}) {
  const dataDir = tempDir();
  let now = Date.parse("2026-11-01T10:00:00Z");
  const memory = memoryProvider({ readyAfterMs: options.readyAfterMs ?? 0, now: () => now });
  const inner = inProcessClient(memory);
  let failures = options.fail?.times ?? 0;
  // A provider whose answer to one verb is lost a few times, as a timeout would lose it.
  const flaky: typeof inner = {
    description: inner.description,
    call: async (verb, request) => {
      // `before`: the provider refuses without acting; otherwise it acts and the answer is lost.
      if (options.fail?.before && options.fail.verb === verb && failures > 0) {
        failures--;
        throw new HangarError("backend_unavailable", `${verb} failed`);
      }
      const out = await inner.call(verb, request);
      if (options.fail?.verb === verb && failures > 0) {
        failures--;
        throw new HangarError("backend_unavailable", `${verb} timed out`);
      }
      return out;
    },
  };
  const provider = spyClient(flaky);
  const policy = Policy.parse({
    ...testPolicy({ running: 5, total: 20 }),
    snapshots: { enabled: options.snapshots ?? true, retention: "7d", keep: 3, maxSize: "1mb" },
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
  });
  const broker = await startBroker(testConfig(dataDir), { db: testDb(), providers: { local: provider }, policy, templates: testTemplates(), eventPollMs: 20, reaper: false, now: () => now, ...(options.logger ? { logger: options.logger } : {}) });
  running.push(broker);
  const alice = api(broker.url, TOKENS.alice);
  /** What the bundle does as the environment pauses: upload a snapshot with its own credential. */
  const snapshot = async (envId: string, body = "workspace") => {
    const token = [...provider.calls].reverse().find((c) => (c.verb === "create" || c.verb === "resume") && (c.request as VerbRequest<"create">).hangar && ((c.request as { envId?: string }).envId === envId || c.verb === "create"))!;
    const response = await fetch(`${broker.url}/v1/environment/snapshot?reason=pause`, {
      method: "PUT",
      headers: { authorization: `Bearer ${(token.request as VerbRequest<"create">).hangar!.token}`, "content-type": "application/gzip" },
      body: new Uint8Array(Buffer.from(body)),
    });
    expect(response.status).toBe(201);
  };
  const create = async (body: Record<string, unknown> = {}) => (await alice<Environment>("POST", "/v1/environments", { template: "default", ...body })).body;
  return { ...broker, dataDir, provider, memory, alice, snapshot, create, advance: (ms: number) => (now += ms), calls: (verb: string) => provider.calls.filter((c) => c.verb === verb) };
}

describe("pause levels", () => {
  it("are the provider's, plus archive when snapshots are on, and a pause records the level it went to", async () => {
    const t = await setup();
    const env = await t.create();
    expect(env.pauseLevels.map((l) => [l.level, l.label, l.billing, l.survives])).toEqual([
      ["stop", "Stop", "none", "disk"],
      ["archive", "Archive", "storage", "snapshot"],
    ]);

    const paused = await t.alice<Environment>("POST", `/v1/environments/${env.envId}:pause`, {});
    expect(paused.status).toBe(202);
    expect(t.calls("pause").at(-1)!.request).toMatchObject({ envId: env.envId, level: "stop" });
    const got = (await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(got).toMatchObject({ state: "paused", pause: { level: "stop", label: "Stop", billing: "none", survives: "disk", since: "2026-11-01T10:00:00.000Z", resumeSeconds: { typical: 1 }, notes: [] } });
    expect(got.pause).not.toHaveProperty("default");

    const resumed = (await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {})).body;
    expect(resumed.pause).toBeUndefined();
    expect(readAudit(t.dataDir).map((e) => `${e.action}:${e.result}`).slice(-2)).toEqual(["pause:ok", "resume:ok"]);
  });

  it("refuses a level the environment does not have, and archive without snapshots", async () => {
    const t = await setup({ snapshots: false });
    const env = await t.create();
    expect(env.pauseLevels.map((l) => l.level)).toEqual(["stop"]);
    for (const level of ["suspend", "archive"]) {
      const refused = await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level });
      expect([refused.status, refused.body.error?.code, refused.body.error?.path]).toEqual([400, "unsupported_field", undefined]);
    }
    expect((await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "deep" })).body.error?.code).toBe("invalid_spec");
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.state).toBe("ready");
    expect(t.calls("pause")).toEqual([]);
  });

  it("warns on every level that keeps a disk when the spec wipes it", async () => {
    const t = await setup();
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle: { persistent: false } } } } });
    expect(env.pauseLevels.find((l) => l.level === "stop")!.notes).toContainEqual({ severity: "warning", text: expect.stringContaining("wiped when it pauses") });
    expect(env.pauseLevels.find((l) => l.level === "archive")!.notes.every((n) => n.severity === "info")).toBe(true);
  });

  it("archives: pause, wait for the snapshot, then delete compute and disk; resume brings the same envId back on a fresh disk", async () => {
    const t = await setup();
    const env = await t.create();
    const paused = (await t.alice<Environment>("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" })).body;
    // The provider paused it; the snapshot it takes as it pauses has not arrived yet.
    expect(paused).toMatchObject({ state: "pausing", phase: "archiving", pause: { level: "archive", survives: "snapshot" } });
    expect(t.calls("delete")).toEqual([]);

    t.advance(10_000);
    await t.snapshot(env.envId, "the work");
    await t.broker.reap();
    expect(t.calls("delete").map((c) => c.request)).toEqual([expect.objectContaining({ envId: env.envId })]);
    const archived = (await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(archived).toMatchObject({ state: "paused", pause: { level: "archive", label: "Archive" } });
    expect(archived.phase).toBeUndefined();
    expect((await t.alice<{ items: Environment[] }>("GET", "/v1/environments")).body.items.map((e) => [e.envId, e.state])).toEqual([[env.envId, "paused"]]);
    const connect = await t.alice("POST", `/v1/environments/${env.envId}:connect`);
    expect([connect.status, connect.body.error?.code]).toEqual([409, "conflict"]);
    // Nothing on the provider to look at, and nothing to recover.
    const statusCalls = t.calls("status").length;
    await t.broker.recover();
    await t.alice("GET", `/v1/environments/${env.envId}`);
    expect(t.calls("status").length).toBe(statusCalls);
    expect(readAudit(t.dataDir).find((e) => e.action === "archive")).toMatchObject({ envId: env.envId, result: "ok" });

    const resumed = (await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {})).body;
    expect(resumed).toMatchObject({ envId: env.envId });
    expect(resumed.pause).toBeUndefined();
    const recreated = t.calls("create").at(-1)!.request as VerbRequest<"create">;
    expect(recreated).toMatchObject({ envId: env.envId, owner: "alice" });
    const restore = await fetch(`${t.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${recreated.hangar!.token}` } });
    expect([restore.status, await restore.text()]).toEqual([200, "the work"]);
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.state).toBe("ready");
  });

  it("brings an archived environment from before control was stored back with what it ran", async () => {
    const t = await setup();
    const env = await t.create();
    // As an older broker stored a create that named no runtime: [], which ran control alone.
    await t.broker.store.db.query("update environments set runtimes = $1::jsonb where env_id = $2", [JSON.stringify([]), env.envId]);
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    t.advance(10_000);
    await t.snapshot(env.envId, "the work");
    await t.broker.reap();
    expect((await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {})).body).toMatchObject({ envId: env.envId });
    expect((t.calls("create").at(-1)!.request as VerbRequest<"create">).runtimes).toEqual([{ name: "control" }]);
  });

  it("keeps the disk when no snapshot arrives, and says so", async () => {
    const t = await setup();
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    t.advance(4 * 60_000);
    await t.broker.reap();
    expect(t.calls("delete")).toEqual([]);
    const kept = (await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(kept).toMatchObject({ state: "paused", pause: { level: "stop" } });
    expect(kept.pause!.notes).toContainEqual({ severity: "warning", text: expect.stringContaining("no snapshot arrived") });
    expect(readAudit(t.dataDir).find((e) => e.action === "archive")).toMatchObject({ result: "no_snapshot" });
  });

  it("goes to policy's default level when the request names none", async () => {
    const t = await setup({ lifecycle: { defaultPauseLevel: "archive" } });
    const env = await t.create();
    expect((await t.alice<Environment>("POST", `/v1/environments/${env.envId}:pause`, {})).body.pause).toMatchObject({ level: "archive" });
  });

  it("escalates with lifecycle.pause: pause when idle, archive later, and ttl still deletes", async () => {
    const t = await setup();
    const lifecycle = { pause: [{ idle: "2h" }, { after: "3d", level: "archive" }], ttl: "30d" };
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle } } } });
    const spec = (await t.alice<{ spec: { customizations: { hangar: { lifecycle: unknown } } } }>("GET", `/v1/environments/${env.envId}`)).body.spec;
    // idleTimeout is the first step's shorthand, so the template's 1h gave way to the spec's steps.
    expect(spec.customizations.hangar.lifecycle).toEqual({ ...lifecycle, idleTimeout: "2h" });

    t.advance(2 * HOUR + 60_000);
    expect(await t.broker.reap()).toEqual([env.envId]);
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.pause).toMatchObject({ level: "stop" });
    await t.snapshot(env.envId);

    t.advance(2 * DAY);
    expect(await t.broker.reap()).toEqual([]);
    t.advance(DAY + 60_000);
    expect(await t.broker.reap()).toEqual([env.envId]);
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body).toMatchObject({ state: "paused", pause: { level: "archive" } });
    expect(t.calls("delete").length).toBe(1);

    t.advance(30 * DAY);
    const statusCalls = t.calls("status").length;
    expect(await t.broker.reap()).toEqual([env.envId]);
    expect(t.calls("status").length).toBe(statusCalls);
    expect((await t.alice<{ items: Environment[] }>("GET", "/v1/environments?deleted=1")).body.items.map((e) => [e.envId, e.deletedReason])).toEqual([[env.envId, "ttl"]]);
  });

  it("escalates from pausing too: a due step waits for the provider, and the pause keeps its own since", async () => {
    // The memory provider reports pausing for a third of readyAfterMs, as a pod shutting down does.
    const t = await setup({ readyAfterMs: 60_000 });
    t.advance(60_000);
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle: { pause: [{ idle: "1h" }, { after: "5s", level: "archive" }] } } } } });
    t.advance(60_000);
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    const since = (await t.broker.store.getEnv(env.envId))!.pause!.since;
    t.advance(6_000);
    await t.broker.reap();
    const waiting = (await t.broker.store.getEnv(env.envId))!;
    expect(waiting.pause).toMatchObject({ level: "stop", since });
    expect(t.calls("delete")).toEqual([]);

    t.advance(60_000);
    await t.snapshot(env.envId);
    await t.broker.reap();
    await t.broker.reap();
    expect((await t.broker.store.getEnv(env.envId))!.pause).toMatchObject({ level: "archive", since, archived: { snapshot: expect.stringMatching(/^snap-/) } });
  });

  it("asking to archive again while it waits changes nothing, its deadline included", async () => {
    const t = await setup();
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    const first = (await t.broker.store.getEnv(env.envId))!.pause!;
    t.advance(60_000);
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    expect((await t.broker.store.getEnv(env.envId))!.pause).toEqual(first);
    expect(t.calls("pause")).toHaveLength(1);
  });

  it("finishes an archive whose delete answer was lost, and counts a provider that no longer has it as done", async () => {
    const t = await setup({ fail: { verb: "delete", times: 1 } });
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    await t.snapshot(env.envId);
    await t.broker.reap();
    // The delete happened, but its answer was lost: the snapshot is recorded, the archive not finished.
    expect((await t.broker.store.getEnv(env.envId))!.pause!.archive).toMatchObject({ snapshot: expect.stringMatching(/^snap-/) });
    // Looking at it meanwhile (a GET, the list, with the row stored as paused or as pausing) is not its deletion.
    for (const stored of ["paused", "pausing"] as const) {
      await t.broker.store.setState(env.envId, stored);
      const got = await t.alice<Environment>("GET", `/v1/environments/${env.envId}`);
      expect([got.status, got.body.state, got.body.phase]).toEqual([200, "pausing", "archiving"]);
      const listed = (await t.alice<{ items: Environment[] }>("GET", "/v1/environments")).body.items.find((e) => e.envId === env.envId);
      expect(listed).toMatchObject({ state: "pausing", phase: "archiving" });
      expect((await t.broker.store.getEnv(env.envId))!.state).not.toBe("deleted");
    }
    await t.broker.reap();
    expect((await t.broker.store.getEnv(env.envId))!.pause).toMatchObject({ level: "archive", archived: {} });
  });

  it("keeps the level that ran when no snapshot comes, and leaves an environment resumed meanwhile alone", async () => {
    const t = await setup();
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    expect(t.calls("pause").at(-1)!.request).toMatchObject({ level: "stop" });
    t.advance(4 * 60_000);
    await t.broker.reap();
    expect((await t.broker.store.getEnv(env.envId))!.pause).toMatchObject({ level: "stop", label: "Stop", billing: "none", survives: "disk" });

    const other = await t.create();
    await t.alice("POST", `/v1/environments/${other.envId}:pause`, { level: "archive" });
    await t.alice("POST", `/v1/environments/${other.envId}:resume`, {});
    t.advance(4 * 60_000);
    await t.broker.reap();
    const resumed = (await t.broker.store.getEnv(other.envId))!;
    expect([resumed.desiredState, resumed.pause]).toEqual(["running", undefined]);
  });

  it("lists each environment with its own pause levels", async () => {
    const t = await setup();
    await t.create();
    await t.create({ spec: { customizations: { hangar: { lifecycle: { persistent: false } } } } });
    const items = (await t.alice<{ items: Environment[] }>("GET", "/v1/environments")).body.items;
    const warned = items.map((e) => e.pauseLevels.find((l) => l.level === "stop")!.notes.some((n) => n.severity === "warning"));
    expect(warned.sort()).toEqual([false, true]);
  });

  it("drops a pause step for an environment that failed instead of re-arming it, and says so", async () => {
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ logger });
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle: { pause: [{ idle: "1h" }, { after: "1h", level: "archive" }] } } } } });
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    await t.broker.store.setState(env.envId, "failed");
    t.advance(2 * HOUR);
    await t.broker.reap();
    expect((await t.broker.store.escalationCandidates("2100-01-01T00:00:00Z")).map((row) => row.envId)).not.toContain(env.envId);
    expect(logger.text()).toContain("its next pause step is dropped");
    expect(t.calls("delete")).toEqual([]);
  });

  it("a resume that fails half way leaves the archive as it was: the reaper, recovery and a new archive all work", async () => {
    const t = await setup();
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    // The provider lookup fails once, after the resume has taken the environment.
    const providers = t.broker.providers;
    const forEnv = providers.forEnv.bind(providers);
    const store = t.broker.store;
    const acquire = store.acquireLease.bind(store);
    let armed = false;
    let failOnce = true;
    store.acquireLease = async (...args) => {
      const held = await acquire(...args);
      armed = !!held;
      return held;
    };
    providers.forEnv = async (row) => {
      if (armed && failOnce) {
        failOnce = false;
        throw new HangarError("backend_unavailable", "provider lookup failed");
      }
      return forEnv(row);
    };
    expect((await t.alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(503);
    expect(failOnce).toBe(false);
    const after = (await t.broker.store.getEnv(env.envId))!;
    expect([after.desiredState, after.pause?.archive !== undefined]).toEqual(["paused", true]);
    // Recovery leaves it alone, and the archive finishes once its snapshot is in.
    expect(await t.broker.recover()).toEqual([]);
    await t.snapshot(env.envId);
    await t.broker.reap();
    expect((await t.broker.store.getEnv(env.envId))!.pause).toMatchObject({ level: "archive", archived: {} });
  });

  it("archives anew an environment whose old archive record outlived a resume", async () => {
    const t = await setup();
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    // As a resume that failed half way before this fix left it: wanted running, the archive record still there.
    await t.broker.store.setDesired(env.envId, "running");
    await t.broker.recover();
    expect((await t.broker.store.getEnv(env.envId))!.pause).toBeUndefined();
    await t.broker.store.setPause(env.envId, { ...(await t.broker.store.getEnv(env.envId))!.pause, level: "archive", label: "Archive", billing: "storage", survives: "snapshot", resumeSeconds: { typical: 120 }, notes: [], since: "2026-11-01T09:00:00.000Z", archive: { until: "2026-11-01T09:03:00.000Z", under: { level: "stop", label: "Stop", billing: "none", survives: "disk", resumeSeconds: { typical: 1 }, notes: [], since: "2026-11-01T09:00:00.000Z" } } } as never, undefined);
    const pauses = t.calls("pause").length;
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    expect(t.calls("pause").length).toBe(pauses + 1);
    expect((await t.broker.store.getEnv(env.envId))!.pause?.archive?.until).not.toBe("2026-11-01T09:03:00.000Z");
  });

  it("never starts an environment twice: recovery leaves a user's resume to finish, and a resume waits for recovery's", async () => {
    const t = await setup();
    // An environment that stopped on its own (wanted running): recovery restarts it.
    const env = await t.create();
    await t.memory.pause({ envId: env.envId } as never);
    const call = t.provider.call;
    let recovered: string[] | undefined;
    t.provider.call = async (verb, request) => {
      if (verb === "resume" && recovered === undefined) recovered = await t.broker.recover();
      return call(verb, request);
    };
    expect((await t.alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(202);
    expect(recovered).toEqual([]);
    expect(t.calls("resume")).toHaveLength(1);

    // The other way round: recovery's restart is running when the user asks.
    const other = await t.create();
    await t.memory.pause({ envId: other.envId } as never);
    let asked: { status: number; body: { error?: { code: string; retryable: boolean } } } | undefined;
    t.provider.call = async (verb, request) => {
      if (verb === "resume" && !asked) asked = await t.alice("POST", `/v1/environments/${other.envId}:resume`, {});
      return call(verb, request);
    };
    expect(await t.broker.recover()).toEqual([other.envId]);
    expect([asked?.status, asked?.body.error?.code, asked?.body.error?.retryable]).toEqual([409, "conflict", true]);
    expect(t.calls("resume").filter((c) => (c.request as { envId: string }).envId === other.envId)).toHaveLength(1);
  });

  it("keeps the disk when the provider keeps failing the archive's delete, and lets a resume through", async () => {
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ fail: { verb: "delete", times: 1000, before: true }, logger });
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    await t.snapshot(env.envId);
    await t.broker.reap();
    expect((await t.broker.store.getEnv(env.envId))!.pause!.archive).toMatchObject({ deleting: true });
    expect((await t.alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(409);
    t.advance(16 * 60_000);
    await t.broker.reap();
    const kept = (await t.broker.store.getEnv(env.envId))!.pause!;
    expect(kept).toMatchObject({ level: "stop", notes: [{ severity: "warning", text: expect.stringContaining("kept failing to delete") }] });
    expect(kept.archive).toBeUndefined();
    // The snapshot stays named, for a disk that turns out gone after all.
    expect(kept.snapshot).toMatch(/^snap-/);
    expect(logger.text()).toContain("Archiving gave up deleting");
    expect((await t.alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(202);
  });

  it("restores the snapshot of an archive that kept the disk, when the disk is gone after all, and steps on from where it was", async () => {
    const t = await setup({ fail: { verb: "delete", times: 1000, before: true } });
    const env = await t.create({ spec: { customizations: { hangar: { lifecycle: { pause: [{ idle: "1h" }, { after: "1h", level: "archive" }, { after: "2d" }] } } } } });
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    await t.snapshot(env.envId);
    await t.broker.reap();
    t.advance(16 * 60_000);
    await t.broker.reap();
    const kept = (await t.broker.store.getEnv(env.envId))!;
    expect(kept.pause).toMatchObject({ level: "stop", snapshot: expect.stringMatching(/^snap-/) });
    // Its later lifecycle steps still come: the next one is scheduled again.
    expect((await t.broker.store.escalationCandidates("2100-01-01T00:00:00Z")).map((row) => row.envId)).toContain(env.envId);
    // Its disk is gone on the provider after all (the delete went through, late).
    await t.memory.delete({ envId: env.envId } as never);
    const creates = t.calls("create").length;
    expect((await t.alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(202);
    expect(t.calls("create")).toHaveLength(creates + 1);
    expect(t.calls("create").at(-1)!.request).toMatchObject({ envId: env.envId });
  });

  it("audits and counts only what the reaper did: an environment another change holds, or used since, is neither", async () => {
    const t = await setup();
    const idle = await t.create({ spec: { customizations: { hangar: { lifecycle: { idleTimeout: "1h", ttl: "2h" } } } } });
    const expired = await t.create({ spec: { customizations: { hangar: { lifecycle: { ttl: "2h" } } } } });
    t.advance(90 * 60_000);
    // The expired one was used since the reaper listed it: past its ttl no more.
    const store = t.broker.store;
    const candidates = store.reapCandidates.bind(store);
    store.reapCandidates = async (...args) => {
      const rows = await candidates(...args);
      await store.touch([expired.envId], "2026-11-01T11:29:00.000Z");
      return rows;
    };
    t.advance(31 * 60_000);
    // Someone else holds the idle one (a resume, say): the reaper leaves it for its next pass.
    await t.broker.store.acquireLease(idle.envId, "someone", 60_000, "2026-11-01T12:01:00.000Z");
    const before = readAudit(t.dataDir).length;
    expect(await t.broker.reap()).toEqual([]);
    expect(readAudit(t.dataDir).slice(before).filter((e) => e.action === "pause" || e.action === "reap.ttl")).toEqual([]);
    expect([t.calls("pause").length, t.calls("delete").length]).toEqual([0, 0]);
  });

  it("carries the snapshot of an archive that kept the disk through later pauses", async () => {
    const t = await setup({ fail: { verb: "delete", times: 1000, before: true } });
    const env = await t.create();
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "archive" });
    await t.snapshot(env.envId);
    await t.broker.reap();
    t.advance(16 * 60_000);
    await t.broker.reap();
    const snapshot = (await t.broker.store.getEnv(env.envId))!.pause!.snapshot;
    expect(snapshot).toMatch(/^snap-/);
    // Paused again, at another step or by hand: the record it writes still names the snapshot.
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, { level: "stop" });
    expect((await t.broker.store.getEnv(env.envId))!.pause).toMatchObject({ level: "stop", snapshot });
  });
});

