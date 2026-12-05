import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { silentLogger } from "@islet/telemetry";
import { testDb, testTemplates } from "../testkit.ts";
import { createBroker } from "../broker/broker.ts";
import type { Db, Row } from "../broker/db.ts";
import { backOffStuck, IdleGate, nextDue, parseMarker, s3MarkerStore, type IdleMarker, type MarkerRead, type MarkerStore } from "./idle.ts";
import { hostedPolicy, hostedProfile, type Env } from "./profile.ts";
import { createHostedHandler, type HostedHandler } from "./vercel.ts";

const ENV: Env = {
  APP_ENV: "production",
  APP_URL: "http://localhost:3000",
  CRON_SECRET: "cron-secret-0123456789abcdef",
  DATABASE_URL: "postgres://app:pw@db.example.test/islet",
  S3_BUCKET: "islet-example-bucket",
  S3_REGION: "eu-central-1",
  S3_PREFIX: "",
  S3_ROLE_ARN: "arn:aws:iam::123456789012:role/islet-example",
  AUTH_SECRET: "auth-secret-0123456789abcdef0123",
  AUTH_GOOGLE_ID: "client-id.example.test",
  AUTH_GOOGLE_SECRET: "google-secret-0123456789",
  ISLET_ENCRYPTION_SECRET: "e".repeat(48),
  ISLET_GATEWAY_SECRET: "g".repeat(48),
};
const JOBS = ["reap", "recover", "agent-calls", "webhooks", "offboarding", "forge-refresh", "budgets", "retention", "cost-refresh"];
const MINUTE = 60_000;

/** The marker object as S3 keeps it: a body and a version that changes on every write. */
class MemoryMarker implements MarkerStore {
  body: string | undefined;
  version = 0;
  reads = 0;
  writes = 0;
  /** Every write fails, as S3 does when it answers 503. */
  failWrites = false;
  /** Runs inside a write, after its condition is checked and before it lands (a race test's hook). */
  beforeWrite: (() => Promise<void>) | undefined;

  async read(): Promise<MarkerRead> {
    this.reads++;
    if (this.body === undefined) return {};
    const marker = parseMarker(this.body);
    return { etag: `"v${this.version}"`, ...(marker ? { marker } : {}) };
  }

  async write(marker: IdleMarker, etag: string | undefined): Promise<boolean> {
    if (this.failWrites) throw new Error("503 from S3");
    const current = this.body === undefined ? undefined : `"v${this.version}"`;
    if (etag !== current) return false;
    const hook = this.beforeWrite;
    this.beforeWrite = undefined;
    await hook?.();
    // S3 checks the condition when the write lands: a write in between wins, this one is refused.
    if (etag !== (this.body === undefined ? undefined : `"v${this.version}"`)) return false;
    this.writes++;
    this.body = JSON.stringify(marker);
    this.version++;
    return true;
  }

  get marker(): IdleMarker | undefined {
    return this.body === undefined ? undefined : parseMarker(this.body);
  }
}

/** A database whose queries are counted: what "no Postgres" means here. */
function countingDb(): Db & { count: number; after?: (text: string) => Promise<void> } {
  const db = testDb();
  const counted: Db & { count: number; after?: (text: string) => Promise<void> } = {
    count: 0,
    query: async <R extends Row = Row>(text: string, params?: unknown[]) => {
      counted.count++;
      const result = await db.query<R>(text, params);
      await counted.after?.(text);
      return result;
    },
    transaction: async (fn) => {
      counted.count++;
      return db.transaction(fn);
    },
    close: () => db.close(),
  };
  return counted;
}

let clock = Date.parse("2026-12-05T12:00:00.000Z");
const now = () => clock;

