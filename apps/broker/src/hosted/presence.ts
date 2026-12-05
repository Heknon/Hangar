import { createHash, timingSafeEqual } from "node:crypto";
import type { AgentSignals } from "../broker/agents.ts";
import type { S3JsonObject } from "./idle.ts";

/**
 * Adaptive polling's signals in the bucket (docs/operations/hosted.md, "Costs"): one small object per agent,
 * `<S3_PREFIX>islet/agents/<agentId>.json`, and one for the newest revocation, `.../agents/_revocations.json`.
 *
 * An agent polls every `idleSeconds` while nobody uses it. Such a poll is answered here, from the agent's object
 * (one S3 GET), without the broker or Postgres: "nothing for you, come back in idleSeconds". Every doubt sends the
 * poll to the database instead, where it is answered in full:
 * - no object, a credential that does not match its hash, or an agent forgotten (revoked);
 * - calls in flight (`working`: their leases are renewed there);
 * - a call queued since a poll last reached the database (`wakeAt` at or after `servedAt`, less a margin for
 *   instances' clocks), or the agent hot (`hotUntil`: someone queued a call in the last `hotSeconds`);
 * - no poll reached the database for `refreshMs` (50 minutes), and a tick ran against Postgres within the last 2
 *   minutes and after that poll (`databaseAwakeAt`): its last_seen_at and the queue are looked at then, while the
 *   database is up anyway, so idle agents' refreshes never wake it (a day at most without one);
 * - the gateway's revocations: a first poll (no cursor), a newest revocation unknown here or being saved
 *   (`pendingAt`), or newer than the gateway's cursor.
 * Such a poll writes only the agent's `seenAt` (conditional on the version it read, so it never undoes a wake), and
 * only once `heartbeatMs` has passed: the console's online state reads it (Agents#seen).
 */
export interface AgentPresenceRecord {
  v: 1;
  credentialHash?: string;
  seenAt?: string;
  wakeAt?: string;
  hotUntil?: string;
  servedAt?: string;
  forgotten?: boolean;
}

export interface AgentPresenceOptions {
  /** The object for `name` (an agent id, or `_revocations`). */
  object: (name: string) => S3JsonObject;
  idleSeconds: number;
  /** How old `seenAt` may get before an idle poll writes it again. */
  heartbeatMs?: number;
  /** The longest an agent's polls go without reaching the database. */
  refreshMs?: number;
  /** How long an instance trusts the newest revocation it read. */
  revocationsCacheMs?: number;
  now?: () => number;
}

/**
 * How long after a tick ran against Postgres an agent's hourly refresh may ride on it: Neon suspends 5 minutes after
 * the last statement, and the tick's time is read at most every 30 s (IdleGate.lastComputedAt).
 */
const AWAKE_MS = 2 * 60_000;

/** Margin for the clocks of the instances that wrote `wakeAt` and `servedAt`. */
const CLOCK_MARGIN_MS = 5000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const AGENT_ID = /^[a-z0-9-]{1,64}$/;

export function parseRecord(text: string): AgentPresenceRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || (raw as { v?: unknown }).v !== 1) return undefined;
  const r = raw as Record<string, unknown>;
  const out: AgentPresenceRecord = { v: 1 };
  if (r.credentialHash !== undefined) {
    if (typeof r.credentialHash !== "string" || !/^[0-9a-f]{64}$/.test(r.credentialHash)) return undefined;
    out.credentialHash = r.credentialHash;
  }
  for (const name of ["seenAt", "wakeAt", "hotUntil", "servedAt"] as const) {
    const value = r[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || !ISO.test(value) || Number.isNaN(Date.parse(value))) return undefined;
    out[name] = value;
  }
  if (r.forgotten === true) out.forgotten = true;
  return out;
}

/** A pending revocation mark this old was left by a request that ended (a function runs at most a minute). */
const PENDING_STALE_MS = 2 * 60_000;

