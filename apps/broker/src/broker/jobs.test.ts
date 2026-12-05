import { afterEach, describe, expect, it } from "bun:test";
import { silentLogger } from "@islet/telemetry";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { Jobs } from "./jobs.ts";

const CRON = "cron-secret-0123456789abcdef";
const open: RunningBroker[] = [];
afterEach(async () => {
  for (const broker of open.splice(0)) await broker.close().catch(() => undefined);
});

describe("background jobs", () => {
  it("runs a job once per interval however many brokers ask, and says why it did not", async () => {
    const db = testDb();
    let at = Date.parse("2026-12-01T00:00:00Z");
    const clock = () => new Date(at).toISOString();
    await (await import("./migrations.ts")).migrate(db);
    const first = new Jobs({ db, logger: silentLogger, batch: 10, at: clock });
    const second = new Jobs({ db, logger: silentLogger, batch: 10, at: clock });
    let runs = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const spec = { name: "reap", everyMs: 60_000, run: async () => (runs++, await held, { counts: { acted: 1 } }) };
    first.register(spec);
    second.register(spec);

    const running = first.tick("reap");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Another broker asks while the first runs it: busy.
    expect(await second.tick("reap")).toEqual({ job: "reap", ran: false, reason: "busy" });
    release();
    expect(await running).toMatchObject({ job: "reap", ran: true, counts: { acted: 1 } });
    // Right after: too soon, and when it may run again.
    at += 10_000;
    expect(await second.tick("reap")).toEqual({ job: "reap", ran: false, reason: "too-soon", nextInSeconds: 50 });
    at += 51_000;
    expect(await second.tick("reap")).toMatchObject({ ran: true });
    expect(runs).toBe(2);
    await expect(first.tick("nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps a long pass's claim alive past the claim's length, so no other broker runs it a second time (J1)", async () => {
    const db = testDb();
    let at = Date.parse("2026-12-01T00:00:00Z");
    const clock = () => new Date(at).toISOString();
    await (await import("./migrations.ts")).migrate(db);
    const first = new Jobs({ db, logger: silentLogger, batch: 10, at: clock, heartbeatMs: 20 });
    const second = new Jobs({ db, logger: silentLogger, batch: 10, at: clock, heartbeatMs: 20 });
    let runs = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Only the first pass waits: a second one (the bug) would finish at once.
    const spec = { name: "reap", everyMs: 60_000, run: async () => (++runs === 1 && (await held), { counts: { acted: 1 } }) };
    first.register(spec);
    second.register(spec);

    const running = first.tick("reap");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The pass takes longer than a claim lasts (10 minutes): its broker renews the claim while it runs.
    for (let minute = 0; minute < 25; minute++) {
      at += 60_000;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(await second.tick("reap")).toEqual({ job: "reap", ran: false, reason: "busy" });
    release();
    expect(await running).toMatchObject({ ran: true });
    expect(runs).toBe(1);
    // Once it is done, the claim is let go, and nothing renews it any more.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const row = (await db.query<{ holder: string | null }>("select holder from jobs where name = 'reap'")).rows[0];
    expect(row?.holder).toBeNull();
  });

  it("walks a long list in turns: each tick starts where the last one stopped", async () => {
    const db = testDb();
    await (await import("./migrations.ts")).migrate(db);
    let at = Date.parse("2026-12-01T00:00:00Z");
    const jobs = new Jobs({ db, logger: silentLogger, batch: 2, at: () => new Date(at).toISOString() });
    const items = ["a", "b", "c", "d", "e"];
    const seen: string[][] = [];
    jobs.register({
      name: "walk",
      everyMs: 1000,
      run: async (batch, after) => {
        const page = items.filter((item) => item > (after ?? "")).slice(0, batch);
        seen.push(page);
        return { next: page.length === batch ? page.at(-1) : undefined };
      },
    });
    for (let i = 0; i < 4; i++) {
      await jobs.tick("walk");
      at += 1000;
    }
    expect(seen).toEqual([["a", "b"], ["c", "d"], ["e"], ["a", "b"]]);
  });

  it("calls a job stale when it has not started for twice its interval and two minutes more, or never", async () => {
    const db = testDb();
    let at = Date.parse("2026-12-01T00:00:00Z");
    const jobs = new Jobs({ db, logger: silentLogger, batch: 10, at: () => new Date(at).toISOString() });
    jobs.register({ name: "reap", everyMs: 50_000, run: async () => ({ counts: {} }) });
    jobs.register({ name: "retention", everyMs: 590_000, run: async () => ({ counts: {} }) });
    expect(await jobs.stale()).toEqual(["reap", "retention"]);
    await jobs.tick("reap");
    await jobs.tick("retention");
    expect(await jobs.stale()).toEqual([]);
    at += 4 * 60_000;
    expect(await jobs.stale()).toEqual([]);
    at += 2 * 60_000;
    expect(await jobs.stale()).toEqual(["reap"]);
    at += 20 * 60_000;
    expect(await jobs.stale()).toEqual(["reap", "retention"]);
  });

  it("readiness reports the ticks: stale while the scheduler has not called them, ok once it has", async () => {
    const start = async () => {
      const running = await startBroker(testConfig(tempDir(), { background: { mode: "external" } }), { db: testDb(), policy: testPolicy(), templates: testTemplates(), providers: { local: inProcessClient(memoryProvider()) }, logger: silentLogger, env: { CRON_SECRET: CRON } });
      open.push(running);
      return running;
    };
    const ticks = async (b: RunningBroker) => ((await (await fetch(`${b.url}/readyz`)).json()) as { ticks: { state: string; stale?: string[] } }).ticks;
    const idle = await start();
    const missing = await ticks(idle);
    expect(missing.state).toBe("stale");
    expect(missing.stale).toEqual(idle.broker.jobs.names);
    const called = await start();
    for (const job of called.broker.jobs.names) expect((await fetch(`${called.url}/internal/tick/${job}`, { headers: { authorization: `Bearer ${CRON}` } })).status).toBe(200);
    expect(await ticks(called)).toEqual({ state: "ok" });
  });

  it("serves POST /internal/tick/<job> only with the cron secret, and GET for Vercel Cron", async () => {
    const without = await startBroker(testConfig(tempDir()), { db: testDb(), policy: testPolicy(), templates: testTemplates(), reaper: false, logger: silentLogger, env: {} });
    open.push(without);
    const none = await fetch(`${without.url}/internal/tick/reap`, { method: "POST", headers: { authorization: `Bearer ${CRON}` } });
    expect(none.status).toBe(404);

    const broker = await startBroker(testConfig(tempDir(), { background: { mode: "external" } }), {
      db: testDb(),
      policy: testPolicy(),
      templates: testTemplates(),
      providers: { local: inProcessClient(memoryProvider()) },
      logger: silentLogger,
      env: { CRON_SECRET: CRON },
    });
    open.push(broker);
    const tick = (job: string, token: string | undefined, method = "POST") => fetch(`${broker.url}/internal/tick/${job}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
    expect((await tick("reap", undefined)).status).toBe(401);
    expect((await tick("reap", "wrong-secret-0123456789abc")).status).toBe(401);
    // A user's token is not the cron secret.
    expect((await tick("reap", TOKENS.alice)).status).toBe(401);
    const ran = await tick("recover", CRON, "GET");
    expect([ran.status, await ran.json()]).toEqual([200, expect.objectContaining({ job: "recover", ran: true, counts: { restarted: 0 } })]);
    expect(await (await tick("recover", CRON)).json()).toMatchObject({ ran: false, reason: "too-soon" });
    const unknown = await tick("nope", CRON);
    expect([unknown.status, ((await unknown.json()) as { error: { message: string } }).error.message]).toEqual([404, expect.stringContaining("the jobs are reap, recover, forge-refresh")]);
    // Its route template, never the raw path, is what telemetry sees.
    expect((await api(broker.url, TOKENS.alice)("GET", "/v1/me")).status).toBe(200);
  });

  it("refuses external mode without a cron secret: nothing would ever run", async () => {
    await expect(startBroker(testConfig(tempDir(), { background: { mode: "external" } }), { db: testDb(), logger: silentLogger, env: {} })).rejects.toThrow(/CRON_SECRET is not set/);
  });
});