function setup(options: { marker?: MemoryMarker; db?: ReturnType<typeof countingDb> } = {}) {
  const marker = options.marker ?? new MemoryMarker();
  const db = options.db ?? countingDb();
  const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
  let built = 0;
  const handler = createHostedHandler(ENV, {
    logger: silentLogger,
    idleGate: gate,
    broker: async (env) => {
      built++;
      const { config } = hostedProfile(env);
      return createBroker({ config: { ...config, dataDir: mkdtempSync(join(tmpdir(), "islet-idle-")) }, db, policy: hostedPolicy(env), templates: testTemplates(), env: env as NodeJS.ProcessEnv, logger: silentLogger, ticksIdle: async () => (await gate.decide()).skip });
    },
  });
  handlers.push(handler);
  const tick = async (job: string) => {
    const response = await handler.fetch(new Request(`http://localhost:3000/internal/tick/${job}`, { headers: { authorization: `Bearer ${ENV.CRON_SECRET}` } }));
    expect(response.status).toBe(200);
    return (await response.json()) as { ran: boolean; reason?: string };
  };
  return { marker, db, gate, handler, tick, built: () => built };
}

const handlers: HostedHandler[] = [];
afterEach(async () => {
  await Promise.all(handlers.splice(0).map((h) => h.close()));
});

const idleMarker = (extra: Partial<IdleMarker> = {}): string =>
  JSON.stringify({ v: 1, dueAt: new Date(clock + 3600_000).toISOString(), computedAt: new Date(clock - MINUTE).toISOString(), ...extra });

describe("ticks while nothing needs the database", () => {
  it("skip Postgres entirely: a cold instance does not even build the broker", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker();
    const { db, tick, built } = setup({ marker });
    for (const job of JOBS) expect(await tick(job)).toMatchObject({ ran: false, reason: "idle" });
    expect(db.count).toBe(0);
    expect(built()).toBe(0);
    expect(marker.writes).toBe(0);
  });

  it("run, compute the next due time once no agent is online, and then skip with zero queries", async () => {
    const { marker, db, tick } = setup();
    // No marker yet: the first tick runs and writes one, due at the cap (nothing scheduled): an hour.
    expect((await tick("reap")).ran).toBe(true);
    expect(marker.marker?.dueAt).toBe(new Date(clock + 3600_000).toISOString());
    expect(marker.marker?.computedAt).toBe(new Date(clock).toISOString());
    clock += 1000;
    const before = db.count;
    for (const job of JOBS) expect((await tick(job)).reason).toBe("idle");
    expect(db.count).toBe(before);
    // Readiness reports the jobs that have not run as idle, not stale (readiness itself uses Postgres).
    clock += 10 * MINUTE;
    marker.body = idleMarker({ computedAt: new Date(clock - MINUTE).toISOString() });
    const ready = (await (await setup({ marker }).handler.fetch(new Request("http://localhost:3000/readyz"))).json()) as { ticks: { state: string } };
    expect(ready.ticks.state).toBe("idle");
  });
});