function parseRevocations(text: string): { top?: number; pendingAt?: string } {
  try {
    const raw = JSON.parse(text) as { top?: unknown; pendingAt?: unknown };
    const top = Number(raw.top);
    const pendingAt = typeof raw.pendingAt === "string" && ISO.test(raw.pendingAt) ? raw.pendingAt : undefined;
    // Unreadable: treated as pending, so polls go to the database.
    return { ...(Number.isFinite(top) && raw.top !== undefined ? { top } : {}), ...(pendingAt ? { pendingAt } : raw.pendingAt !== undefined ? { pendingAt: new Date(0).toISOString() } : {}) };
  } catch {
    return { pendingAt: new Date(0).toISOString() };
  }
}

const later = (a: string | undefined, b: string | undefined): string | undefined => (!a ? b : !b ? a : Date.parse(a) >= Date.parse(b) ? a : b);

/** What an idle poll is answered with, when it is answered here. */
export interface IdleAnswer {
  calls: [];
  nextPollSeconds: number;
  revocations?: { items: []; cursor: string };
}

export class AgentPresence implements AgentSignals {
  readonly #o: AgentPresenceOptions;
  readonly #now: () => number;
  #revocations: { top: number; at: number } | undefined;

  constructor(options: AgentPresenceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  get heartbeatMs(): number {
    // Every fourth poll: a PUT costs more than ten GETs, and the offline window (the hosted profile's
    // offlineAfterSeconds, ten intervals) is longer than two heartbeats.
    return this.#o.heartbeatMs ?? Math.max(1000, this.#o.idleSeconds * 4000 - 5000);
  }

  get refreshMs(): number {
    // Under an hour, so the refresh rides on every hourly tick (a poll 50 to 60 minutes after the last one).
    return this.#o.refreshMs ?? 50 * 60_000;
  }

  async #read(agentId: string): Promise<{ record?: AgentPresenceRecord; etag?: string }> {
    const read = await this.#o.object(agentId).read();
    if (!read) return {};
    const record = parseRecord(read.text);
    return { ...(record ? { record } : {}), ...(read.etag ? { etag: read.etag } : {}) };
  }

  /** Read, change, write conditionally; a write that lost a race is tried again on what won. */
  async #merge(agentId: string, change: (record: AgentPresenceRecord) => AgentPresenceRecord | undefined): Promise<void> {
    if (!AGENT_ID.test(agentId)) throw new Error(`not an agent id: ${agentId}`);
    for (let attempt = 0; attempt < 5; attempt++) {
      const { record, etag } = await this.#read(agentId);
      const next = change(record ?? { v: 1 });
      if (!next) return;
      if (await this.#o.object(agentId).write(JSON.stringify(next), etag)) return;
    }
    throw new Error(`the signal of agent ${agentId} kept changing while it was written`);
  }

  /** A forgotten (revoked) agent stays forgotten: a registration or rotation that lost the race to it changes nothing. */
  registered(agentId: string, credentialHash: string): Promise<void> {
    return this.#merge(agentId, (r) => (r.forgotten || r.credentialHash === credentialHash ? undefined : { ...r, credentialHash }));
  }

