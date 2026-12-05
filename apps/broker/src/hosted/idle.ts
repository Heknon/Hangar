import { awsEncode, sha256Hex, signRequest } from "@islet/aws";
import type { Logger } from "@islet/telemetry";
import type { Queryable } from "../broker/db.ts";
import type { S3Credentials } from "../broker/snapshot-store.ts";
import { ACTIVE_STATES } from "../broker/store.ts";

/**
 * Lets Neon scale to zero while nothing needs the database (docs/operations/hosted.md, "Costs").
 *
 * Vercel Cron calls every tick each minute, and each tick would wake Postgres. The idle marker, one small object in
 * the bucket (`<S3_PREFIX>islet/idle.json`), says when an agent last polled and when the database next has work
 * for a job. A tick reads it (one S3 GET) and answers "idle, skipped" without touching Postgres when no agent polled
 * within the offline window and nothing is due yet. Nothing else is gated: a request that needs the database uses it.
 *
 * Correctness comes before savings; every doubt runs the tick:
 * - a marker that is missing, unreadable or of another format runs the tick;
 * - a due time is believed only if it was computed after the last agent went offline (`computedAt`), so work made
 *   while an agent was online is always seen by a tick that runs after it;
 * - every write is conditional on the version read (If-Match, If-None-Match for a new marker). A request that may
 *   have made work writes "due now" after its work is committed, and always writes (it changes the version), so a
 *   tick that computed a later due time from a read made before that commit loses its own conditional write. Merges
 *   only move `dueAt` earlier and `agentSeenAt` later: a race costs at most an extra tick, never a missed one.
 * - a work mark that could not be written is owed: this instance's ticks run until it lands, and it is written
 *   again before anything else this instance writes;
 * - however long nothing is due, a tick runs at least every `maxIdleMs` (1 hour): jobs whose work is not predicted
 *   here (retention, cost and budget refreshes) still run, and a work mark another instance owes is seen then;
 * - an environment still due after a tick ran (its agent offline) backs off, doubling up to `maxIdleMs`, so one
 *   that cannot progress does not keep the database awake (environments.wake_retry_at).
 *
 * Writes are few: while an agent is online (by this instance's own write, or the marker it read within `cacheMs`)
 * a request writes nothing; with none online, a request that may have made work reads and writes once.
 */
export interface IdleMarker {
  v: 1;
  /** When an agent last polled (an instance writes this at most every `agentWriteMs`). */
  agentSeenAt?: string;
  /** The earliest time a job has work; at or before now means run. */
  dueAt?: string;
  /** When the due time was computed from the database; it counts only if after the agents' offline window. */
  computedAt?: string;
}

export interface MarkerRead {
  /** The marker, when it is there and of this format. */
  marker?: IdleMarker;
  /** The object's version (ETag), when it is there, readable or not. */
  etag?: string;
}

/** Where the marker is kept: one object, read and written conditionally. */
export interface MarkerStore {
  read(): Promise<MarkerRead>;
  /** Writes `marker` only if the object is still at `etag` (none: only if there is no object). False if it moved. */
  write(marker: IdleMarker, etag: string | undefined): Promise<boolean>;
}