describe("what makes the next tick use the database", () => {
  it("a request that may have made work, and its tick computes again", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker();
    const { handler, db, tick } = setup({ marker });
    expect((await tick("reap")).reason).toBe("idle");
    // Any API request (here one refused for want of a token) may have committed work: the marker is due now.
    expect((await handler.fetch(new Request("http://localhost:3000/v1/environments"))).status).toBe(401);
    expect(Date.parse(marker.marker!.dueAt!)).toBeLessThanOrEqual(clock);
    const before = db.count;
    expect((await tick("reap")).ran).toBe(true);
    expect(db.count).toBeGreaterThan(before);
    // The run computed the next due time again: idle once more.
    expect(Date.parse(marker.marker!.dueAt!)).toBeGreaterThan(clock);
    expect((await tick("recover")).reason).toBe("idle");
  });

  it("requests that make no work leave the marker alone", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker();
    const { handler } = setup({ marker });
    for (const path of ["/healthz", "/readyz", "/.well-known/islet", "/internal/tick/reap"]) await handler.fetch(new Request(`http://localhost:3000${path}`));
    expect(marker.writes).toBe(0);
  });

  it("an agent coming online, until it has been gone for its offline window", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker();
    const { gate, tick } = setup({ marker });
    await gate.agentPolled();
    expect(marker.marker?.agentSeenAt).toBe(new Date(clock).toISOString());
    expect((await tick("reap")).ran).toBe(true);
    // A poll every few seconds writes once per agentWriteMs.
    const writes = marker.writes;
    clock += 2 * MINUTE;
    await gate.agentPolled();
    expect(marker.writes).toBe(writes);
    // Gone for its offline time, the write interval and the margin, ticks compute and then skip again.
    clock += gate.windowMs;
    // Not skipped (the job itself may say too soon: its interval runs on the database's clock).
    expect((await tick("reap")).reason).not.toBe("idle");
    clock += 1000;
    expect((await tick("reap")).reason).toBe("idle");
  });

  it("work in the database sets the due time: a queued agent call expiring, a webhook delivery, an environment's deadline", async () => {
    const db = countingDb();
    const at = new Date(clock).toISOString();
    expect(await nextDue(db, at)).toBeUndefined();
    const inAnHour = new Date(clock + 3600_000).toISOString();
    await db.query("insert into agent_calls (id, agent_id, owner, provider, verb, request, state, expires_at) values ('call-1', 'ag-1', 'ada', 'docker', 'pause', '{}', 'queued', $1)", [inAnHour]);
    expect(await nextDue(db, at)).toBe(inAnHour);
    const inTenMinutes = new Date(clock + 10 * MINUTE).toISOString();
    await db.query("insert into pending_ops (id, operation, principal, request, created_at, next_at) values ('op-1', 'create', 'sealed', 'sealed', $1, $2)", [at, inTenMinutes]);
    expect(await nextDue(db, at)).toBe(inTenMinutes);
    await db.query("insert into jobs (name, holder, held_until) values ('reap', 'x', $1)", [inAnHour]);
    expect(await nextDue(db, at)).toBe(at);
  });
});

describe("the marker in doubt", () => {
  it("missing, corrupt, of another format, or unreadable: the tick runs", async () => {
    for (const body of [undefined, "not json", JSON.stringify({ v: 2, dueAt: new Date(clock + 3600_000).toISOString() }), JSON.stringify({ v: 1, dueAt: "tomorrow" })]) {
      const marker = new MemoryMarker();
      marker.body = body;
      const { tick } = setup({ marker });
      expect((await tick("reap")).ran).toBe(true);
    }
    const broken: MarkerStore = { read: () => Promise.reject(new Error("503 from S3")), write: () => Promise.reject(new Error("503 from S3")) };
    const gate = new IdleGate({ store: broken, logger: silentLogger, offlineAfterMs: 90_000, now });
    expect(await gate.decide()).toEqual({ skip: false, why: "unreadable" });
  });

  it("a due time computed while an agent was still online is not believed", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker({ agentSeenAt: new Date(clock - 5 * MINUTE).toISOString(), computedAt: new Date(clock - 6 * MINUTE).toISOString() });
    const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    clock += gate.windowMs;
    expect(await gate.decide()).toEqual({ skip: false, why: "not-computed" });
  });
});