  wake(agentId: string, hotUntil: string): Promise<void> {
    const at = new Date(this.#now()).toISOString();
    return this.#merge(agentId, (r) => ({ ...r, wakeAt: later(r.wakeAt, at)!, hotUntil: later(r.hotUntil, hotUntil)! }));
  }

  served(agentId: string, at: string, credentialHash?: string): Promise<void> {
    return this.#merge(agentId, (r) => {
      const servedAt = later(r.servedAt, at)!;
      const seenAt = later(r.seenAt, at)!;
      // The credential the poll authenticated with, unless the agent was revoked meanwhile: a registration whose
      // signal could not be written is mended by the next poll that reaches the database.
      const hash = r.forgotten ? r.credentialHash : (credentialHash ?? r.credentialHash);
      if (servedAt === r.servedAt && seenAt === r.seenAt && hash === r.credentialHash) return undefined;
      return { ...r, servedAt, seenAt, ...(hash ? { credentialHash: hash } : {}) };
    });
  }

  async state(agentId: string): Promise<{ hotUntil?: string; seenAt?: string } | undefined> {
    if (!AGENT_ID.test(agentId)) return undefined;
    const { record } = await this.#read(agentId);
    if (!record || record.forgotten) return undefined;
    return { ...(record.hotUntil ? { hotUntil: record.hotUntil } : {}), ...(record.seenAt ? { seenAt: record.seenAt } : {}) };
  }

  forget(agentId: string): Promise<void> {
    return this.#merge(agentId, (r) => {
      const { credentialHash: _, ...rest } = r;
      return { ...rest, forgotten: true };
    });
  }

  /** The newest revocation's object: `top`, and `pendingAt` while a revocation is being saved. */
  async #mergeRevocations(change: (current: { top?: number; pendingAt?: string }) => { top?: number; pendingAt?: string } | undefined): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const read = await this.#o.object("_revocations").read();
      const current = read ? parseRevocations(read.text) : {};
      const next = change(current);
      if (!next) return;
      if (await this.#o.object("_revocations").write(JSON.stringify({ v: 1, ...next }), read?.etag)) {
        this.#revocations = next.pendingAt || next.top === undefined ? undefined : { top: next.top, at: this.#now() };
        return;
      }
    }
    throw new Error("the newest revocation kept changing while it was written");
  }

  /**
   * A revocation is about to be saved: until it is, and its id written (`revoked`), idle polls that carry a
   * revocation cursor go to the database. Returns when it started, for `revoked`.
   */
  async revoking(): Promise<string> {
    const at = new Date(this.#now()).toISOString();
    await this.#mergeRevocations((r) => ({ ...r, pendingAt: later(r.pendingAt, at)! }));
    return at;
  }

  /**
   * The newest revocation's id, once saved. `startedAt` (from `revoking`) clears the pending mark unless another
   * revocation marked it later; a poll the database answers clears one left behind (`served` below).
   */
  async revoked(top: number, startedAt?: string): Promise<void> {
    await this.#mergeRevocations((r) => {
      const newest = Math.max(top, r.top ?? 0);
      const clear = r.pendingAt && startedAt && Date.parse(r.pendingAt) <= Date.parse(startedAt);
      const pendingAt = clear ? undefined : r.pendingAt;
      if (newest === r.top && pendingAt === r.pendingAt) return undefined;
      return { top: newest, ...(pendingAt ? { pendingAt } : {}) };
    });
  }

  /**
   * The newest revocation as a poll the database answered read it: written when it is newer, and a pending mark
   * older than PENDING_STALE_MS dropped (its revocation was saved and is in `top`, or was never saved: no request
   * runs that long).
   */
  async revocationsServed(top: number): Promise<void> {
    await this.#mergeRevocations((r) => {
      const newest = Math.max(top, r.top ?? 0);
      const stale = r.pendingAt && this.#now() - Date.parse(r.pendingAt) > PENDING_STALE_MS;
      const pendingAt = stale ? undefined : r.pendingAt;
      if (newest === r.top && pendingAt === r.pendingAt) return undefined;
      return { top: newest, ...(pendingAt ? { pendingAt } : {}) };
    });
  }

  /** The newest revocation's id, read at most every revocationsCacheMs; undefined when none was written or one is pending. */
  async #revocationTop(): Promise<number | undefined> {
    const cacheMs = this.#o.revocationsCacheMs ?? 10_000;
    if (this.#revocations && this.#now() - this.#revocations.at < cacheMs) return this.#revocations.top;
    const read = await this.#o.object("_revocations").read();
    if (!read) return undefined;
    const { top, pendingAt } = parseRevocations(read.text);
    if (top === undefined || pendingAt) return undefined;
    this.#revocations = { top, at: this.#now() };
    return top;
  }

  /**
   * The answer to an idle agent's poll, or undefined when the poll needs the database (any doubt: see above).
   * `credential` is the bearer credential the poll carried; `body` its JSON body.
   */
  async answerIdlePoll(credential: string | undefined, body: unknown, databaseAwakeAt?: () => Promise<string | undefined>): Promise<IdleAnswer | undefined> {
    if (!credential || !body || typeof body !== "object") return undefined;
    const poll = body as { agentId?: unknown; working?: unknown; revocations?: { after?: unknown } };
    if (typeof poll.agentId !== "string" || !AGENT_ID.test(poll.agentId)) return undefined;
    if (poll.working !== undefined && (!Array.isArray(poll.working) || poll.working.length)) return undefined;
    const { record, etag } = await this.#read(poll.agentId);
    if (!record?.credentialHash || record.forgotten) return undefined;
    const given = Buffer.from(createHash("sha256").update(credential).digest("hex"));
    const wanted = Buffer.from(record.credentialHash);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return undefined;
    const now = this.#now();
    if (record.hotUntil && Date.parse(record.hotUntil) > now) return undefined;
    if (!record.servedAt) return undefined;
    if (record.wakeAt && Date.parse(record.wakeAt) >= Date.parse(record.servedAt) - CLOCK_MARGIN_MS) return undefined;
    if (now - Date.parse(record.servedAt) > this.refreshMs) {
      // Due for its refresh: without a way to tell when the database is up, now; with one, only while it is (a tick
      // ran against it within AWAKE_MS, and after this agent's last refresh), so refreshes never wake it.
      const awake = databaseAwakeAt ? await databaseAwakeAt() : undefined;
      if (!databaseAwakeAt || (awake && Date.parse(awake) > Date.parse(record.servedAt) && now - Date.parse(awake) <= AWAKE_MS)) return undefined;
      // A day at most, whatever the marker says.
      if (now - Date.parse(record.servedAt) > 24 * 60 * 60_000) return undefined;
    }
    let revocations: IdleAnswer["revocations"];
    if (poll.revocations !== undefined) {
      const after = poll.revocations?.after;
      if (typeof after !== "string" || !/^[0-9]{1,18}$/.test(after)) return undefined;
      const top = await this.#revocationTop();
      if (top === undefined || Number(after) < top) return undefined;
      revocations = { items: [], cursor: after };
    }
    if (!record.seenAt || now - Date.parse(record.seenAt) >= this.heartbeatMs) {
      // Conditional on the version read: a wake written meanwhile wins, and this heartbeat is skipped.
      await this.#o.object(poll.agentId).write(JSON.stringify({ ...record, seenAt: new Date(now).toISOString() }), etag).catch(() => false);
    }
    return { calls: [], nextPollSeconds: this.#o.idleSeconds, ...(revocations ? { revocations } : {}) };
  }
}

/** Objects in memory, with versions (tests). */
export function memoryObjects(): { object: (name: string) => S3JsonObject; reads: number; writes: number; data: Map<string, { text: string; etag: string }>; failWrites: boolean } {
  let version = 0;
  const state = {
    reads: 0,
    writes: 0,
    failWrites: false,
    data: new Map<string, { text: string; etag: string }>(),
    object: (name: string): S3JsonObject => ({
      async read() {
        state.reads++;
        const found = state.data.get(name);
        return found ? { ...found } : undefined;
      },
      async write(body, etag) {
        state.writes++;
        if (state.failWrites) throw new Error("writes refused");
        const found = state.data.get(name);
        if (etag ? found?.etag !== etag : found) return false;
        state.data.set(name, { text: body, etag: `"${++version}"` });
        return true;
      },
    }),
  };
  return state;
}
