import { randomUUID } from "node:crypto";
import { IsletError } from "@islet/protocol";
import type { Logger } from "@islet/telemetry";
import { inBackground } from "./agents.ts";
import type { Db } from "./db.ts";

/**
 * Background work (next.md section 11) as plain functions, each run by at most one broker at a time and at
 * most once per its interval, whoever asks: a broker's own timer (`background.mode: in-process`) or a
 * scheduler calling `POST /internal/tick/<job>` (`external`). The claim is a row in `jobs`, taken in one
 * conditional update with the database's clock, like an environment's lifecycle lease: it works the same
 * on one connection (PGlite) and on a pool, and records when the job last ran, for the interval.
 */
export interface JobSpec {
  name: string;
  /** Runs at most this often, however many brokers or ticks ask. */
  everyMs: number;
  /**
   * Does one bounded batch; the counts it returns are the tick's answer. `cursor` is where the last pass
   * stopped (a job that walks a long list in turns), and what it returns as `next` is kept for the next.
   */
  run(batch: number, cursor: string | undefined): Promise<{ counts?: Record<string, number>; next?: string | undefined } | void>;
}

export type TickResult =
  | { job: string; ran: true; counts: Record<string, number>; durationMs: number }
  | { job: string; ran: false; reason: "busy" | "too-soon"; nextInSeconds?: number };

/** How long a claim lasts: a broker that dies mid-job holds it at most this long. */
const CLAIM_MS = 10 * 60_000;
/** How often a broker running a job renews its claim: well within its length, so a long pass keeps it. */
const HEARTBEAT_MS = CLAIM_MS / 5;

/** How much later than twice its interval a job's pass may start before readiness calls it stale. */
const STALE_SLACK_MS = 2 * 60_000;

export const JOB_NAME = /^[a-z][a-z-]{0,31}$/;

export class Jobs {
  readonly #db: Db;
  readonly #logger: Logger;
  readonly #specs = new Map<string, JobSpec>();
  readonly #batch: number;
  /** Stands in for the database's clock where a test drives it. */
  readonly #at: (() => string) | undefined;
  readonly #heartbeatMs: number;

  constructor(options: { db: Db; logger: Logger; batch: number; at?: () => string; heartbeatMs?: number }) {
    this.#heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.#db = options.db;
    this.#logger = options.logger;
    this.#batch = options.batch;
    this.#at = options.at;
  }

  register(spec: JobSpec): void {
    if (!JOB_NAME.test(spec.name)) throw new Error(`job name ${spec.name} is not lower-case words joined by hyphens`);
    this.#specs.set(spec.name, spec);
  }