describe("races between a request's work and a tick computing the due time", () => {
  it("work committed after the tick read the database: the tick's write is refused and the marker stays due", async () => {
    const db = countingDb();
    const marker = new MemoryMarker();
    const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    // The request's insert and its marker write land between the tick's database read and its conditional write.
    db.after = async (text) => {
      if (!text.includes("least(")) return;
      db.after = undefined;
      await db.query("insert into agent_calls (id, agent_id, owner, provider, verb, request, state, expires_at) values ('call-2', 'ag-1', 'ada', 'docker', 'delete', '{}', 'queued', $1)", [new Date(clock + 60_000).toISOString()]);
      await gate.workMayExist();
    };
    expect(await gate.recompute(db)).toBe("raced");
    expect(Date.parse(marker.marker!.dueAt!)).toBeLessThanOrEqual(clock);
    expect((await gate.decide()).skip).toBe(false);
    // The next tick's computation sees the call.
    expect(await gate.recompute(db)).toBe("written");
    expect(marker.marker!.dueAt).toBe(new Date(clock + 60_000).toISOString());
  });

  it("a marker write that lands while the tick's write is in flight wins", async () => {
    const db = countingDb();
    const marker = new MemoryMarker();
    const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    const other = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    marker.beforeWrite = () => other.workMayExist();
    expect(await gate.recompute(db)).toBe("raced");
    expect((await gate.decide()).skip).toBe(false);
  });

  it("work committed before the tick read the marker is in its computation", async () => {
    const db = countingDb();
    const marker = new MemoryMarker();
    const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    await db.query("insert into agent_calls (id, agent_id, owner, provider, verb, request, state, expires_at) values ('call-3', 'ag-1', 'ada', 'docker', 'delete', '{}', 'queued', $1)", [new Date(clock + 30_000).toISOString()]);
    await gate.workMayExist();
    expect(await gate.recompute(db)).toBe("written");
    expect(marker.marker!.dueAt).toBe(new Date(clock + 30_000).toISOString());
  });

  it("many writers at once: every merge lands, the earliest due time and the latest agent poll win", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker();
    const gates = Array.from({ length: 6 }, () => new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now }));
    await Promise.all([...gates.slice(0, 3).map((g) => g.workMayExist()), ...gates.slice(3).map((g) => g.agentPolled())]);
    expect(Date.parse(marker.marker!.dueAt!)).toBeLessThanOrEqual(clock);
    expect(marker.marker!.agentSeenAt).toBe(new Date(clock).toISOString());
  });
});

