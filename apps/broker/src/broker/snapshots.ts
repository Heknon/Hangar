import { randomBytes } from "node:crypto";
import { HangarError, durationMs, type Policy, type Snapshot } from "@hangar/protocol";
import { parseSize, sha256 } from "@hangar/core";
import type { EnvRow, SnapshotRow, Store } from "./store.ts";
import type { SnapshotStore } from "./snapshot-store.ts";
import type { RetentionRule } from "./retention.ts";

/** gzip of incompressible data is slightly larger than its input. */
const GZIP_SLACK = 1024 * 1024;
export const SNAPSHOT_REASONS: ReadonlySet<string> = new Set(["pause", "periodic", "manual"]);

export interface SnapshotsOptions {
  store: Store;
  objects: SnapshotStore;
  policy: Policy;
  now: () => number;
  /** The environment an environment credential belongs to (deleted ones included, for the last snapshot of a delete). */
  envFromToken: (authorization: string | undefined, options: { includeDeleted?: boolean }) => Promise<EnvRow>;
  audit: (actor: string, action: string, envId: string, result: string) => void;
  /** How long owners keep what they delete (retention): a deleted environment's snapshots last that long. */
  deletedRule?: () => RetentionRule;
}

export const snapshotView = (row: SnapshotRow): Snapshot => ({ id: row.id, envId: row.envId, owner: row.owner, createdAt: row.createdAt, size: row.size, reason: row.reason });

/**
 * Snapshots of environments' state, taken by the bundle inside each environment and uploaded with its
 * own credential. Metadata lives in the database, archives in a SnapshotStore (filesystem or S3).
 */
export class Snapshots {
  readonly #o: SnapshotsOptions;

  constructor(options: SnapshotsOptions) {
    this.#o = options;
  }

  get enabled(): boolean {
    return this.#o.policy.snapshots.enabled;
  }

  get kind(): string {
    return this.#o.objects.kind;
  }

  /** Throws unless the store answers a read within `timeoutMs` (GET /readyz). */
  check(timeoutMs: number): Promise<void> {
    return this.#o.objects.check(timeoutMs);
  }

  /** Writes the store's readiness probe, once at startup. */
  prepare(): Promise<void> {
    return this.#o.objects.prepare();
  }

  /** The largest archive accepted, in bytes. */
  get maxBytes(): number {
    return parseSize(this.#o.policy.snapshots.maxSize) + GZIP_SLACK;
  }

  #mustBeEnabled(): void {
    if (!this.enabled) throw new HangarError("policy_denied", "snapshots are not enabled by policy (snapshots.enabled)");
  }

  /** PUT /v1/environment/snapshot: an environment stores a snapshot of itself. */
  async upload(authorization: string | undefined, reason: string, body: Buffer): Promise<Snapshot> {
    this.#mustBeEnabled();
    const env = await this.#o.envFromToken(authorization, { includeDeleted: true });
    // Bundles older than the broker still say `stop` for the snapshot taken as an environment pauses.
    if (reason === "stop") reason = "pause";
    if (!SNAPSHOT_REASONS.has(reason)) throw new HangarError("invalid_spec", "the snapshot reason must be pause, periodic or manual");
    if (body.length === 0) throw new HangarError("invalid_spec", "the snapshot is empty");
    if (body.length > this.maxBytes) throw new HangarError("quota_exceeded", `the snapshot is larger than ${this.#o.policy.snapshots.maxSize} (policy snapshots.maxSize)`);
    const id = `snap-${randomBytes(9).toString("base64url").replace(/[-_]/g, "x")}`;
    const key = `${sha256(env.owner).slice(0, 16)}/${env.envId}/${id}.tar.gz`;
    await this.#o.objects.put(key, body);
    const row: SnapshotRow = { id, envId: env.envId, owner: env.owner, key, size: body.length, reason, createdAt: new Date(this.#o.now()).toISOString() };
    await this.#o.store.insertSnapshot(row);
    this.#o.audit(`env:${env.envId}`, `snapshots.upload:${id}`, env.envId, "ok");
    // Keep each environment to its newest `keep` at once; age-based expiry is the reaper's.
    const all = await this.#o.store.listSnapshots(env.envId);
    for (const old of all.slice(this.#o.policy.snapshots.keep)) await this.#remove(old);
    return snapshotView(row);
  }

  /** GET /v1/environment/snapshot: the snapshot this environment was created to restore, if any. */
  async restoreFor(authorization: string | undefined): Promise<Buffer | undefined> {
    const env = await this.#o.envFromToken(authorization, {});
    if (!env.restoreFrom) return undefined;
    const row = await this.#o.store.getSnapshot(env.restoreFrom);
    if (!row || row.owner !== env.owner) return undefined;
    const body = await this.#o.objects.get(row.key);
    if (!body) throw new HangarError("not_found", `snapshot ${row.id} is gone from the ${this.kind} store`);
    this.#o.audit(`env:${env.envId}`, `snapshots.restore:${row.id}`, env.envId, "ok");
    return body;
  }

  list(envId: string): Promise<SnapshotRow[]> {
    return this.#o.store.listSnapshots(envId);
  }

  async get(id: string): Promise<SnapshotRow | undefined> {
    return this.#o.store.getSnapshot(id);
  }

  async remove(row: SnapshotRow): Promise<void> {
    await this.#remove(row);
  }

  async #remove(row: SnapshotRow): Promise<void> {
    await this.#o.objects.delete(row.key);
    await this.#o.store.deleteSnapshot(row.id);
  }

  /** Delete what retention and `keep` no longer cover. Returns the ids removed. */
  async prune(): Promise<string[]> {
    const { retention, keep } = this.#o.policy.snapshots;
    const before = new Date(this.#o.now() - durationMs(retention)).toISOString();
    const rule = this.#o.deletedRule?.();
    const expired = await this.#o.store.expiredSnapshots(before, keep, rule && { now: new Date(this.#o.now()).toISOString(), rule });
    for (const row of expired) await this.#remove(row);
    return expired.map((row) => row.id);
  }
}
