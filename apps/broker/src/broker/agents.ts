import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import {
  AGENT_CREDENTIAL_PREFIX,
  AGENT_ENROLLMENT_PREFIX,
  AgentCallResult,
  AgentControlRequest,
  AgentControlResponse,
  AgentEnrollmentRequest,
  AgentEnrollRequest,
  AgentPollRequest,
  AgentRegisterRequest,
  agentProviderView,
  IsletError,
  Verbs,
  type AgentCall,
  type AgentControlRequestInput,
  type AgentControlVerb,
  type AgentEnrolled,
  type AgentEnrollment,
  type AgentProviderView,
  type AgentRegistered,
  type AgentSnapshotStore,
  type AgentView,
  type Capabilities,
  type EnvironmentAgent,
  type Verb,
} from "@islet/protocol";
import { parseOrThrow } from "@islet/core";
import type { CallOptions, ProviderClient } from "@islet/provider-kit";
import { addSecrets, redactSecrets, type Logger } from "@islet/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { Db } from "./db.ts";
import { GATEWAY_TOKEN_PREFIX } from "./gateways.ts";
import { adoptingCall, inlineRemaining, Pending } from "./pending.ts";
import { sha256Hex } from "./secretbox.ts";
import type { SnapshotStore } from "./snapshot-store.ts";
import type { ProviderRow, Store } from "./store.ts";

/** The provider kind an agent's providers are stored as: rows the agent registers, never the API. */
export const AGENT_KIND = "agent";


/**
 * Verbs that change something, and `status`: a repeat of the same one attaches to the call already made (`dedupe`)
 * rather than make a second.
 */
function dedupeOf(verb: string, request: Record<string, unknown>): string | undefined {
  const s = (key: string) => (typeof request[key] === "string" ? (request[key] as string) : "");
  switch (verb) {
    case "create":
      return s("requestId") ? `create:${s("requestId")}` : undefined;
    case "delete":
      return `delete:${s("envId")}:${request.keepDisk ? "keep" : ""}`;
    case "pause":
      return `pause:${s("envId")}:${s("level")}`;
    case "resume":
      return `resume:${s("envId")}`;
    case "status":
      return s("envId") ? `status:${s("envId")}` : undefined;
    case "snapshotCreate":
      return `snapshotCreate:${s("snapshotId")}`;
    case "snapshotDelete":
      return `snapshotDelete:${s("handle")}`;
    case "snapshotRestore":
      return `snapshotRestore:${s("envId")}:${s("handle")}`;
    case "snapshots.delete":
      return `snapshots.delete:${s("key")}`;
    case "snapshots.copy":
      return `snapshots.copy:${s("to")}`;
    default:
      return undefined;
  }
}

/** Verbs that move an environment from one state to another: a later one voids earlier answers nobody took. */
const LIFECYCLE_VERBS = ["create", "delete", "pause", "resume", "snapshotRestore"];

/** How old a finished `status` answer a repeat may still take, in seconds: it says how things were, not how they are. */
const STATUS_ATTACH_SECONDS = 10;

/**
 * Background work (a job's pass) runs here: a call to an agent waits briefly, then stays queued for the next
 * pass rather than holding the tick, and an offline agent's call is queued (with a TTL) rather than refused.
 */
const backgroundScope = new AsyncLocalStorage<boolean>();
export const inBackground = <T>(fn: () => Promise<T>): Promise<T> => backgroundScope.run(true, fn);
export const isBackground = (): boolean => backgroundScope.getStore() === true;

export interface AgentRow {
  id: string;
  owner: string;
  name: string;
  createdBy: string;
  createdAt: string;
  lastSeenAt: string | undefined;
  version: string | undefined;
  gatewayId: string | undefined;
  providers: AgentProviderView[];
  revokedAt: string | undefined;
  /** Its snapshot store, when it keeps light snapshots (agent.yaml `snapshots`): where environments reach it, and the store. */
  snapshots: { url: string; store: AgentSnapshotStore } | undefined;
  /** sha256 of its credential. */
  credentialHash: string | undefined;
}

/**
 * Adaptive polling's signals, outside the database (the hosted profile keeps one small object per agent in its
 * bucket, hosted/presence.ts): an idle agent's poll is answered from them, so the database is not touched while
 * nobody uses the agent. Every method may throw; the caller logs it and the next poll that reaches the database
 * writes again.
 */
export interface AgentSignals {
  /** The agent's credential (its hash): idle polls carrying it are answered from the signal. */
  registered(agentId: string, credentialHash: string): Promise<void>;
  /** A call was queued for the agent: its next poll reaches the database, and it is hot until `hotUntil`. */
  wake(agentId: string, hotUntil: string): Promise<void>;
  /**
   * A poll the database answered, started at `at`: calls queued before then are served. `credentialHash`: the
   * credential the poll carried, so a registration whose signal was lost heals here.
   */
  served(agentId: string, at: string, credentialHash?: string): Promise<void>;
  /** Until when it is hot, and when it last polled (polls answered from the signal update only this). */
  state(agentId: string): Promise<{ hotUntil?: string; seenAt?: string } | undefined>;
  /** Revoked: its polls reach the database again, which refuses them. */
  forget(agentId: string): Promise<void>;
  /** A revocation is about to be saved: idle polls go to the database until `revoked`. Returns its start. */
  revoking(): Promise<string>;
  /** The newest revocation's id, once saved: an idle poll whose gateway has read up to it learns nothing new. */
  revoked(top: number, startedAt?: string): Promise<void>;
  /** The newest revocation's id as a poll the database answered read it; clears a pending mark left behind. */
  revocationsServed(top: number): Promise<void>;
}

const iso = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());

const agentFrom = (r: Record<string, unknown>): AgentRow => ({
  id: String(r.id),
  owner: String(r.owner),
  name: String(r.name),
  createdBy: String(r.created_by),
  createdAt: iso(r.created_at)!,
  lastSeenAt: iso(r.last_seen_at),
  version: (r.version as string | null) ?? undefined,
  gatewayId: (r.gateway_id as string | null) ?? undefined,
  providers: (typeof r.providers === "string" ? JSON.parse(r.providers) : r.providers) as AgentProviderView[],
  revokedAt: iso(r.revoked_at),
  snapshots: ((typeof r.snapshots === "string" ? JSON.parse(r.snapshots) : r.snapshots) ?? undefined) as AgentRow["snapshots"],
  credentialHash: (r.credential_hash as string | null) ?? undefined,
});