describe("the marker in S3", () => {
  let server: Server | undefined;
  afterEach(() => void server?.close());

  it("reads and writes with If-Match and If-None-Match, and says when it lost", async () => {
    let body: string | undefined;
    let version = 0;
    const seen: { method: string; ifMatch?: string; ifNoneMatch?: string; path: string }[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method!, path: req.url!, ...(req.headers["if-match"] ? { ifMatch: String(req.headers["if-match"]) } : {}), ...(req.headers["if-none-match"] ? { ifNoneMatch: String(req.headers["if-none-match"]) } : {}) });
        const etag = `"e${version}"`;
        if (req.method === "GET") {
          if (body === undefined) return void res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
          return void res.writeHead(200, { etag }).end(body);
        }
        const exists = body !== undefined;
        if ((req.headers["if-none-match"] === "*" && exists) || (req.headers["if-match"] && (!exists || req.headers["if-match"] !== etag))) return void res.writeHead(412).end();
        body = Buffer.concat(chunks).toString("utf8");
        version++;
        res.writeHead(200, { etag: `"e${version}"` }).end();
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const store = s3MarkerStore({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      region: "eu-central-1",
      bucket: "islet-example-bucket",
      key: "preview/pr-7/islet/idle.json",
      forcePathStyle: true,
      credentials: async () => ({ accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" }),
    });
    expect(await store.read()).toEqual({});
    expect(await store.write({ v: 1, dueAt: "2026-12-05T12:00:00.000Z" }, undefined)).toBe(true);
    expect(await store.write({ v: 1 }, undefined)).toBe(false);
    const read = await store.read();
    expect(read).toEqual({ etag: '"e1"', marker: { v: 1, dueAt: "2026-12-05T12:00:00.000Z" } });
    expect(await store.write({ v: 1 }, '"e0"')).toBe(false);
    expect(await store.write({ v: 1 }, read.etag)).toBe(true);
    expect(seen.map((s) => s.path)).toContain("/islet-example-bucket/preview/pr-7/islet/idle.json");
    expect(seen.filter((s) => s.method === "PUT").map((s) => s.ifMatch ?? `none-match ${s.ifNoneMatch}`)).toEqual(["none-match *", "none-match *", '"e0"', '"e1"']);
    body = "{oops";
    expect(await store.read()).toEqual({ etag: '"e2"' });
  });

  it("is kept under S3_PREFIX in production only, and ISLET_IDLE_TICKS=off turns the gate off", () => {
    expect(hostedProfile({ ...ENV, S3_PREFIX: "" }).idle?.key).toBe("islet/idle.json");
    expect(hostedProfile({ ...ENV, CRON_SECRET: undefined, APP_ENV: "dev" }).idle).toBeUndefined();
    expect(hostedProfile({ ...ENV, ISLET_IDLE_TICKS: "off" }).idle).toBeUndefined();
    expect(() => hostedProfile({ ...ENV, ISLET_IDLE_TICKS: "maybe" })).toThrow("ISLET_IDLE_TICKS");
  });
});

const iso = (at: number) => new Date(at).toISOString();
const insertEnv = (db: Db, id: string, state: string, idleAt: string | null) =>
  db.query(
    `insert into environments (env_id, name, created_by, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at, idle_at)
     values ($1, $1, 'ada', 'shared', 'docker', 'ada', $1, 'h', '{}', '[]', '{}', $2, $3, $3, $4)`,
    [id, state, iso(clock - 3600_000), idleAt],
  );

describe("fixes from the review", () => {
  it("R3: a work mark that does not land is owed: this instance's ticks run until it does, every other's within the hour", async () => {
    const marker = new MemoryMarker();
    marker.body = idleMarker({ dueAt: iso(clock + 50 * MINUTE) });
    const here = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    const other = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    marker.failWrites = true;
    await here.workMayExist();
    expect(here.owed).toBe(iso(clock));
    // Before: decide() skipped here too, until the old due time (up to six hours).
    expect(await here.decide()).toEqual({ skip: false, why: "owed" });
    expect(await other.decide()).toMatchObject({ skip: true });
    // Another instance's ticks run by the cap at the latest: a recomputed marker is never more than an hour out.
    expect(await other.recompute(countingDb())).toBe("failed");
    marker.failWrites = false;
    expect(await other.recompute(countingDb())).toBe("written");
    expect(marker.marker!.dueAt).toBe(iso(clock + 3600_000));
    // Once S3 answers, the owed mark lands first: every instance's next tick runs.
    marker.body = idleMarker({ dueAt: iso(clock + 50 * MINUTE) });
    expect(await here.decide()).toEqual({ skip: false, why: "due" });
    expect(here.owed).toBeUndefined();
    expect(await other.decide()).toEqual({ skip: false, why: "due" });
  });

  /** reap, recover and offboarding finished a run at `at`. */
  const envJobsRan = (db: Db, at: number) =>
    db.query("insert into jobs (name, last_finished_at) select unnest($1::text[]), $2 on conflict (name) do update set last_finished_at = excluded.last_finished_at", [["reap", "recover", "offboarding"], iso(at)]);

  it("R4: an environment that cannot progress backs off, doubling up to the cap, and is cleared once it can", async () => {
    const db = countingDb();
    await insertEnv(db, "env-stuck", "ready", iso(clock - 3600_000));
    const marker = new MemoryMarker();
    const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    const start = clock;
    const gaps: number[] = [];
    // The first recompute that sees it due only records when; the jobs that act on environments then run once.
    expect(await gate.recompute(db)).toBe("written");
    expect(Date.parse(marker.marker!.dueAt!)).toBeLessThanOrEqual(clock);
    clock += MINUTE;
    // Each tick that runs leaves it as it was (its agent is offline); the next is predicted later each time.
    for (let i = 0; i < 9; i++) {
      await envJobsRan(db, clock + 1000);
      expect(await gate.recompute(db)).toBe("written");
      const due = Date.parse(marker.marker!.dueAt!);
      gaps.push((due - clock) / MINUTE);
      expect((await gate.decide()).skip).toBe(true);
      clock = due;
      expect((await gate.decide()).skip).toBe(false);
    }
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    // A request in between still runs the next tick at once.
    await gate.recompute(db);
    await gate.workMayExist();
    expect((await gate.decide()).skip).toBe(false);
    // Paused (its agent came back), it is no longer due: the back-off is cleared.
    await db.query("update environments set state = 'paused', idle_at = null where env_id = 'env-stuck'");
    expect(await backOffStuck(db, iso(clock), 3600_000)).toBe(1);
    expect((await db.query<{ wake_retries: number; wake_retry_at: unknown }>("select wake_retries, wake_retry_at from environments where env_id = 'env-stuck'")).rows[0]).toEqual({ wake_retries: 0, wake_retry_at: null });
    // A new deadline on another environment is not put off by the first one's back-off.
    await insertEnv(db, "env-next", "ready", iso(clock + 5 * MINUTE));
    expect(await nextDue(db, iso(clock))).toBe(iso(clock + 5 * MINUTE));
    clock = start;
  });

  it("R5: while an agent is online no instance writes the marker for a request; with none, each request marks once", async () => {
    const marker = new MemoryMarker();
    const poller = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    const console = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 90_000, now });
    await poller.agentPolled();
    const count = async (requests: number) => {
      const [reads, writes] = [marker.reads, marker.writes];
      for (let i = 0; i < requests; i++) {
        await console.workMayExist();
        clock += 1000;
        // The agent polls through the other instance all along; it writes once per agentWriteMs.
        await poller.agentPolled();
      }
      return { reads: marker.reads - reads, writes: marker.writes - writes };
    };
    // Online, 100 requests over 100 s: the console instance reads the marker once per 30 s, and writes nothing.
    // (Before: 100 reads and 100 writes.) The poller's own writes are the agentPolled ones, once per 5 minutes.
    const online = await count(100);
    expect(online.reads).toBeLessThanOrEqual(5);
    expect(online.writes).toBe(0);
    // No agent: every request that may have made work reads and writes once (the race with a tick needs it).
    clock += poller.windowMs;
    const [reads, writes] = [marker.reads, marker.writes];
    for (let i = 0; i < 100; i++) await console.workMayExist();
    expect({ reads: marker.reads - reads, writes: marker.writes - writes }).toEqual({ reads: 101, writes: 100 });
  });
});

