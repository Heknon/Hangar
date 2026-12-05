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
 * - however long nothing is due, a tick runs at least every `maxIdleMs` (6 hours): jobs whose work is not
 *   predicted here (retention, cost and budget refreshes) still run, later.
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

export function s3MarkerStore(options: S3MarkerOptions): MarkerStore {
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
        return {};
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`reading the idle marker failed: ${response.status}`);
      }
      const etag = response.headers.get("etag") ?? undefined;
      const marker = parseMarker(await response.text());
      return { ...(etag ? { etag } : {}), ...(marker ? { marker } : {}) };
    },
    async write(marker, etag) {
      const response = await send("PUT", JSON.stringify(marker), etag ? { "if-match": etag } : { "if-none-match": "*" });
      await response.body?.cancel();
      // 412: the object moved since it was read. 409: another conditional write to it is in progress.
      if (response.status === 412 || response.status === 409) return false;
      if (!response.ok) throw new Error(`writing the idle marker failed: ${response.status}`);
      return true;
    },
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
  /** The longest the ticks are skipped, however long nothing is due (default 6 hours). */
  maxIdleMs?: number;
  /** Conditional writes tried before a writer gives up (default 8). */
  attempts?: number;
  now?: () => number;
}

export type GateDecision = { skip: true; dueAt?: string } | { skip: false; why: "no-marker" | "agent-online" | "not-computed" | "due" | "unreadable" };

export class IdleGate {
  readonly #o: IdleGateOptions;
  readonly #now: () => number;
  /** When this instance last wrote that an agent polled: the marker's agentSeenAt is at least this. */
  #agentWrittenAt: number | undefined;

  constructor(options: IdleGateOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  get agentWriteMs(): number {
    return this.#o.agentWriteMs ?? 5 * 60_000;
  }

  get maxIdleMs(): number {
    return this.#o.maxIdleMs ?? 6 * 3600_000;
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
    let read: MarkerRead;
    try {
      read = await this.#o.store.read();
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
      const { marker, etag } = await this.#o.store.read();
      const next: IdleMarker = { v: 1 };
      const agentSeenAt = later(marker?.agentSeenAt, change.agentSeenAt);
      const dueAt = earlier(marker?.dueAt, change.dueAt);
      if (agentSeenAt) next.agentSeenAt = agentSeenAt;
      if (dueAt) next.dueAt = dueAt;
      if (marker?.computedAt) next.computedAt = marker.computedAt;
      if (await this.#o.store.write(next, etag)) return true;
      await Bun.sleep(5 + Math.random() * 20 * (i + 1));
    }
    return false;
  }

  /** An agent polled through this instance: recorded at most every agentWriteMs, so ticks run while it is online. */
  async agentPolled(): Promise<void> {
    const at = this.#now();
    if (this.#agentWrittenAt !== undefined && at - this.#agentWrittenAt < this.agentWriteMs) return;
    try {
      if (await this.#merge({ agentSeenAt: new Date(at).toISOString() })) this.#agentWrittenAt = at;
      else this.#o.logger.warn("Recording an agent's poll in the idle marker lost every race; the next poll tries again");
    } catch (error) {
      this.#o.logger.warn("Recording an agent's poll in the idle marker failed; the next poll tries again", { error });
    }
  }

  /**
   * A request that may have made work for a job finished (its work is committed): the next tick runs. Skipped while
   * this instance recorded an agent recently, since ticks run then anyway, and the first tick computed after the
   * agent is gone sees this request's work.
   */
  async workMayExist(): Promise<void> {
    const at = this.#now();
    if (this.#agentWrittenAt !== undefined && at - this.#agentWrittenAt < this.agentWriteMs) return;
    try {
      if (!(await this.#merge({ dueAt: new Date(at).toISOString() }))) this.#o.logger.error("Marking the idle marker due lost every race; ticks may stay skipped until its next due time");
    } catch (error) {
      this.#o.logger.error("Marking the idle marker due failed; ticks may stay skipped until its next due time", { error });
    }
  }

  /**
   * After a tick ran: with no agent online, computes from the database when a job next has work, and writes it if
   * nobody wrote the marker meanwhile. The marker is read before the database, so a request committed after that
   * read changes the marker's version and this write is refused.
   */
  async recompute(db: Queryable): Promise<"written" | "agent-online" | "raced" | "failed"> {
    try {
      const { marker, etag } = await this.#o.store.read();
      const at = this.#now();
      if (marker && !this.#agentsGone(marker, at)) return "agent-online";
      const computedAt = new Date(at).toISOString();
      const due = await nextDue(db, computedAt);
      const cap = new Date(at + this.maxIdleMs).toISOString();
      const next: IdleMarker = { v: 1, dueAt: earlier(due, cap)!, computedAt };
      if (marker?.agentSeenAt) next.agentSeenAt = marker.agentSeenAt;
      return (await this.#o.store.write(next, etag)) ? "written" : "raced";
    } catch (error) {
      this.#o.logger.warn("Computing when the jobs next have work failed; the next tick runs and tries again", { error });
      return "failed";
    }
  }
}

/**
 * When a job next has work, from the database (as of `now`): the earliest of what each job acts on. Anything in
 * motion counts as now. Undefined: nothing is scheduled (the cap then applies).
 */
export async function nextDue(db: Queryable, now: string): Promise<string | undefined> {
  const { rows } = await db.query<{ due: string | Date | null }>(
    `select least(
       -- agent-calls: queued calls expire, leased ones are requeued or expire, answered creates are settled
       (select min(case when state = 'queued' then expires_at else least(lease_until, expires_at) end) from agent_calls where state in ('queued', 'leased')),
       (select min(finished_at + interval '60 seconds') from agent_calls where verb = 'create' and state = 'done' and settled_at is null and error is null),
       (select min(next_at) from pending_ops),
       -- webhooks: pending deliveries
       (select min(greatest(coalesce(next_at, $1::timestamptz), coalesce(held_until, $1::timestamptz))) from webhook_deliveries where state = 'pending'),
       -- reap, recover, offboarding: environments' deadlines; one between states is in motion
       (select min(least(
          case when state = any($2::text[]) then idle_at end,
          ttl_at, escalate_at, lease_until, drift_check_at,
          (offboarding->>'next')::timestamptz,
          case when ready_wait is not null then $1::timestamptz end,
          case when state not in ('ready', 'paused', 'failed') then $1::timestamptz end
        )) from environments where state <> 'deleted'),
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