export interface AgentsOptions {
  store: Store;
  config: {
    pollWaitSeconds: number;
    pollIntervalMs: number;
    offlineAfterSeconds: number;
    callTtlSeconds: number;
    leaseSeconds: number;
    keepCallsHours: number;
    enrollMinutes: number;
    backgroundWaitSeconds: number;
    attachWindowSeconds: number;
    pollIdleSeconds?: number | undefined;
    hotSeconds?: number;
  };
  /** Adaptive polling's signals (the hosted profile's bucket), with `pollIdleSeconds`. */
  signals?: AgentSignals;
  publicUrl: string;
  audited: Audited;
  now: () => number;
  logger: Logger;
  /** Each call's verb, its outcome and how long it took, from queueing to answer (metrics). */
  onCall?: (verb: string, seconds: number, outcome: string) => void;
  /** Lets a test wait less than the real interval. */
  sleep?: (ms: number) => Promise<void>;
  /** The names of the control plane's own providers (broker.yaml): an agent's provider may not take one. */
  sharedProviders?: () => string[];
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Agents (docs/agent.md): enrollment, credentials, the providers they register and the queue of calls they run.
 * Every piece of state is a row, and nothing waits on anything in this process: a call is a row any broker can
 * insert, an agent's poll to any broker can take it, its result posted to any broker finishes it, and whoever
 * waits for it reads the row. So the control plane can be many short-lived instances (serverless functions).
 */
export class Agents {
  readonly #o: AgentsOptions;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: AgentsOptions) {
    this.#o = options;
    this.#sleep = options.sleep ?? sleepFor;
  }