describe("fixes from the second review", () => {
  it("S3: another job's tick never counts as the environment jobs' try: reap's tick of the same minute runs", async () => {
    const db = countingDb();
    const minute = Date.parse("2026-12-05T12:00:30.000Z");
    // Idle since 12:00:00 (reap's work), never acted on yet; the marker as the last tick before the deadline left it.
    await insertEnv(db, "env-idle", "ready", "2026-12-05T12:00:00.000Z");
    const marker = new MemoryMarker();
    marker.body = JSON.stringify({ v: 1, dueAt: "2026-12-05T12:00:00.000Z", computedAt: "2026-12-05T11:00:00.000Z" });
    let at = minute;
    const gate = new IdleGate({ store: marker, logger: silentLogger, offlineAfterMs: 300_000, now: () => at });
    const reapSkipped: string[] = [];
    for (let m = 0; m < 8; m++) {
      // The minute's crons: forge-refresh's tick runs first and recomputes (no environment job ran)...
      if (!(await gate.decide()).skip) await gate.recompute(db);
      // ...then reap's tick of the same minute.
      if ((await gate.decide()).skip) reapSkipped.push(new Date(at).toISOString());
      at += MINUTE;
    }
    // Before: skipped from 12:00:30 on, backed off to 12:15:30 (wake_retries 4) without reap ever running.
    expect(reapSkipped).toEqual([]);
    expect((await db.query<{ wake_retries: number }>("select wake_retries from environments where env_id = 'env-idle'")).rows[0]?.wake_retries).toBe(0);
  });
});
