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
  /** Deletes a disk snapshot on its provider (the row's `handle`); a light one is only an archive in the store. */
  deleteDisk?: (row: SnapshotRow) => Promise<void>;
  /** How long owners keep what they delete (retention): a deleted environment's snapshots last that long. */
  deletedRule?: () => RetentionRule;
}

export const snapshotView = (row: SnapshotRow): Snapshot => ({
  id: row.id,
  envId: row.envId,
  owner: row.owner,
  createdAt: row.createdAt,
  size: row.size,
  reason: row.reason,
  ...(row.name ? { name: row.name } : {}),
  kind: row.kind ?? "light",
  ...(row.kind === "disk" ? { store: "provider" } : row.store ? { store: row.store } : {}),
  ...(row.pending ? { pending: true } : {}),
  ...(row.failed ? { failed: row.failed } : {}),
});

/**
 * The snapshot an environment was created to restore will never come: its row or its archive is gone. Answered
 * 410, so the environment's restore step stops asking at once and says why, rather than wait for it.
 */
export class RestoreGone extends HangarError {
  constructor(message: string) {
    super("not_found", message, { retryable: false });
  }
}

/** A new snapshot id: never shaped like a name (names cannot start with `snap-`). */
export const newSnapshotId = () => `snap-${randomBytes(9).toString("base64url").replace(/[-_]/g, "x")}`;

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

  /**
   * A light snapshot's archive, from the store it was put in. One stored in another kind of store than this
   * broker now uses (its config changed) is refused, naming that store, rather than looked for where it is not.
   */
  async #archive(row: SnapshotRow): Promise<Buffer> {
    this.#sameStore(row, "read");
    const body = await this.#o.objects.get(row.key);
    if (!body) throw new HangarError("not_found", `snapshot ${row.id} is gone from the ${this.kind} store`);
    return body;
  }

  /** Whether this broker's store holds `row`'s archive (a disk snapshot's is the provider's). */
  #here(row: SnapshotRow): boolean {
    return row.kind === "disk" || !row.store || row.store === this.kind;
  }

  #sameStore(row: SnapshotRow, verb: "read" | "delete"): void {
    if (this.#here(row)) return;
    throw new HangarError("conflict", `snapshot ${row.id} is in the ${row.store} store, but this broker now uses the ${this.kind} store; configure the ${row.store} store again to ${verb} it`);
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

  mustBeEnabled(): void {
    this.#mustBeEnabled();
  }

  #mustBeEnabled(): void {
    if (!this.enabled) throw new HangarError("policy_denied", "snapshots are not enabled by policy (snapshots.enabled)");
  }

  /** PUT /v1/environment/snapshot: an environment stores a snapshot of itself. */
  async upload(authorization: string | undefined, reason: string, body: Buffer): Promise<Snapshot> {
    this.#mustBeEnabled();
    const env = await this.#o.envFromToken(authorization, { includeDeleted: true });
    // While it moves onto another provider, only the target holds the credential, and the move may yet be rolled
    // back: what the target wrote then must never become the environment's snapshot (a pause's, or the newest). So
    // too while it is rolled back, before its credential is revoked.
    const move = env.move;
    if ((move?.phase === "creating" || move?.phase === "rolling_back") &&env.providerScope === move.target.scope && env.providerOwner === move.target.owner && env.provider === move.target.name) {
      throw new HangarError("conflict", "this environment is still moving onto another provider; it takes snapshots again once the move is done", { retryable: true });
    }
    // Bundles older than the broker still say `stop` for the snapshot taken as an environment pauses.
    if (reason === "stop") reason = "pause";
    if (!SNAPSHOT_REASONS.has(reason)) throw new HangarError("invalid_spec", "the snapshot reason must be pause, periodic or manual");
    if (body.length === 0) throw new HangarError("invalid_spec", "the snapshot is empty");
    if (body.length > this.maxBytes) throw new HangarError("quota_exceeded", `the snapshot is larger than ${this.#o.policy.snapshots.maxSize} (policy snapshots.maxSize)`);
    const id = newSnapshotId();
    const key = `${sha256(env.owner).slice(0, 16)}/${env.envId}/${id}.tar.gz`;
    await this.#o.objects.put(key, body);
    const row: SnapshotRow = { id, envId: env.envId, owner: env.owner, key, size: body.length, reason, createdAt: new Date(this.#o.now()).toISOString(), store: this.kind };
    await this.#o.store.insertSnapshot(row);
    this.#o.audit(`env:${env.envId}`, `snapshots.upload:${id}`, env.envId, "ok");
    // Keep each environment to its newest `keep` automatic ones at once (named ones are kept until deleted);
    // age-based expiry is the reaper's. One just taken for a name the broker is about to give it is kept too.
    // One in another kind of store is not this broker's to delete: it waits for that store, as in prune().
    const all = (await this.#o.store.listSnapshots(env.envId)).filter((s) => !s.name && s.id !== id && this.#here(s));
    // A manual one is the broker's request for a named snapshot or a fork: it does not take an automatic one's place.
    const pruned = all.slice(reason === "manual" ? this.#o.policy.snapshots.keep : this.#o.policy.snapshots.keep - 1);
    for (const old of pruned) await this.#remove(old);
    // A light fork's starting copy (its restoreFrom, reason `fork`) was the source's state; once the fork has
    // restored it and then has one of its own (the one taken as it is deleted included), it goes, rather than
    // sit outside any quota for the retention period. A fork that never restored it, or was deleted before any
    // of its own, keeps it as its only point to resume from. Any other snapshot it restored is the user's own.
    const start = env.restoreFrom && env.restoreFrom === env.restoredFrom && !pruned.some((s) => s.id === env.restoreFrom) ? all.find((s) => s.id === env.restoreFrom) : undefined;
    if (start && start.reason === "fork" && start.createdAt <= row.createdAt) await this.#remove(start);
    return snapshotView(row);
  }

  /**
   * A named copy of a stored light snapshot (a paused environment's newest): the archive is copied, so
   * pruning the automatic one never takes the named one with it.
   */
  copyAs(source: SnapshotRow, name: string, namedMax?: number): Promise<SnapshotRow> {
    return this.#copy(source, source.envId, source.owner, "manual", name, namedMax);
  }

  /**
   * A light fork's starting point, copied to the fork as its own unnamed snapshot: whatever the source then
   * prunes or deletes, the fork still restores it, and the fork's retention removes it in time. It is `owner`'s,
   * the fork's owner, whoever owns the source.
   */
  copyTo(source: SnapshotRow, envId: string, owner: string): Promise<SnapshotRow> {
    return this.#copy(source, envId, owner, "fork", undefined);
  }

  async #copy(source: SnapshotRow, envId: string, owner: string, reason: "manual" | "fork", name: string | undefined, namedMax?: number): Promise<SnapshotRow> {
    const body = await this.#archive(source);
    const id = newSnapshotId();
    const key = `${sha256(owner).slice(0, 16)}/${envId}/${id}.tar.gz`;
    await this.#o.objects.put(key, body);
    const row: SnapshotRow = { id, envId, owner, key, size: body.length, reason, createdAt: new Date(this.#o.now()).toISOString(), ...(name ? { name } : {}), store: this.kind };
    try {
      await this.#o.store.insertSnapshot(row, namedMax);
    } catch (error) {
      await this.#o.objects.delete(key).catch(() => undefined);
      if ((error as { code?: string }).code === "23505") throw new HangarError("conflict", `the environment already has a snapshot named ${name}`, { path: "name" });
      throw error;
    }
    return row;
  }

  /** A disk snapshot the provider holds: a row without an archive. */
  async recordDisk(row: Omit<SnapshotRow, "key" | "kind">, namedMax?: number): Promise<SnapshotRow> {
    const full: SnapshotRow = { ...row, key: "", kind: "disk" };
    try {
      await this.#o.store.insertSnapshot(full, namedMax);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new HangarError("conflict", `the environment already has a snapshot named ${row.name}`, { path: "name" });
      throw error;
    }
    return full;
  }

  /** GET /v1/environment/snapshot: the snapshot this environment was created to restore, if any. */
  async restoreFor(authorization: string | undefined): Promise<Buffer | undefined> {
    const env = await this.#o.envFromToken(authorization, {});
    if (!env.restoreFrom) return undefined;
    // Whose it is was checked when restoreFrom was set (a create's restoreFrom, a resume, a restore, a fork): only
    // the broker sets it, after the caller's role on the snapshot's environment allowed it.
    const row = await this.#o.store.getSnapshot(env.restoreFrom);
    if (!row) throw new RestoreGone(`the snapshot to restore (${env.restoreFrom}) was deleted`);
    const body = await this.#archive(row).catch((error: unknown) => {
      throw error instanceof HangarError && error.code === "not_found" ? new RestoreGone(error.message) : error;
    });
    // Served: a fork's starting copy may go once it has one of its own.
    if (env.restoredFrom !== row.id) await this.#o.store.setRestoredFrom(env.envId, row.id);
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

  /**
   * As its environment is deleted: removes `row`, or, when its archive is in another kind of store, keeps it
   * (false), audited. It stays listed with the deleted environment, kept, and is deleted like any kept snapshot
   * once that store is configured again.
   */
  async removeWithEnv(row: SnapshotRow): Promise<boolean> {
    if (this.#here(row)) {
      await this.#remove(row);
      return true;
    }
    this.#o.audit(`env:${row.envId}`, `snapshots.keep:${row.id}`, row.envId, `in the ${row.store} store`);
    return false;
  }

  async #remove(row: SnapshotRow): Promise<void> {
    if (row.kind === "disk") {
      if (!this.#o.deleteDisk) throw new HangarError("internal", "this broker cannot delete disk snapshots");
      await this.#o.deleteDisk(row);
    } else {
      // Deleting the row alone would strand the archive in the other store, so neither goes.
      this.#sameStore(row, "delete");
      await this.#o.objects.delete(row.key);
    }
    await this.#o.store.deleteSnapshot(row.id);
  }

  /** Delete what retention and `keep` no longer cover. Returns the ids removed. */
  async prune(): Promise<string[]> {
    const { retention, keep } = this.#o.policy.snapshots;
    const before = new Date(this.#o.now() - durationMs(retention)).toISOString();
    const rule = this.#o.deletedRule?.();
    // One in another store waits until that store is configured again.
    const expired = (await this.#o.store.expiredSnapshots(before, keep, rule && { now: new Date(this.#o.now()).toISOString(), rule })).filter((row) => this.#here(row));
    for (const row of expired) await this.#remove(row);
    return expired.map((row) => row.id);
  }
}