  get #db(): Db {
    return this.#o.store.db;
  }

  #unseal(value: unknown): string {
    const plain = this.#o.store.unseal(String(value));
    if (plain === undefined) throw new IsletError("internal", "an agent call could not be decrypted with this broker's key");
    return plain;
  }

  /** Adaptive polling: idle polls answered at once, and without the database when there are signals. */
  get #adaptive(): boolean {
    return !!this.#o.config.pollIdleSeconds;
  }

  get settings(): AgentsOptions["config"] {
    return this.#o.config;
  }

  /** Logs a signal that could not be written: it costs latency (the agent waits for its next full poll), never a call. */
  async #signal(what: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.#o.logger.warn("An agent signal could not be written; the agent sees the change on a later poll", { step: what, error });
    }
  }

  /** The row with its last poll from the signals too: polls answered without the database leave last_seen_at behind. */
  async #seen(row: AgentRow): Promise<AgentRow> {
    if (!this.#o.signals || row.revokedAt) return row;
    const seenAt = await this.#o.signals.state(row.id).then((state) => state?.seenAt, () => undefined);
    return seenAt && (!row.lastSeenAt || Date.parse(seenAt) > Date.parse(row.lastSeenAt)) ? { ...row, lastSeenAt: seenAt } : row;
  }

  /** Adaptive polling: whether the agent is hot (someone is using it) at `now`. */
  async #hot(agentId: string): Promise<boolean> {
    const state = await this.#o.signals?.state(agentId).catch(() => undefined);
    return !!state?.hotUntil && Date.parse(state.hotUntil) > this.#o.now();
  }

  /** The newest revocation, as a poll that reached the database answered it (Broker.revocationsServed). */
  async revocationsServed(top: number): Promise<void> {
    const signals = this.#o.signals;
    if (signals && this.#adaptive) await this.#signal("revocations", () => signals.revocationsServed(top));
  }

  /** A signal the request cannot do without: tried twice, then the request fails, retryable. */
  async #required(what: string, write: () => Promise<void>): Promise<void> {
    try {
      await write().catch(() => write());
    } catch (error) {
      this.#o.logger.warn("An agent signal could not be written, so the request was refused", { step: what, error });
      throw new IsletError("backend_unavailable", `the control plane could not write the agent's signal to its bucket (${what}); nothing was changed, try again`, { retryable: true });
    }
  }

  /**
   * Before a call is queued or made claimable again for `agentId`: with adaptive polling, its next poll then comes to
   * the database and finds it. Written before the database commits the call, and a write S3 refuses (tried twice)
   * fails the request, so no call is ever queued that the agent's idle polls would not see. A wake with no call
   * after it costs one poll at the database.
   */
  async #wake(agentId: string): Promise<void> {
    const signals = this.#o.signals;
    if (!signals || !this.#o.config.pollIdleSeconds) return;
    const hotUntil = new Date(this.#o.now() + (this.#o.config.hotSeconds ?? 120) * 1000).toISOString();
    await this.#required("wake", () => signals.wake(agentId, hotUntil));
  }

  #online(row: Pick<AgentRow, "lastSeenAt" | "revokedAt">): boolean {
    return !row.revokedAt && !!row.lastSeenAt && this.#o.now() - Date.parse(row.lastSeenAt) <= this.#o.config.offlineAfterSeconds * 1000;
  }

  // Enrollment and credentials

  async createEnrollment(user: Principal, body: unknown): Promise<AgentEnrollment> {
    const request = parseOrThrow(AgentEnrollmentRequest, body ?? {}, "enrollment");
    return this.#o.audited(user.id, "agents.enroll", async () => {
      const token = `${AGENT_ENROLLMENT_PREFIX}${randomBytes(32).toString("base64url")}`;
      addSecrets([token]);
      const expiresAt = new Date(this.#o.now() + (request.minutes ?? this.#o.config.enrollMinutes) * 60_000).toISOString();
      await this.#db.query("insert into agent_enrollments (token_hash, owner, created_by, expires_at) values ($1, $2, $3, $4)", [sha256Hex(token), user.id, user.id, expiresAt]);
      const url = this.#o.publicUrl.replace(/\/$/, "");
      return { token, expiresAt, owner: user.id, command: `islet agent start --control-plane ${url} --enroll ${token}` };
    });
  }

  /** The enrollment token, once and before it expires, for a credential of an agent bound to its owner. */
  async enroll(body: unknown): Promise<AgentEnrolled> {
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token !== "string" || !token.startsWith(AGENT_ENROLLMENT_PREFIX)) throw new IsletError("unauthorized", "an agent enrolls with the isle_ token islet agent enroll printed");
    const request = parseOrThrow(AgentEnrollRequest, body, "enroll");
    addSecrets([request.token]);
    const id = `ag-${randomBytes(6).toString("hex")}`;
    const credential = `${AGENT_CREDENTIAL_PREFIX}${randomBytes(32).toString("base64url")}`;
    addSecrets([credential]);
    const at = new Date(this.#o.now()).toISOString();
    // One statement takes the token: two agents enrolling with the same one cannot both have it.
    const { rows } = await this.#db.query<{ owner: string; created_by: string }>(
      "update agent_enrollments set used_at = $2, agent_id = $3 where token_hash = $1 and used_at is null and expires_at > $2 returning owner, created_by",
      [sha256Hex(request.token), at, id],
    );
    const taken = rows[0];
    if (!taken) throw new IsletError("unauthorized", "this enrollment token is unknown, used or expired: make a new one with islet agent enroll (or the console's Agents page)");
    await this.#db.query("insert into agents (id, owner, name, credential_hash, created_by, created_at, version) values ($1, $2, $3, $4, $5, $6, $7)", [
      id,
      taken.owner,
      request.name,
      sha256Hex(credential),
      taken.created_by,
      at,
      request.version ?? null,
    ]);
    return this.#o.audited(taken.created_by, `agents.enrolled:${id}`, async () => ({ agentId: id, owner: taken.owner, credential }));
  }

  /** The agent an `isla_` bearer credential belongs to; a revoked one is refused. */
  async authenticate(authorization: string | undefined): Promise<AgentRow> {
    const credential = /^Bearer\s+(isla_\S+)$/i.exec(authorization ?? "")?.[1];
    if (credential) addSecrets([credential]);
    const raw = credential ? (await this.#db.query("select * from agents where credential_hash = $1", [sha256Hex(credential)])).rows[0] : undefined;
    if (!raw) throw new IsletError("unauthorized", "invalid agent credential");
    const row = agentFrom(raw);
    if (row.revokedAt) throw new IsletError("unauthorized", `agent ${row.id} was revoked; enroll it again with a new token`);
    return row;
  }

  async rotate(agent: AgentRow): Promise<{ credential: string }> {
    const credential = `${AGENT_CREDENTIAL_PREFIX}${randomBytes(32).toString("base64url")}`;
    addSecrets([credential]);
    // The new credential's hash goes to the agent's signal first: until the database has it too, polls with the new
    // credential go to the database, the safe side. A write S3 refuses fails the rotation.
    const signals = this.#o.signals;
    if (this.#adaptive && signals) await this.#required("rotate", () => signals.registered(agent.id, sha256Hex(credential)));
    await this.#db.query("update agents set credential_hash = $2 where id = $1 and revoked_at is null", [agent.id, sha256Hex(credential)]);
    return this.#o.audited(agent.createdBy, `agents.rotate:${agent.id}`, async () => ({ credential }), () => agent.owner);
  }

  // Registration

  /**
   * The agent's providers and gateway, at every start. Each provider becomes a provider row of kind `agent` under
   * its owner, carrying only what the agent said about it (its capabilities); no credential is ever sent. A name
   * one of the owner's other providers has (another agent's, or one defined in Islet) is refused, naming it.
   */
  async register(agent: AgentRow, body: unknown): Promise<AgentRegistered> {
    const request = parseOrThrow(AgentRegisterRequest, body, "register");
    const store = this.#o.store;
    const names = new Set<string>();
    for (const provider of request.providers) {
      if (names.has(provider.name)) throw new IsletError("invalid_spec", `provider ${provider.name} is listed twice`, { path: "providers" });
      names.add(provider.name);
      // The control plane's own provider of that name would be hidden behind it for its owner: refused.
      if (this.#o.sharedProviders?.().includes(provider.name)) throw new IsletError("conflict", `provider ${provider.name} is the name of one of this control plane's own providers: give this agent's provider another name in its agent.yaml`, { path: `providers.${provider.name}` });
      const existing = await store.getProvider(agent.owner, provider.name);
      if (existing && existing.kind !== AGENT_KIND) throw new IsletError("conflict", `you already have a provider named ${provider.name}, defined in Islet (${existing.kind}): rename this agent's provider in its agent.yaml, or delete that one first`, { path: `providers.${provider.name}` });
      const other = existing?.settings.agent;
      if (typeof other === "string" && other !== agent.id) {
        const owning = await this.#get(other);
        if (owning && !owning.revokedAt) throw new IsletError("conflict", `provider ${provider.name} is already registered by your agent ${owning.name} (${owning.id}): give this agent's provider another name in its agent.yaml, or revoke that agent (islet agent revoke ${owning.id})`, { path: `providers.${provider.name}` });
      }
    }

    // The gateway: one per agent, owned by its owner, trusted because the agent's credential registered it (the
    // control plane never dials an agent, so there is no round trip to check).
    let gatewayId = agent.gatewayId;
    let gatewayToken: string | undefined;
    const at = new Date(this.#o.now()).toISOString();
    if (request.gateway) {
      const url = request.gateway.url.replace(/\/$/, "");
      const existing = gatewayId ? await store.getGateway(gatewayId) : undefined;
      if (!existing || request.newGatewayToken) {
        gatewayToken = `${GATEWAY_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
        addSecrets([gatewayToken]);
      }
      if (!existing) {
        gatewayId = `gw-${randomBytes(6).toString("hex")}`;
        await store.insertGateway({ id: gatewayId, owner: agent.owner, url, hostSuffix: request.gateway.hostSuffix, tokenHash: sha256Hex(gatewayToken!), createdBy: agent.createdBy });
      } else {
        await this.#db.query("update gateways set url = $2, host_suffix = $3, token_hash = coalesce($4, token_hash) where id = $1", [existing.id, url, request.gateway.hostSuffix ?? null, gatewayToken ? sha256Hex(gatewayToken) : null]);
      }
      await store.setGatewayCheck(gatewayId!, at, undefined);
    } else if (gatewayId) {
      await store.detachGateway(gatewayId);
      await store.deleteGateway(gatewayId);
      gatewayId = undefined;
    }

    for (const provider of request.providers) {
      const settings = { agent: agent.id, capabilities: provider.capabilities, ...(gatewayId ? { gateway: gatewayId } : {}) };
      const existing = await store.getProvider(agent.owner, provider.name);
      const row = { owner: agent.owner, name: provider.name, kind: AGENT_KIND, description: `on agent ${agent.name}`, settings, auth: {} };
      if (existing) await store.updateProvider(row);
      else await store.insertProvider(row);
    }
    const views = request.providers.map((p) => agentProviderView(p.name, p.capabilities as Capabilities));
    const snapshots = request.snapshots ? { url: request.snapshots.url.replace(/\/$/, ""), store: request.snapshots.store } : null;
    await this.#db.query("update agents set version = $2, providers = $3, gateway_id = $4, last_seen_at = $5, snapshots = $6 where id = $1", [agent.id, request.version, JSON.stringify(views), gatewayId ?? null, at, snapshots && JSON.stringify(snapshots)]);
    return this.#o.audited(agent.createdBy, `agents.register:${agent.id}`, async () => ({
      agentId: agent.id,
      owner: agent.owner,
      ...(gatewayId ? { gatewayId } : {}),
      ...(gatewayToken ? { gatewayToken } : {}),
      pollWaitSeconds: this.#o.config.pollWaitSeconds,
      pollRevocations: true,
      ...(this.#adaptive ? { pollIdleSeconds: this.#o.config.pollIdleSeconds! } : {}),
    }), () => agent.owner).then(async (registered) => {
      const signals = this.#o.signals;
      if (this.#adaptive && signals && agent.credentialHash) await this.#signal("registered", () => signals.registered(agent.id, agent.credentialHash!));
      return registered;
    });
  }

  // The queue: the agent's side

  /**
   * Waits up to `waitSeconds` (at most `pollWaitSeconds`) for calls, looking again every `pollIntervalMs`: the empty
   * look is one indexed lookup. Calls in `working` keep their leases. A lease that lapsed (the agent died holding it)
   * goes back to the queue first.
   */
  async poll(agent: AgentRow, body: unknown, signal?: AbortSignal): Promise<{ calls: AgentCall[]; nextPollSeconds?: number }> {
    const request = parseOrThrow(AgentPollRequest, body ?? {}, "poll");
    const at = () => new Date(this.#o.now()).toISOString();
    const startedAt = at();
    // Adaptive polling: a poll is held only while the agent is hot (someone is using it); otherwise it is answered
    // at once, and the agent comes back after pollIdleSeconds.
    const hot = this.#adaptive ? await this.#hot(agent.id) : true;
    const asked = Math.min(request.waitSeconds ?? this.#o.config.pollWaitSeconds, this.#o.config.pollWaitSeconds);
    const wait = (hot ? asked : 0) * 1000;
    const deadline = this.#o.now() + wait;
    const lease = this.#o.config.leaseSeconds;
    const next = this.#adaptive ? { nextPollSeconds: hot ? 0 : this.#o.config.pollIdleSeconds! } : {};
    const signals = this.#o.signals;
    if (this.#adaptive && signals) await this.#signal("served", () => signals.served(agent.id, startedAt, agent.credentialHash));
    await this.#db.query("update agents set last_seen_at = $2 where id = $1", [agent.id, startedAt]);
    if (request.working.length) {
      await this.#db.query(`update agent_calls set lease_until = $3::timestamptz + make_interval(secs => $4::double precision) where agent_id = $1 and id = any($2) and state = 'leased'`, [agent.id, request.working, at(), lease]);
    }
    // A lapsed lease is claimable again: woken first (#wake), like every call made claimable.
    const lapsedAt = at();
    if ((await this.#db.query("select 1 from agent_calls where agent_id = $1 and state = 'leased' and lease_until < $2 limit 1", [agent.id, lapsedAt])).rows.length) {
      await this.#wake(agent.id);
      await this.#db.query(`update agent_calls set state = 'queued', lease_until = null where agent_id = $1 and state = 'leased' and lease_until < $2`, [agent.id, lapsedAt]);
    }
    for (;;) {
      const claimed = await this.#claim(agent.id, request.max, at(), lease);
      if (claimed.length || this.#o.now() >= deadline || signal?.aborted) {
        if (claimed.length) await this.#db.query("update agents set last_seen_at = $2 where id = $1", [agent.id, at()]);
        return { calls: claimed, ...next };
      }
      await this.#sleep(Math.min(this.#o.config.pollIntervalMs, Math.max(0, deadline - this.#o.now())));
    }
  }

  async #claim(agentId: string, max: number, at: string, leaseSeconds: number): Promise<AgentCall[]> {
    // The common case, nothing waiting, is this one lookup on the partial index.
    const waiting = await this.#db.query<{ id: string }>("select id from agent_calls where agent_id = $1 and state = 'queued' order by created_at limit $2", [agentId, max]);
    if (!waiting.rows.length) return [];
    const { rows } = await this.#db.query(
      `update agent_calls set state = 'leased', attempts = attempts + 1, lease_until = $3::timestamptz + make_interval(secs => $4::double precision)
       where agent_id = $1 and id = any($2) and state = 'queued' and expires_at > $3 returning id, provider, verb, request, lease_until, attempts`,
      [agentId, waiting.rows.map((r) => r.id), at, leaseSeconds],
    );
    return rows.map((r) => ({
      id: String(r.id),
      provider: String(r.provider),
      verb: String(r.verb),
      request: JSON.parse(this.#unseal(r.request)) as Record<string, unknown>,
      leaseUntil: iso(r.lease_until)!,
      attempt: Number(r.attempts),
    }));
  }

  /** The agent's answer to call `id`. The first answer wins; a repeat (a retry after a lost response) is accepted and changes nothing. */
  async result(agent: AgentRow, id: string, body: unknown): Promise<{ accepted: boolean }> {
    const result = parseOrThrow(AgentCallResult, body, "result");
    const at = new Date(this.#o.now()).toISOString();
    const sealed = "response" in result ? this.#o.store.seal(JSON.stringify(result.response ?? null)) : null;
    if ("error" in result) result.error = { ...result.error, message: await this.#redactWithCall(agent.id, id, result.error.message) };
    const { rows } = await this.#db.query(
      `update agent_calls set state = 'done', result = $3, error = $4, finished_at = $5, lease_until = null
       where id = $1 and agent_id = $2 and state in ('queued', 'leased') returning verb, created_at`,
      [id, agent.id, sealed, "error" in result ? JSON.stringify(result.error) : null, at],
    );
    await this.#db.query("update agents set last_seen_at = $2 where id = $1", [agent.id, at]);
    if (!rows.length) {
      const known = (await this.#db.query<{ state: string; dedupe: string | null }>("select state, dedupe from agent_calls where id = $1 and agent_id = $2", [id, agent.id])).rows[0];
      if (!known) throw new IsletError("not_found", `no call ${id} for this agent`);
      if (known.state !== "expired") return { accepted: false };
      // It ran after all (its lease lapsed while the agent was cut off): what it did is recorded. A repeat may take
      // it unless one was queued meanwhile, and a create's answer is settled like any other (#settleCreates).
      const live = known.dedupe ? (await this.#db.query("select 1 from agent_calls where agent_id = $1 and dedupe = $2 and id <> $3 and consumed_at is null and state <> 'expired'", [agent.id, known.dedupe, id])).rows.length > 0 : false;
      const late = await this.#db.query(
        `update agent_calls set state = 'done', result = $3, error = $4, finished_at = $5, consumed_at = $6 where id = $1 and agent_id = $2 and state = 'expired' returning id`,
        [id, agent.id, sealed, "error" in result ? JSON.stringify(result.error) : null, at, live ? at : null],
      );
      return { accepted: late.rows.length > 0 };
    }
    const row = rows[0]!;
    this.#o.onCall?.(String(row.verb), (this.#o.now() - Date.parse(iso(row.created_at)!)) / 1000, "error" in result ? result.error.code : "ok");
    return { accepted: true };
  }

  /**
   * An agent's error text, without the secrets its call carried (the environment's secrets and credential): the
   * provider's error may repeat them, and the broker stores, logs and returns this text. In-process providers get
   * the same from provider-kit's dispatch.
   */
  async #redactWithCall(agentId: string, id: string, message: string): Promise<string> {
    const row = (await this.#db.query("select request from agent_calls where id = $1 and agent_id = $2", [id, agentId])).rows[0];
    if (!row) return redactSecrets(message);
    const request = JSON.parse(this.#unseal(row.request)) as { secrets?: Record<string, unknown>; islet?: { token?: unknown }; token?: unknown };
    const secrets = [...Object.values(request.secrets ?? {}), request.islet?.token, request.token].filter((value): value is string => typeof value === "string");
    return redactSecrets(message, secrets);
  }

  // The queue: the broker's side

  /**
   * Runs `verb` on `agentId`'s provider `provider` and returns its answer. A call that changes something has a
   * dedupe key: a repeat (a retried create, the next pass of a job) takes the queued or recently finished call's
   * answer instead of calling again. Offline agent: a user's call fails at once; background work's call stays
   * queued (its TTL), and the job tries again on its next pass. Waiting is reading the row, so the answer may be
   * posted to any broker.
   */
  async call(agentId: string, provider: string, verb: string, request: Record<string, unknown>, options: { signal?: AbortSignal | undefined; timeoutMs?: number; dedupe?: string | undefined } = {}): Promise<unknown> {
    const agent = await this.#get(agentId);
    if (!agent || agent.revokedAt) throw new IsletError("backend_unavailable", `the agent that ran provider ${provider} was revoked; enroll an agent again and start it with that provider`);
    const background = isBackground();
    const online = this.#online(agent);
    const dedupe = options.dedupe ?? dedupeOf(verb, request);
    const envId = typeof request.envId === "string" ? request.envId : undefined;
    const at = () => new Date(this.#o.now()).toISOString();
    const started = this.#o.now();
    // What only reads (a status) is not queued for an agent that is away: by the time it is back the answer
    // would be stale, and every pass of a job would queue another. The job asks again once it is back.
    if (!online && (verb === "status" || !dedupe)) throw this.#offline(agent);
    let id: string | undefined;
    if (dedupe) {
      // A later, different operation on the same environment (a resume after a pause) voids the answers nobody
      // took: a repeat of the earlier one is a new operation by now, never the old answer.
      if (envId && LIFECYCLE_VERBS.includes(verb)) {
        await this.#db.query(
          `update agent_calls set consumed_at = $4 where agent_id = $1 and env_id = $2 and dedupe <> $3 and consumed_at is null and state = 'done' and verb = any($5)`,
          [agentId, envId, dedupe, at(), LIFECYCLE_VERBS],
        );
      }
      // A finished call too old to attach to is let go, so the unique index takes a new one.
      await this.#db.query(
        `update agent_calls set consumed_at = $3 where agent_id = $1 and dedupe = $2 and consumed_at is null and state = 'done' and finished_at < $3::timestamptz - make_interval(secs => $4::double precision)`,
        [agentId, dedupe, at(), verb === "status" ? STATUS_ATTACH_SECONDS : this.#o.config.attachWindowSeconds],
      );
      id = (await this.#db.query<{ id: string }>("select id from agent_calls where agent_id = $1 and dedupe = $2 and consumed_at is null and state <> 'expired'", [agentId, dedupe])).rows[0]?.id;
    }
    // Finishing a pending operation (Broker.adoptPending): its own call's answer or nothing, never a new call.
    const adopting = adoptingCall();
    if (adopting && adopting.verb === verb && id !== adopting.callId) {
      throw new IsletError("conflict", `the ${verb} this finished was superseded by another operation on the environment`, { retryable: false });
    }
    if (!id) {
      if (!online && !background) throw this.#offline(agent);
      id = `call-${randomBytes(9).toString("base64url")}`;
      const ttl = background ? this.#o.config.callTtlSeconds : Math.max(60, Math.ceil((options.timeoutMs ?? 10 * 60_000) / 1000));
      await this.#wake(agentId);
      const inserted = await this.#db.query(
        `insert into agent_calls (id, agent_id, owner, provider, verb, dedupe, background, request, state, created_at, expires_at, env_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', $9, $9::timestamptz + make_interval(secs => $10::double precision), $11)
         on conflict do nothing returning id`,
        [id, agentId, agent.owner, provider, verb, dedupe ?? null, background, this.#o.store.seal(JSON.stringify(request)), at(), ttl, envId ?? null],
      );
      // Another broker queued the same operation meanwhile: wait for that one.
      if (!inserted.rows.length) id = (await this.#db.query<{ id: string }>("select id from agent_calls where agent_id = $1 and dedupe = $2 and consumed_at is null and state <> 'expired'", [agentId, dedupe])).rows[0]?.id;
      if (!id) throw new IsletError("conflict", "the same call was queued and finished meanwhile; try again", { retryable: true });
    }
    // Background work never waits on an agent that is away: the call stays queued (its TTL) for the next pass, and
    // nothing the job holds meanwhile (an environment's lifecycle lease) keeps a user's request waiting.
    // (The job finishing a pending operation takes an answer already given, from an agent that may be away by now.)
    if (background && !online && !(adopting && adopting.callId === id)) throw this.#offline(agent);
    const limit = background ? this.#o.config.backgroundWaitSeconds * 1000 : (options.timeoutMs ?? 10 * 60_000);
    const deadline = started + limit;
    // A request bounded below its platform's limit (the hosted profile): a lifecycle call still running past the
    // bound is answered as pending, the call left to run; the caller asks again, or the job finishes it.
    const inline = !background && LIFECYCLE_VERBS.includes(verb) ? inlineRemaining() : undefined;
    const pendingAt = inline === undefined ? undefined : this.#o.now() + inline;
    for (let checks = 0; ; checks++) {
      const raw = (await this.#db.query("select state, result, error, expires_at from agent_calls where id = $1", [id])).rows[0];
      if (!raw) throw new IsletError("backend_unavailable", `call ${id} to the agent was purged before it was answered`);
      if (raw.state === "done") {
        // Taken unless the orphan pass claimed it first (#settleCreates): then the environment it made is being
        // deleted, and its id is never handed out. (Another waiter for the same call may have taken it: that is fine.)
        const took = await this.#db.query("update agent_calls set consumed_at = $2 where id = $1 and consumed_at is null and settled_at is null returning id", [id, at()]);
        if (!took.rows.length && verb === "create") {
          const settled = (await this.#db.query("select settled_at, consumed_at from agent_calls where id = $1", [id])).rows[0];
          if (settled?.settled_at && String(settled.settled_at) === String(settled.consumed_at)) throw new IsletError("conflict", "the environment that create made was not recorded in time, so it is being deleted; send the request again to create a new one", { retryable: true });
        }
        if (raw.error) {
          const error = (typeof raw.error === "string" ? JSON.parse(raw.error) : raw.error) as { code: string; message: string; retryable?: boolean };
          throw IsletError.from({ code: error.code as never, message: error.message, retryable: error.retryable ?? false });
        }
        return JSON.parse(this.#unseal(raw.result)) as unknown;
      }
      if (raw.state === "expired") throw new IsletError("backend_unavailable", `agent ${agent.name} did not run the call in time, so it expired; ${this.#startHint(agent)}`);
      if (pendingAt !== undefined && this.#o.now() >= pendingAt && this.#online((await this.#get(agentId)) ?? agent)) {
        throw new Pending(id, `agent ${agent.name} is still running ${verb === "create" ? "the create" : verb}`);
      }
      if (options.signal?.aborted || this.#o.now() >= deadline) {
        if (background) throw new IsletError("backend_unavailable", `queued for agent ${agent.name}; the next pass takes its answer`, { retryable: true });
        // A user's call nobody took is dropped rather than run later by surprise; one under way is left to finish.
        await this.#db.query("update agent_calls set state = 'expired', finished_at = $2 where id = $1 and state = 'queued'", [id, at()]);
        throw new IsletError("backend_unavailable", `agent ${agent.name} did not answer within ${Math.round(limit / 1000)} s`);
      }
      // A user's call waits on an agent that is there: one that stopped polling fails the call rather than hang.
      if (!background && raw.state === "queued" && checks % 5 === 4) {
        const fresh = await this.#get(agentId);
        if (!fresh || !this.#online(fresh)) {
          await this.#db.query("update agent_calls set state = 'expired', finished_at = $2 where id = $1 and state = 'queued'", [id, at()]);
          throw this.#offline(fresh ?? agent);
        }
      }
      await this.#sleep(Math.min(this.#o.config.pollIntervalMs, Math.max(0, Math.min(deadline, pendingAt ?? deadline) - this.#o.now())));
    }
  }

  /** A control call (`control.run`, `control.context`) the caller waits for: the agent's bounded answer. */
  async control(agentId: string, provider: string, verb: AgentControlVerb, request: AgentControlRequestInput, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<AgentControlResponse> {
    const answer = await this.call(agentId, provider, verb, AgentControlRequest.parse(request) as unknown as Record<string, unknown>, options);
    const parsed = AgentControlResponse.safeParse(answer);
    if (!parsed.success) throw new IsletError("internal", `the agent returned an invalid ${verb} answer: ${parsed.error.message}`);
    return parsed.data;
  }

  /** Queues a call nobody waits for (a rename pushed to a running environment): the agent runs it when it next polls. */
  async send(agentId: string, provider: string, verb: AgentControlVerb, input: AgentControlRequestInput): Promise<void> {
    const request = AgentControlRequest.parse(input);
    const agent = await this.#get(agentId);
    if (!agent || agent.revokedAt) return;
    const at = new Date(this.#o.now()).toISOString();
    await this.#wake(agentId);
    await this.#db.query(
      `insert into agent_calls (id, agent_id, owner, provider, verb, background, request, state, created_at, expires_at, consumed_at)
       values ($1, $2, $3, $4, $5, true, $6, 'queued', $7, $7::timestamptz + make_interval(secs => 300), $7)`,
      [`call-${randomBytes(9).toString("base64url")}`, agentId, agent.owner, provider, verb, this.#o.store.seal(JSON.stringify(request)), at],
    );
  }

  /** Queues a call to an agent's store nobody waits for; a repeat of one still queued is the same call. */
  async #queue(agent: AgentRow, verb: string, request: Record<string, unknown>, dedupe: string): Promise<void> {
    const at = new Date(this.#o.now()).toISOString();
    await this.#wake(agent.id);
    await this.#db.query(
      `insert into agent_calls (id, agent_id, owner, provider, verb, dedupe, background, request, state, created_at, expires_at)
       values ($1, $2, $3, '', $4, $5, true, $6, 'queued', $7, $7::timestamptz + make_interval(secs => $8::double precision))
       on conflict do nothing`,
      [`call-${randomBytes(9).toString("base64url")}`, agent.id, agent.owner, verb, dedupe, this.#o.store.seal(JSON.stringify(request)), at, this.#o.config.callTtlSeconds],
    );
  }

  #startHint(agent: AgentRow): string {
    return `start it (islet agent start on the machine it runs on) and try again`;
  }

  #offline(agent: AgentRow): IsletError {
    const seen = agent.lastSeenAt ? `last seen ${agent.lastSeenAt}` : "never seen";
    return new IsletError("backend_unavailable", `agent ${agent.name} (${agent.id}) is offline (${seen}); ${this.#startHint(agent)}`, { retryable: true });
  }

  // Background: the `agent-calls` job

  /**
   * Expires calls nobody took in time (a call the agent holds and keeps in `working` is never expired: it is being
   * run, and a repeat would run it twice), returns lapsed leases, settles creates and purges finished calls (and
   * their payloads) past `keepCallsHours`.
   */
  async tick(): Promise<{ expired: number; requeued: number; purged: number; orphans: number }> {
    const at = new Date(this.#o.now()).toISOString();
    const expired = await this.#db.query(
      `update agent_calls set state = 'expired', finished_at = $1, lease_until = null where expires_at <= $1 and (state = 'queued' or (state = 'leased' and lease_until < $1)) returning id`,
      [at],
    );
    // Lapsed leases are claimable again: each agent is woken first (#wake), and only the calls of agents woken are
    // requeued; one S3 refused stays leased and lapsed, and the next tick tries again.
    const lapsed = (await this.#db.query<{ agent_id: string }>("select distinct agent_id from agent_calls where state = 'leased' and lease_until < $1", [at])).rows.map((r) => r.agent_id);
    const woken: string[] = [];
    for (const agentId of lapsed) {
      try {
        await this.#wake(agentId);
        woken.push(agentId);
      } catch {
        // Logged by #wake.
      }
    }
    const requeued = woken.length
      ? await this.#db.query(`update agent_calls set state = 'queued', lease_until = null where state = 'leased' and lease_until < $1 and agent_id = any($2) returning id`, [at, woken])
      : { rows: [] };
    const orphans = await this.#settleCreates(at);
    const purged = await this.#db.query(`delete from agent_calls where state in ('done', 'expired') and finished_at < $1::timestamptz - make_interval(secs => $2::double precision) returning id`, [at, this.#o.config.keepCallsHours * 3600]);
    await this.#db.query("delete from agent_enrollments where expires_at < $1::timestamptz - interval '1 day'", [at]);
    return { expired: expired.rows.length, requeued: requeued.rows.length, purged: purged.rows.length, orphans };
  }

  /**
   * A create the agent answered is settled once the control plane knows the environment it made. One it does not
   * know by then is an orphan (the broker that waited for it died, or a function hit its maximum duration, before
   * it recorded it): deleted on the agent, so nothing runs that nobody sees or pays attention to. A create whose
   * caller took its answer has had a minute to record it; one nobody took waits the attach window, for the
   * client's retry to take it.
   */
  async #settleCreates(at: string): Promise<number> {
    const { rows } = await this.#db.query(
      `select id, agent_id, provider, result, consumed_at from agent_calls where verb = 'create' and state = 'done' and settled_at is null and error is null
       and not exists (select 1 from pending_ops p where p.call_id = agent_calls.id)
       and finished_at < $1::timestamptz - make_interval(secs => case when consumed_at is null then $2::double precision else 60 end) order by finished_at limit 50`,
      [at, this.#o.config.attachWindowSeconds],
    );
    let orphans = 0;
    for (const row of rows) {
      let envId: string | undefined;
      try {
        envId = (JSON.parse(this.#unseal(row.result)) as { envId?: unknown } | null)?.envId as string | undefined;
      } catch {
        envId = undefined;
      }
      if (typeof envId !== "string" || (await this.#o.store.getEnv(envId))) {
        await this.#db.query("update agent_calls set settled_at = $2, consumed_at = coalesce(consumed_at, $2) where id = $1 and settled_at is null", [row.id, at]);
        continue;
      }
      // Claimed before it is deleted, atomically: a client's retry that takes the answer first wins (the next pass
      // finds the environment recorded), and one that comes after is refused (Agents.call), never handed the id of
      // an environment being deleted. One nobody took is claimed only while still untaken; settled_at equal to
      // consumed_at marks the claim. Another instance's pass claims it at most once.
      const claimed = await this.#db.query(
        row.consumed_at === null || row.consumed_at === undefined
          ? "update agent_calls set settled_at = $2, consumed_at = $2 where id = $1 and consumed_at is null and settled_at is null returning id"
          : "update agent_calls set settled_at = $2 where id = $1 and settled_at is null returning id",
        [row.id, at],
      );
      if (!claimed.rows.length) continue;
      // A create whose caller took its answer a minute ago and still has not recorded it: one last look.
      if (await this.#o.store.getEnv(envId)) continue;
      try {
        await this.call(String(row.agent_id), String(row.provider), "delete", { protocol: "islet/1", envId });
      } catch (error) {
        if (!(error instanceof IsletError && error.code === "not_found")) {
          this.#o.logger.info("An environment no create recorded is not deleted yet; the next pass tries again", { agent_id: String(row.agent_id), env_id: envId, error_code: IsletError.wrap(error).code });
          // Left claimed (consumed), so no retry attaches to it; unsettled, so the next pass deletes it.
          await this.#db.query("update agent_calls set settled_at = null where id = $1", [row.id]);
          continue;
        }
      }
      this.#o.logger.warn("Deleted an environment an agent made that the control plane never recorded", { agent_id: String(row.agent_id), env_id: envId });
      orphans++;
    }
    return orphans;
  }

  /** Where a call stands, for the job finishing a pending operation (Broker.adoptPending); undefined once purged. */
  async callState(id: string): Promise<{ state: string; consumedAt: string | undefined } | undefined> {
    const row = (await this.#db.query("select state, consumed_at from agent_calls where id = $1", [id])).rows[0];
    return row ? { state: String(row.state), consumedAt: iso(row.consumed_at) } : undefined;
  }

  /**
   * Makes a create's answer takeable again: its taker took it `graceSeconds` ago and never recorded the
   * environment (a function stopped at its maximum duration), so the job finishing the operation takes it instead
   * of the orphan pass deleting what it made. Not one the orphan pass claimed.
   */
  async untake(id: string, graceSeconds: number): Promise<boolean> {
    const at = new Date(this.#o.now()).toISOString();
    try {
      const { rows } = await this.#db.query(
        `update agent_calls set consumed_at = null where id = $1 and state = 'done' and settled_at is null and consumed_at < $2::timestamptz - make_interval(secs => $3::double precision) returning id`,
        [id, at, graceSeconds],
      );
      return rows.length > 0;
    } catch {
      // A newer call with the same dedupe key holds the unique index: that one is the operation now.
      return false;
    }
  }

  /** Calls waiting, for the queue-depth gauge. */
  async depth(): Promise<number> {
    const { rows } = await this.#db.query<{ n: number }>("select count(*)::int as n from agent_calls where state in ('queued', 'leased')");
    return Number(rows[0]?.n ?? 0);
  }

  // The user's side

  async list(user: Principal): Promise<AgentView[]> {
    const { rows } = await this.#db.query("select * from agents where owner = $1 and revoked_at is null order by created_at", [user.id]);
    return Promise.all(rows.map(async (r) => this.#view(await this.#seen(agentFrom(r)))));
  }

  async get(user: Principal, id: string): Promise<AgentView> {
    return this.#view(await this.#mine(user, id));
  }

  /**
   * Revoked: its credential stops working at once, calls waiting for it expire, and its gateway is unregistered.
   * Its providers stay listed (their environments too), and calls to them say the agent was revoked.
   */
  async revoke(user: Principal, id: string): Promise<void> {
    await this.#o.audited(user.id, `agents.revoke:${id}`, async () => {
      const row = await this.#mine(user, id);
      const at = new Date(this.#o.now()).toISOString();
      // Forgotten in the bucket before the database revokes it: from then on its polls go to the database, which
      // refuses them. A write S3 refuses fails the revoke, and nothing is revoked.
      const signals = this.#o.signals;
      if (signals) await this.#required("revoke", () => signals.forget(row.id));
      await this.#db.query("update agents set revoked_at = $2 where id = $1", [row.id, at]);
      await this.#db.query("update agent_calls set state = 'expired', finished_at = $2, lease_until = null where agent_id = $1 and state in ('queued', 'leased')", [row.id, at]);
      if (row.gatewayId) {
        await this.#o.store.detachGateway(row.gatewayId);
        await this.#o.store.deleteGateway(row.gatewayId);
      }
    });
  }

  /** The agent a provider row runs on, for an environment's view: whether calls to it can be answered now. */
  async forProvider(row: Pick<ProviderRow, "kind" | "settings">): Promise<EnvironmentAgent | undefined> {
    if (row.kind !== AGENT_KIND || typeof row.settings.agent !== "string") return undefined;
    const agent = await this.#get(row.settings.agent);
    if (!agent) return undefined;
    return { id: agent.id, name: agent.name, online: this.#online(agent), ...(agent.lastSeenAt ? { lastSeenAt: agent.lastSeenAt } : {}), ...(agent.revokedAt ? { revoked: true } : {}) };
  }

  /**
   * The agent a provider row runs on, with its snapshot store if it keeps one (stores.ts routes that environment's
   * light snapshots there). Undefined for a provider on no agent, or on a revoked one.
   */
  async ofProvider(row: Pick<ProviderRow, "kind" | "settings">): Promise<AgentRow | undefined> {
    if (row.kind !== AGENT_KIND || typeof row.settings.agent !== "string") return undefined;
    const agent = await this.#get(row.settings.agent);
    return agent && !agent.revokedAt ? agent : undefined;
  }

  /**
   * One of `owners`' agents with a store at `location` (for an org's row, the agents of its members, since an org
   * environment runs on a member's agent), as a store the control plane deletes and copies in by calls
   * to it (it never reads the archives: those go between environments and agents). The one seen last is asked; an
   * agent that is away gets the call when it is back (background work), or the user's request fails saying so.
   */
  async storeAt(owners: readonly string[], location: string): Promise<SnapshotStore | undefined> {
    if (!owners.length) return undefined;
    const { rows } = await this.#db.query("select * from agents where owner = any($1::text[]) and revoked_at is null and snapshots->'store'->>'location' = $2 order by last_seen_at desc nulls last limit 1", [[...owners], location]);
    const agent = rows[0] && agentFrom(rows[0]);
    if (!agent?.snapshots) return undefined;
    const name = agent.snapshots.store.name;
    return {
      kind: "agent",
      put: async () => {
        throw new IsletError("conflict", `this environment keeps its light snapshots in the snapshot store ${name} of agent ${agent.name}: it puts them at the agent (islet.snapshotUrl), not at the control plane`);
      },
      get: async () => {
        throw new IsletError("conflict", `the archive is in the snapshot store ${name} of agent ${agent.name}, which only an environment on an agent with that store restores`);
      },
      prepare: async () => undefined,
      check: async () => undefined,
      // A delete is queued and not waited for (deleting what is gone is no error): the row goes now, and the agent
      // deletes the archive when it next polls, so pruning as a snapshot is recorded never waits on the agent.
      delete: async (key) => {
        await this.#queue(agent, "snapshots.delete", { key }, `snapshots.delete:${key}`);
      },
      copy: async (from, to) => {
        await this.call(agent.id, "", "snapshots.copy", { from, to });
      },
    };
  }

  /** Throws what a call to it would, at once, when `row` is an agent's provider and that agent is away. */
  async mustBeOnline(row: Pick<ProviderRow, "kind" | "settings">): Promise<void> {
    if (row.kind !== AGENT_KIND || typeof row.settings.agent !== "string") return;
    const agent = await this.#get(row.settings.agent);
    if (agent && !agent.revokedAt && !this.#online(agent)) throw this.#offline(agent);
  }

  async #get(id: string): Promise<AgentRow | undefined> {
    const raw = (await this.#db.query("select * from agents where id = $1", [id])).rows[0];
    return raw && this.#seen(agentFrom(raw));
  }

  async #mine(user: Principal, id: string): Promise<AgentRow> {
    const row = await this.#get(id);
    if (!row || row.owner !== user.id || row.revokedAt) throw new IsletError("not_found", `no agent ${id}`);
    return row;
  }

  async #view(row: AgentRow): Promise<AgentView> {
    const gateway = row.gatewayId ? await this.#o.store.getGateway(row.gatewayId) : undefined;
    const { rows } = await this.#db.query<{ n: number }>("select count(*)::int as n from agent_calls where agent_id = $1 and state in ('queued', 'leased')", [row.id]);
    return {
      id: row.id,
      name: row.name,
      owner: row.owner,
      createdAt: row.createdAt,
      createdBy: row.createdBy,
      ...(row.lastSeenAt ? { lastSeenAt: row.lastSeenAt } : {}),
      online: this.#online(row),
      ...(row.version ? { version: row.version } : {}),
      providers: row.providers,
      ...(gateway ? { gatewayUrl: gateway.url } : {}),
      queued: Number(rows[0]?.n ?? 0),
      ...(row.revokedAt ? { revokedAt: row.revokedAt } : {}),
    };
  }

  /**
   * The client for one of an agent's providers (a provider row of kind `agent`): `capabilities` from what the agent
   * registered (so views work while it is offline), every other verb a queued call.
   */
  client(row: ProviderRow): ProviderClient {
    const agentId = String(row.settings.agent);
    const name = row.name;
    const capabilities = row.settings.capabilities;
    return {
      description: `agent:${agentId}/${name}`,
      call: (async <V extends Verb>(verb: V, request: Record<string, unknown>, options?: CallOptions) => {
        if (verb === "capabilities") return Verbs.capabilities.response.parse(capabilities);
        const answer = await this.call(agentId, name, verb, { protocol: "islet/1", ...request }, { signal: options?.signal });
        const parsed = Verbs[verb].response.safeParse(answer);
        if (!parsed.success) throw new IsletError("internal", `the agent's provider returned an invalid ${verb} response: ${parsed.error.message}`);
        return parsed.data;
      }) as ProviderClient["call"],
    };
  }
}