export interface S3MarkerOptions {
  endpoint: string;
  region: string;
  bucket: string;
  /** The object's key, S3_PREFIX included. */
  key: string;
  forcePathStyle: boolean;
  credentials: () => Promise<S3Credentials>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** One JSON object in the bucket, read with its version and written conditionally (idle marker, agent signals). */
export interface S3JsonObject {
  /** Undefined when there is no object. */
  read(): Promise<{ text: string; etag?: string } | undefined>;
  /** Writes only if the object is still at `etag` (none: only if there is none). False if it moved. */
  write(body: string, etag: string | undefined): Promise<boolean>;
}

export function s3JsonObject(options: S3MarkerOptions): S3JsonObject {
  const fetchImpl = options.fetch ?? fetch;
  const endpoint = new URL(options.endpoint);
  const objectPath = options.key.split("/").map(awsEncode).join("/");
  const url = options.forcePathStyle
    ? new URL(`${endpoint.origin}${endpoint.pathname.replace(/\/$/, "")}/${awsEncode(options.bucket)}/${objectPath}`)
    : new URL(`${endpoint.protocol}//${options.bucket}.${endpoint.host}${endpoint.pathname.replace(/\/$/, "")}/${objectPath}`);
  const timeoutMs = options.timeoutMs ?? 5000;
  const send = async (method: string, body: string | undefined, extra: Record<string, string>) => {
    const headers = signRequest({
      method,
      url,
      headers: { ...extra, ...(body !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {}) },
      payloadHash: sha256Hex(body ?? ""),
      region: options.region,
      credentials: await options.credentials(),
      now: new Date(),
    });
    return fetchImpl(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
  };
  return {
    async read() {
      const response = await send("GET", undefined, {});
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`reading ${options.key} failed: ${response.status}`);
      }
      const etag = response.headers.get("etag") ?? undefined;
      return { text: await response.text(), ...(etag ? { etag } : {}) };
    },
    async write(body, etag) {
      const response = await send("PUT", body, etag ? { "if-match": etag } : { "if-none-match": "*" });
      await response.body?.cancel();
      // 412: the object moved since it was read. 409: another conditional write to it is in progress.
      if (response.status === 412 || response.status === 409) return false;
      if (!response.ok) throw new Error(`writing ${options.key} failed: ${response.status}`);
      return true;
    },
  };
}

export function s3MarkerStore(options: S3MarkerOptions): MarkerStore {
  const object = s3JsonObject(options);
  return {
    async read() {
      const read = await object.read();
      if (!read) return {};
      const marker = parseMarker(read.text);
      return { ...(read.etag ? { etag: read.etag } : {}), ...(marker ? { marker } : {}) };
    },
    write: (marker, etag) => object.write(JSON.stringify(marker), etag),
  };
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** The marker in `text`, or undefined for anything that is not exactly this format (which then runs every tick). */
export function parseMarker(text: string): IdleMarker | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || (raw as { v?: unknown }).v !== 1) return undefined;
  const out: IdleMarker = { v: 1 };
  for (const name of ["agentSeenAt", "dueAt", "computedAt"] as const) {
    const value = (raw as Record<string, unknown>)[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || !ISO.test(value) || Number.isNaN(Date.parse(value))) return undefined;
    out[name] = value;
  }
  return out;
}

const earlier = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(a) <= Date.parse(b) ? a : b);
const later = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(a) >= Date.parse(b) ? a : b);

export interface IdleGateOptions {
  store: MarkerStore;
  logger: Logger;
  /** agents.offlineAfterSeconds: an agent that has not polled for this long is offline. */
  offlineAfterMs: number;
  /** How often an instance writes that an agent polled through it (default 5 minutes). */
  agentWriteMs?: number;
  /** Extra time on the offline window, for clocks that differ between instances (default 1 minute). */
  marginMs?: number;
  /** The longest the ticks are skipped, however long nothing is due (default 1 hour). */
  maxIdleMs?: number;
  /** How long a marker this instance read or wrote answers "is an agent online" without reading it again (default 30 s). */
  cacheMs?: number;
  /** Conditional writes tried before a writer gives up (default 8). */
  attempts?: number;
  now?: () => number;
}

export type GateDecision = { skip: true; dueAt?: string } | { skip: false; why: "no-marker" | "agent-online" | "not-computed" | "due" | "unreadable" | "owed" };

export class IdleGate {
  readonly #o: IdleGateOptions;
  readonly #now: () => number;
  /** When this instance last wrote that an agent polled: the marker's agentSeenAt is at least this. */
  #agentWrittenAt: number | undefined;
  /** The marker as this instance last read or wrote it, and when. */
  #cache: { marker: IdleMarker | undefined; at: number } | undefined;
  /** A work mark that did not land (the earliest): written before anything else, and ticks here run until it is. */
  #owed: string | undefined;