  get names(): string[] {
    return [...this.#specs.keys()];
  }

  spec(name: string): JobSpec | undefined {
    return this.#specs.get(name);
  }

  /**
   * Run `name` if no broker is running it and it has not run within its interval. Never throws for the
   * job's own failure: that is logged and the next tick tries again, so one bad pass never stops a schedule.
   */
  async tick(name: string): Promise<TickResult> {
    const spec = this.#specs.get(name);
    if (!spec) throw new IsletError("not_found", `no background job ${name}; the jobs are ${this.names.join(", ")}`);
    const holder = randomUUID();
    const claim = await this.#claim(spec, holder);
    if (!("cursor" in claim)) return { job: name, ran: false, ...claim };
    const started = performance.now();
    let counts: Record<string, number> = {};
    let next: string | undefined;
    // A pass may outlast the claim: renewed while it runs, so no other broker takes the job over meanwhile and
    // runs it a second time. A renewal that finds the claim gone (this broker stalled past it) says so.
    const heartbeat = setInterval(() => void this.#renew(name, holder), this.#heartbeatMs);
    heartbeat.unref();
    try {
      // Inside a pass, a call to an agent never holds the tick: it waits briefly, then stays queued for the next (agents.ts).
      const out = (await inBackground(async () => spec.run(this.#batch, claim.cursor))) ?? {};
      counts = out.counts ?? {};
      next = out.next;
    } catch (error) {
      this.#logger.warn("A background job failed; the next tick tries again", { job: name, error });
      counts = { failed: 1 };
      next = claim.cursor;
    } finally {
      clearInterval(heartbeat);
      await this.#db
        .query("update jobs set holder = null, held_until = null, last_finished_at = now(), cursor = $3 where name = $1 and holder = $2", [name, holder, next ?? null])
        .catch((error: unknown) => this.#logger.warn("Releasing a background job's claim failed; it runs out on its own", { job: name, error }));
    }
    return { job: name, ran: true, counts, durationMs: Math.round(performance.now() - started) };
  }

  /** Extends `holder`'s claim on `name` by another claim's length, if it still holds it. */
  async #renew(name: string, holder: string): Promise<void> {
    const now = this.#at ? "$4::timestamptz" : "now()";
    try {
      const { rows } = await this.#db.query(`update jobs set held_until = ${now} + make_interval(secs => $3::double precision / 1000) where name = $1 and holder = $2 returning name`, [name, holder, CLAIM_MS, ...(this.#at ? [this.#at()] : [])]);
      if (!rows.length) this.#logger.warn("A background job's claim ran out while it ran; another broker may run it too", { job: name });
    } catch (error) {
      this.#logger.warn("Renewing a background job's claim failed; the next renewal tries again", { job: name, error });
    }
  }

  async #claim(spec: JobSpec, holder: string): Promise<{ cursor: string | undefined } | { reason: "busy" | "too-soon"; nextInSeconds?: number }> {
    const now = this.#at ? "$5::timestamptz" : "now()";
    const params = [spec.name, holder, CLAIM_MS, spec.everyMs, ...(this.#at ? [this.#at()] : [])];
    await this.#db.query("insert into jobs (name) values ($1) on conflict do nothing", [spec.name]);
    const { rows } = await this.#db.query(
      `update jobs set holder = $2, held_until = ${now} + make_interval(secs => $3::double precision / 1000), last_started_at = ${now}
       where name = $1 and (held_until is null or held_until <= ${now})
         and (last_started_at is null or last_started_at <= ${now} - make_interval(secs => $4::double precision / 1000))
       returning cursor`,
      params,
    );
    if (rows.length) return { cursor: (rows[0]!.cursor as string | null) ?? undefined };
    const then = this.#at ? "$3::timestamptz" : "now()";
    const { rows: state } = await this.#db.query<{ busy: boolean; next: number | null }>(
      `select (held_until is not null and held_until > ${then}) as busy,
         extract(epoch from (last_started_at + make_interval(secs => $2::double precision / 1000) - ${then}))::float8 as next
       from jobs where name = $1`,
      [spec.name, spec.everyMs, ...(this.#at ? [this.#at()] : [])],
    );
    const row = state[0];
    if (row?.busy) return { reason: "busy" };
    return { reason: "too-soon", ...(row?.next ? { nextInSeconds: Math.max(1, Math.ceil(Number(row.next))) } : {}) };
  }

  /**
   * The jobs whose last pass started longer ago than twice their interval (at least the minute a scheduler calls
   * at) plus `slackMs`, or that never ran: in external mode, a scheduler that stopped calling (a cron missing, or a
   * plan that runs crons once a day). The database's clock, as the claim uses.
   */
  async stale(slackMs = STALE_SLACK_MS): Promise<string[]> {
    const names = this.names;
    if (!names.length) return [];
    const now = this.#at ? "$2::timestamptz" : "now()";
    const { rows } = await this.#db.query<{ name: string; age: number | null }>(
      `select name, extract(epoch from (${now} - last_started_at))::float8 as age from jobs where name = any($1::text[])`,
      [names, ...(this.#at ? [this.#at()] : [])],
    );
    const ages = new Map(rows.map((row) => [row.name, row.age === null ? undefined : Number(row.age)]));
    return names.filter((name) => {
      const age = ages.get(name);
      return age === undefined || age * 1000 > 2 * Math.max(this.#specs.get(name)!.everyMs, 60_000) + slackMs;
    });
  }

  /** In-process mode: a timer per job, each calling `tick`, so several brokers still run each job once per interval. */
  startTimers(): () => void {
    const timers = [...this.#specs.values()].map((spec) => {
      const timer = setInterval(() => void this.tick(spec.name).catch((error: unknown) => this.#logger.warn("A background tick failed", { job: spec.name, error })), spec.everyMs);
      timer.unref();
      return timer;
    });
    return () => timers.forEach(clearInterval);
  }
}