  constructor(options: IdleGateOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  get agentWriteMs(): number {
    return this.#o.agentWriteMs ?? 5 * 60_000;
  }

  get maxIdleMs(): number {
    return this.#o.maxIdleMs ?? 3600_000;
  }

  /** The work mark this instance owes, if one did not land. */
  get owed(): string | undefined {
    return this.#owed;
  }

  async #read(): Promise<MarkerRead> {
    const read = await this.#o.store.read();
    this.#cache = { marker: read.marker, at: this.#now() };
    return read;
  }

  /**
   * Whether ticks run anyway because an agent is online, so a work mark can be left out: this instance recorded
   * one, or the marker read within cacheMs names one recent enough that no tick can compute a due time before
   * `at` plus the margin. (agentSeenAt only grows, and a due time is computed only once it is a window old.)
   */
  async #agentOnline(at: number): Promise<boolean> {
    if (this.#agentWrittenAt !== undefined && at - this.#agentWrittenAt < this.agentWriteMs) return true;
    if (!this.#cache || at - this.#cache.at > (this.#o.cacheMs ?? 30_000)) await this.#read();
    const seen = this.#cache?.marker?.agentSeenAt;
    return seen !== undefined && at < Date.parse(seen) + this.windowMs - (this.#o.marginMs ?? 60_000);
  }

  /**
   * When a tick last ran against the database and computed the next due time (the marker's computedAt), read at
   * most every cacheMs: Postgres was awake then, which adaptive polling's hourly refresh waits for (presence.ts).
   */
  async lastComputedAt(): Promise<string | undefined> {
    if (!this.#cache || this.#now() - this.#cache.at > (this.#o.cacheMs ?? 30_000)) await this.#read();
    return this.#cache?.marker?.computedAt;
  }

  /** Writes the work mark this instance owes, if any. False while it still does not land. */
  async #pay(): Promise<boolean> {
    const owed = this.#owed;
    if (owed === undefined) return true;
    try {
      if (!(await this.#merge({ dueAt: owed }))) return false;
    } catch {
      return false;
    }
    if (this.#owed === owed) this.#owed = undefined;
    return true;
  }

  /** How long after an agent's last poll it counts as gone here: its offline time, the write interval, a margin. */
  get windowMs(): number {
    return this.#o.offlineAfterMs + this.agentWriteMs + (this.#o.marginMs ?? 60_000);
  }

  #agentsGone(marker: IdleMarker, at: number): boolean {
    return !marker.agentSeenAt || at - Date.parse(marker.agentSeenAt) > this.windowMs;
  }

  /** Whether a tick may skip the database now. Any failure to read says no. */
  async decide(): Promise<GateDecision> {
    if (!(await this.#pay())) return { skip: false, why: "owed" };
    let read: MarkerRead;
    try {
      read = await this.#read();
    } catch (error) {
      this.#o.logger.warn("The idle marker could not be read; the tick runs", { error });
      return { skip: false, why: "unreadable" };
    }
    return this.#decideOn(read.marker, this.#now());
  }

  #decideOn(marker: IdleMarker | undefined, at: number): GateDecision {
    if (!marker) return { skip: false, why: "no-marker" };
    if (!this.#agentsGone(marker, at)) return { skip: false, why: "agent-online" };
    const seen = marker.agentSeenAt ? Date.parse(marker.agentSeenAt) : 0;
    if (!marker.computedAt || !marker.dueAt || Date.parse(marker.computedAt) <= seen + this.windowMs) return { skip: false, why: "not-computed" };
    if (Date.parse(marker.dueAt) <= at) return { skip: false, why: "due" };
    return { skip: true, dueAt: marker.dueAt };
  }

  /** Reads, merges `change` in (dueAt only earlier, agentSeenAt only later) and writes conditionally, until it lands. */
  async #merge(change: Pick<IdleMarker, "agentSeenAt" | "dueAt">): Promise<boolean> {
    const attempts = this.#o.attempts ?? 8;
    for (let i = 0; i < attempts; i++) {
      const { marker, etag } = await this.#read();
      const next: IdleMarker = { v: 1 };
      const agentSeenAt = later(marker?.agentSeenAt, change.agentSeenAt);
      const dueAt = earlier(marker?.dueAt, change.dueAt);
      if (agentSeenAt) next.agentSeenAt = agentSeenAt;
      if (dueAt) next.dueAt = dueAt;
      if (marker?.computedAt) next.computedAt = marker.computedAt;
      if (await this.#o.store.write(next, etag)) {
        this.#cache = { marker: next, at: this.#now() };
        return true;
      }
      await Bun.sleep(5 + Math.random() * 20 * (i + 1));
    }
    return false;
  }

  /** An agent polled through this instance: recorded at most every agentWriteMs, so ticks run while it is online. */
  async agentPolled(): Promise<void> {
    const at = this.#now();
    if (this.#agentWrittenAt !== undefined && at - this.#agentWrittenAt < this.agentWriteMs) return;
    await this.#pay();
    try {
      if (await this.#merge({ agentSeenAt: new Date(at).toISOString() })) this.#agentWrittenAt = at;
      else this.#o.logger.warn("Recording an agent's poll in the idle marker lost every race; the next poll tries again");
    } catch (error) {
      this.#o.logger.warn("Recording an agent's poll in the idle marker failed; the next poll tries again", { error });
    }
  }

  /**
   * A request that may have made work for a job finished (its work is committed): the next tick runs. Left out
   * while an agent is online (#agentOnline), since ticks run then anyway, and the first tick computed after the
   * agent is gone sees this request's work. A mark that does not land is owed (see the class).
   */
  async workMayExist(): Promise<void> {
    const at = this.#now();
    const mark = new Date(at).toISOString();
    try {
      if (this.#owed === undefined && (await this.#agentOnline(at))) return;
      if (await this.#merge({ dueAt: earlier(this.#owed, mark)! })) {
        this.#owed = undefined;
        return;
      }
      this.#o.logger.error("Marking the idle marker due lost every race; this instance's ticks run until it lands, others' within maxIdleMs");
    } catch (error) {
      this.#o.logger.error("Marking the idle marker due failed; this instance's ticks run until it lands, others' within maxIdleMs", { error });
    }
    this.#owed = earlier(this.#owed, mark);
  }

  /**
   * After a tick ran: with no agent online, computes from the database when a job next has work, and writes it if
   * nobody wrote the marker meanwhile. The marker is read before the database, so a request committed after that
   * read changes the marker's version and this write is refused.
   */
  async recompute(db: Queryable): Promise<"written" | "agent-online" | "raced" | "failed"> {
    try {
      const { marker, etag } = await this.#read();
      const at = this.#now();
      if (marker && !this.#agentsGone(marker, at)) return "agent-online";
      const computedAt = new Date(at).toISOString();
      await backOffStuck(db, computedAt, this.maxIdleMs);
      const due = await nextDue(db, computedAt);
      const cap = new Date(at + this.maxIdleMs).toISOString();
      const next: IdleMarker = { v: 1, dueAt: earlier(due, cap)!, computedAt };
      if (marker?.agentSeenAt) next.agentSeenAt = marker.agentSeenAt;
      if (!(await this.#o.store.write(next, etag))) return "raced";
      this.#cache = { marker: next, at: this.#now() };
      return "written";
    } catch (error) {
      this.#o.logger.warn("Computing when the jobs next have work failed; the next tick runs and tries again", { error });
      return "failed";
    }
  }
}

/** When the jobs next act on an environment ($1 is now, $2 the active states): its deadlines; one between states is in motion. */
const ENV_DUE = `least(
          case when state = any($2::text[]) then idle_at end,
          ttl_at, escalate_at, lease_until, drift_check_at,
          (offboarding->>'next')::timestamptz,
          case when ready_wait is not null then $1::timestamptz end,
          case when state not in ('ready', 'paused', 'failed') then $1::timestamptz end
        )`;

/** The jobs that act on environments' deadlines (ENV_DUE): reap, recover and offboarding. */
const ENV_JOBS = ["reap", "recover", "offboarding"];

/**
 * After a tick ran with no agent online: an environment the jobs still have due work on could not progress (its
 * agent is offline, its provider does not answer), so it is predicted due again only after a back-off, from a
 * minute doubling up to `maxMs`. Only once they tried: the first recompute that sees it due records when
 * (`due_since`), and it backs off at a later one only if every job that acts on environments finished a run after
 * that (a tick of another job, forge-refresh say, never counts). A back-off's end is its next `due_since`. One whose
 * due time has moved into the future is cleared. The jobs themselves are unchanged: every tick that runs still acts
 * on it, and a request that touches it marks work as any request does.
 */
export async function backOffStuck(db: Queryable, now: string, maxMs: number): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `with due as (select env_id, ${ENV_DUE} as d from environments where state <> 'deleted'),
     tried as (
       select e.env_id,
         e.due_since is not null and coalesce((select bool_and(coalesce(j.last_finished_at > e.due_since, false)) and count(*) = $4::int from jobs j where j.name = any($5::text[])), false) as tried
       from environments e join due on due.env_id = e.env_id
       where due.d <= $1::timestamptz),
     changed as (
       update environments e set
         wake_retries = case when due.d > $1::timestamptz or due.d is null then 0 when tried.tried then e.wake_retries + 1 else e.wake_retries end,
         wake_retry_at = case
           when due.d > $1::timestamptz or due.d is null then null
           when tried.tried then $1::timestamptz + make_interval(secs => least($3::float8, 60 * power(2, least(e.wake_retries, 20))))
           else e.wake_retry_at end,
         due_since = case
           when due.d > $1::timestamptz or due.d is null then null
           when tried.tried then $1::timestamptz + make_interval(secs => least($3::float8, 60 * power(2, least(e.wake_retries, 20))))
           else coalesce(e.due_since, $1::timestamptz) end
       from due left join tried on tried.env_id = due.env_id
       where e.env_id = due.env_id
         and ((due.d <= $1::timestamptz and (e.wake_retry_at is null or e.wake_retry_at <= $1::timestamptz) and (e.due_since is null or tried.tried))
           or ((due.d is null or due.d > $1::timestamptz) and (e.wake_retries > 0 or e.due_since is not null)))
       returning 1)
     select count(*)::int as n from changed`,
    [now, [...ACTIVE_STATES], maxMs / 1000, ENV_JOBS.length, ENV_JOBS],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * When a job next has work, from the database (as of `now`): the earliest of what each job acts on. Anything in
 * motion counts as now. Undefined: nothing is scheduled (the cap then applies).
 */
export async function nextDue(db: Queryable, now: string): Promise<string | undefined> {
  // An environment's due time is put off to wake_retry_at while it backs off (backOffStuck); greatest() skips null.
  const { rows } = await db.query<{ due: string | Date | null }>(
    `select least(
       -- agent-calls: queued calls expire, leased ones are requeued or expire, answered creates are settled
       (select min(case when state = 'queued' then expires_at else least(lease_until, expires_at) end) from agent_calls where state in ('queued', 'leased')),
       (select min(finished_at + interval '60 seconds') from agent_calls where verb = 'create' and state = 'done' and settled_at is null and error is null),
       (select min(next_at) from pending_ops),
       -- webhooks: pending deliveries
       (select min(greatest(coalesce(next_at, $1::timestamptz), coalesce(held_until, $1::timestamptz))) from webhook_deliveries where state = 'pending'),
       -- reap, recover, offboarding: environments' deadlines; one between states is in motion
       (select min(greatest(d, wake_retry_at)) from (select ${ENV_DUE} as d, wake_retry_at from environments where state <> 'deleted') e where d is not null),
       -- forge-refresh: tokens refreshed ten minutes before they expire
       (select min(expires_at - interval '10 minutes') from forge_accounts where refresh_token is not null and expires_at is not null),
       -- the reaper's zones: requests decided by their deadline, live zones followed every pass
       (select min(decide_by) from zone_requests where state = 'pending'),
       (select min($1::timestamptz) from zones where state not in ('released', 'denied', 'failed')),
       -- a job that holds its claim is running
       (select min($1::timestamptz) from jobs where held_until > $1::timestamptz)
     ) as due`,
    [now, [...ACTIVE_STATES]],
  );
  const due = rows[0]?.due;
  if (due === null || due === undefined) return undefined;
  return (due instanceof Date ? due : new Date(due)).toISOString();
}
