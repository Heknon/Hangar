import { randomBytes } from "node:crypto";
import { IsletError, durationMs, storeLabel, type Policy, type Snapshot } from "@islet/protocol";
import { parseSize, sha256 } from "@islet/core";
import { addPersonal, scrubPersonal, type Logger } from "@islet/telemetry";
import { StoreGone, type EnvRow, type SnapshotRow, type Store } from "./store.ts";
import { Readable } from "node:stream";
import type { ArchiveStream, SnapshotStore } from "./snapshot-store.ts";
import { HOSTED, type SnapshotStores, type Target } from "./stores.ts";
import type { RetentionRule } from "./retention.ts";

/** gzip of incompressible data is slightly larger than its input. */
const GZIP_SLACK = 1024 * 1024;
export const SNAPSHOT_REASONS: ReadonlySet<string> = new Set(["pause", "periodic", "manual"]);

export interface SnapshotsOptions {
  store: Store;
  /** Why light snapshots are off whatever the policy says (agent-only custody), if they are. */
  off?: string | undefined;
  /** Where archives go and are found (stores.ts): the broker's own store, buckets, the hosted store. */
  stores: SnapshotStores;
  policy: Policy;
  now: () => number;
  /** The environment an environment credential belongs to (deleted ones included, for the last snapshot of a delete). */
  envFromToken: (authorization: string | undefined, options: { includeDeleted?: boolean }) => Promise<EnvRow>;
  audit: (actor: string, action: string, envId: string, result: string) => void;
  /** Deletes a disk snapshot on its provider (the row's `handle`); a light one is only an archive in the store. */
  deleteDisk?: (row: SnapshotRow) => Promise<void>;
  /** How long owners keep what they delete (retention): a deleted environment's snapshots last that long. */
  deletedRule?: () => RetentionRule;
  /** Where a snapshot that could not be deleted is said to be kept (no names: ids and an error code only). */
  logger?: Logger;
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
  ...(row.unreachable ? { unreachable: row.unreachable } : {}),
});

/** A light snapshot's store failed it: not a reason to fail everything else (a bucket whose keys stopped working). */
const storeFailure = (row: SnapshotRow, error: unknown) => row.kind !== "disk" && !(error instanceof IsletError && error.code === "internal");

/**
 * The snapshot an environment was created to restore will never come: its row or its archive is gone. Answered
 * 410, so the environment's restore step stops asking at once and says why, rather than wait for it.
 */
export class RestoreGone extends IsletError {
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
    return this.#o.policy.snapshots.enabled && !this.#o.off;
  }

  /** What a refused light snapshot says: why they are off. */
  get offReason(): string {
    return this.#o.off ?? "snapshots are not enabled by policy (snapshots.enabled)";
  }

  /** The broker's own store's kind. */
  get kind(): string {
    return this.#o.stores.ownRef;
  }

  /**
   * A light snapshot's archive, from the store it was put in (its row's `store`). One whose store is not set up
   * here any more (the broker's config changed, a bucket was removed) is refused, naming that store, rather than
   * looked for where it is not.
   */
  async #archive(row: SnapshotRow): Promise<Buffer> {
    const store = await this.#storeOf(row, "read");
    const body = await store.get(row.key);
    if (!body) throw new IsletError("not_found", `snapshot ${row.id} is gone from ${await this.#label(row)}`);
    return body;
  }

  /** `row`'s archive as it is read (SnapshotStore.open), or whole from a store that cannot stream. */
  async #stream(row: SnapshotRow): Promise<ArchiveStream> {
    const store = await this.#storeOf(row, "read");
    const opened = store.open ? await store.open(row.key) : await store.get(row.key).then((body) => body && { body: Readable.from([body]), size: body.length });
    if (!opened) throw new IsletError("not_found", `snapshot ${row.id} is gone from ${await this.#label(row)}`);
    return opened;
  }

  async #label(row: SnapshotRow): Promise<string> {
    const label = await this.#o.stores.label(row.store);
    return label === "This Islet's store" ? `the ${row.store ?? this.kind} store` : label === "Hosted" ? "the hosted store" : label;
  }

  /** Whether `row`'s archive can be reached from here (a disk snapshot's is the provider's). */
  async #here(row: SnapshotRow): Promise<boolean> {
    return row.kind === "disk" || (await this.#o.stores.open(row.store)) !== undefined;
  }

  async #storeOf(row: SnapshotRow, verb: "read" | "delete"): Promise<SnapshotStore> {
    const store = await this.#o.stores.open(row.store);
    if (store) return store;
    // A broker kind of its own (filesystem, s3) from before a change of broker.yaml.
    if (storeLabel(row.store) === "This Islet's store") throw new IsletError("conflict", `snapshot ${row.id} is in the ${row.store} store, but this broker now uses the ${this.kind} store; configure the ${row.store} store again to ${verb} it`);
    throw new IsletError("conflict", `snapshot ${row.id} is in ${await this.#label(row)}, which is not set up on this broker now; set it up again to ${verb} it`);
  }

  /**
   * Before a snapshot someone asked for (a named save, the archive pause level) of this environment: refused with
   * quota_exceeded when it would go to the hosted store and its owner's quota there is used up.
   */
  async mustFit(env: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">, what: string): Promise<void> {
    await this.#o.stores.mustFit(await this.#o.stores.choose(env), env.owner, what);
  }

  /** Throws unless the broker's own store answers a read within `timeoutMs` (GET /readyz). */
  async check(timeoutMs: number): Promise<void> {
    return (await this.#o.stores.open(undefined))!.check(timeoutMs);
  }

  /** Writes the broker's own store's readiness probe, once at startup. */
  async prepare(): Promise<void> {
    return (await this.#o.stores.open(undefined))!.prepare();
  }

  /** The largest archive accepted, in bytes. */
  get maxBytes(): number {
    return parseSize(this.#o.policy.snapshots.maxSize) + GZIP_SLACK;
  }

  mustBeEnabled(): void {
    this.#mustBeEnabled();
  }

  #mustBeEnabled(): void {
    if (!this.enabled) throw new IsletError("policy_denied", this.offReason);
  }

  /** PUT /v1/environment/snapshot: an environment stores a snapshot of itself. */
  async upload(authorization: string | undefined, reason: string, body: Buffer): Promise<Snapshot> {
    this.#mustBeEnabled();
    const env = await this.#o.envFromToken(authorization, { includeDeleted: true });
    // An upload runs in a span's scope of its own (traceMethods): what it learns here (the owner, the store's names)
    // never reaches the request's, which logs its error after it returns. So that error is scrubbed here.
    addPersonal([env.owner, env.name]);
    try {
      return await this.#upload(env, reason, body);
    } catch (error) {
      const wrapped = IsletError.wrap(error);
      wrapped.message = scrubPersonal(wrapped.message);
      throw wrapped;
    }
  }

  async #upload(env: EnvRow, reason: string, body: Buffer): Promise<Snapshot> {
    // While it moves onto another provider, only the target holds the credential, and the move may yet be rolled
    // back: what the target wrote then must never become the environment's snapshot (a pause's, or the newest). So
    // too while it is rolled back, before its credential is revoked.
    const move = env.move;
    if ((move?.phase === "creating" || move?.phase === "rolling_back") &&env.providerScope === move.target.scope && env.providerOwner === move.target.owner && env.provider === move.target.name) {
      throw new IsletError("conflict", "this environment is still moving onto another provider; it takes snapshots again once the move is done", { retryable: true });
    }
    // Bundles older than the broker still say `stop` for the snapshot taken as an environment pauses.
    if (reason === "stop") reason = "pause";
    if (!SNAPSHOT_REASONS.has(reason)) throw new IsletError("invalid_spec", "the snapshot reason must be pause, periodic or manual");
    if (body.length === 0) throw new IsletError("invalid_spec", "the snapshot is empty");
    if (body.length > this.maxBytes) throw new IsletError("quota_exceeded", `the snapshot is larger than ${this.#o.policy.snapshots.maxSize} (policy snapshots.maxSize)`);
    const id = newSnapshotId();
    const key = `${sha256(env.owner).slice(0, 16)}/${env.envId}/${id}.tar.gz`;
    const target = await this.#o.stores.choose(env);
    await target.store.put(key, body);
    const row: SnapshotRow = { id, envId: env.envId, owner: env.owner, key, size: body.length, reason, createdAt: new Date(this.#o.now()).toISOString(), store: target.ref };
    await this.#record(row, target);
    this.#o.audit(`env:${env.envId}`, `snapshots.upload:${id}`, env.envId, "ok");
    // Keep each environment to its newest `keep` automatic ones at once (named ones are kept until deleted);
    // age-based expiry is the reaper's. One just taken for a name the broker is about to give it is kept too.
    // One in another kind of store is not this broker's to delete: it waits for that store, as in prune().
    const all = await this.#reachable((await this.#o.store.listSnapshots(env.envId)).filter((s) => !s.name && s.id !== id));
    // With the owner's hosted quota used up, automatic snapshots keep only the newest (nothing named is touched).
    const full = target.ref === HOSTED && (await this.#o.stores.quota(env.owner))?.level === "full";
    const keep = full ? 1 : this.#o.policy.snapshots.keep;
    // A manual one is the broker's request for a named snapshot or a fork: it does not take an automatic one's place.
    const pruned = all.slice(reason === "manual" ? keep : keep - 1);
    // One whose store fails is kept, saying why, and this upload still stands.
    for (const old of pruned) await this.#removeOrKeep(old);
    // A light fork's starting copy (its restoreFrom, reason `fork`) was the source's state; once the fork has
    // restored it and then has one of its own (the one taken as it is deleted included), it goes, rather than
    // sit outside any quota for the retention period. A fork that never restored it, or was deleted before any
    // of its own, keeps it as its only point to resume from. Any other snapshot it restored is the user's own.
    const start = env.restoreFrom && env.restoreFrom === env.restoredFrom && !pruned.some((s) => s.id === env.restoreFrom) ? all.find((s) => s.id === env.restoreFrom) : undefined;
    if (start && start.reason === "fork" && start.createdAt <= row.createdAt) await this.#removeOrKeep(start);
    return snapshotView(row);
  }

  /**
   * Records an archive just put in `store`. Its bucket deleted meanwhile (which counts what it holds under a lock on
   * its row), it is refused and the archive goes again, rather than a row pointing at a bucket no longer set up.
   */
  async #record(row: SnapshotRow, target: Target, namedMax?: number): Promise<void> {
    try {
      await this.#o.store.insertSnapshot(row, namedMax, target.settings);
    } catch (error) {
      await target.store.delete(row.key).catch((cleanup: unknown) => {
        // Its record failed and its archive could not be taken back: it stays in the store with no row (review 6a r3).
        this.#o.logger?.warn("A snapshot's archive could not be deleted after its record failed; it remains in its store", { snapshot_ids: [row.id], env_id: row.envId, error_code: IsletError.wrap(cleanup).code });
      });
      if (error instanceof StoreGone) throw new IsletError("conflict", `the snapshot's bucket was ${error.changed ? "changed" : "removed"} while the snapshot was being stored; it was not kept`, { retryable: true });
      throw error;
    }
  }

  /** Removes a snapshot, or, when its store fails it, keeps it saying why (Snapshot.unreachable): false then. */
  async #removeOrKeep(row: SnapshotRow): Promise<boolean> {
    try {
      await this.#remove(row);
      return true;
    } catch (error) {
      if (!storeFailure(row, error)) throw error;
      await this.#keep(row, error);
      return false;
    }
  }

  async #keep(row: SnapshotRow, error: unknown): Promise<void> {
    const why = IsletError.wrap(error).message;
    await this.#o.store.setSnapshotUnreachable(row.id, why);
    this.#o.logger?.warn("A snapshot's store could not be reached to delete it; it is kept and tried again later", { snapshot_ids: [row.id], env_id: row.envId, error_code: IsletError.wrap(error).code });
  }

  /**
   * A named copy of a stored light snapshot (a paused environment's newest): the archive is copied, so
   * pruning the automatic one never takes the named one with it.
   */
  /** Those of `rows` whose store can be reached from here: one in a store not set up now waits for it, never deleted blind. */
  async #reachable(rows: SnapshotRow[]): Promise<SnapshotRow[]> {
    const here = await Promise.all(rows.map((row) => this.#here(row)));
    return rows.filter((_, i) => here[i]);
  }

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
    // It goes where the environment it is for keeps its snapshots (a fork's may be another owner's).
    const env = await this.#o.store.getEnv(envId);
    const target = await this.#o.stores.choose(env ?? { owner, providerScope: "shared", providerOwner: "", provider: "" });
    // Its size is known before it is copied: refused at once when it would not fit.
    if (name) await this.#o.stores.mustFit(target, owner, `saving snapshot ${name}`, source.size);
    const body = await this.#archive(source);
    const id = newSnapshotId();
    const key = `${sha256(owner).slice(0, 16)}/${envId}/${id}.tar.gz`;
    await target.store.put(key, body);
    const row: SnapshotRow = { id, envId, owner, key, size: body.length, reason, createdAt: new Date(this.#o.now()).toISOString(), ...(name ? { name } : {}), store: target.ref };
    try {
      await this.#record(row, target, namedMax);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new IsletError("conflict", `the environment already has a snapshot named ${name}`, { path: "name" });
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
      if ((error as { code?: string }).code === "23505") throw new IsletError("conflict", `the environment already has a snapshot named ${row.name}`, { path: "name" });
      throw error;
    }
    return full;
  }

  /** GET /v1/environment/snapshot: the snapshot this environment was created to restore, if any. */
  /**
   * The archive an environment restores from, as it is read: a restore holds a chunk of it at a time, not the
   * archive (review 6a N9). Undefined when the environment has nothing to restore.
   */
  async restoreFor(authorization: string | undefined): Promise<(ArchiveStream & { served(): Promise<void> }) | undefined> {
    const env = await this.#o.envFromToken(authorization, {});
    if (!env.restoreFrom) return undefined;
    // Whose it is was checked when restoreFrom was set (a create's restoreFrom, a resume, a restore, a fork): only
    // the broker sets it, after the caller's role on the snapshot's environment allowed it.
    const row = await this.#o.store.getSnapshot(env.restoreFrom);
    if (!row) throw new RestoreGone(`the snapshot to restore (${env.restoreFrom}) was deleted`);
    const archive = await this.#stream(row).catch((error: unknown) => {
      throw error instanceof IsletError && error.code === "not_found" ? new RestoreGone(error.message) : error;
    });
    // Called once the whole archive has gone out (review 6a r3 S1): only then may a fork's starting copy go, once it
    // has one of its own. A restore cut off partway leaves it, for the environment to ask again.
    const served = async () => {
      if (env.restoredFrom !== row.id) await this.#o.store.setRestoredFrom(env.envId, row.id);
      this.#o.audit(`env:${env.envId}`, `snapshots.restore:${row.id}`, env.envId, "ok");
    };
    return { ...archive, served };
  }

  list(envId: string): Promise<SnapshotRow[]> {
    return this.#o.store.listSnapshots(envId);
  }

  async get(id: string): Promise<SnapshotRow | undefined> {
    return this.#o.store.getSnapshot(id);
  }

  /**
   * Deletes a snapshot and its archive. When its store fails the delete (a bucket whose keys stopped working), it
   * is kept, marked with why, and the error is thrown: fix the store (PATCH /v1/stores) and delete it again, or
   * forget it.
   */
  async remove(row: SnapshotRow): Promise<void> {
    try {
      await this.#remove(row);
    } catch (error) {
      if (storeFailure(row, error)) await this.#keep(row, error);
      throw error;
    }
  }

  /**
   * Forgets a snapshot without reaching its archive: the row goes, and the archive may stay in its store (the
   * owner's bucket, or the provider's disk snapshot) for them to remove there. Only for one whose store failed it: a
   * delete that store refused (`unreachable`), or a bucket no longer set up here. Never for the hosted store or the
   * broker's own, whose archives are Islet's to delete: forgetting one there would free quota and keep the bytes.
   */
  async forget(row: SnapshotRow): Promise<string> {
    const why = await this.#unforgettable(row);
    if (why) throw new IsletError("conflict", why, { retryable: false });
    await this.#o.store.deleteSnapshot(row.id);
    if (row.kind === "disk") return `forgot snapshot ${row.id}; its disk snapshot may remain on its provider`;
    return `forgot snapshot ${row.id}; its archive may remain in ${await this.#label(row)}, at ${row.key}`;
  }

  /** Why `row` cannot be forgotten, if it cannot. */
  async #unforgettable(row: SnapshotRow): Promise<string | undefined> {
    const remove = "delete it instead";
    if (row.kind === "disk") return row.unreachable ? undefined : `snapshot ${row.id} can be reached on its provider: ${remove}`;
    if (!row.store?.startsWith("bucket:")) return `snapshot ${row.id} is in ${await this.#label(row)}, which Islet deletes from itself: ${remove}`;
    if (row.unreachable || !(await this.#here(row))) return undefined;
    return `snapshot ${row.id}'s bucket has not failed to delete it: ${remove}, and forget it only if that fails`;
  }

  /**
   * As its environment is deleted: removes `row`, or keeps it (false), audited, when its archive is in another kind
   * of store or its store cannot be reached (marked unreachable). It stays listed with the deleted environment,
   * kept, and is deleted like any kept snapshot once that store works again, or forgotten.
   */
  async removeWithEnv(row: SnapshotRow): Promise<boolean> {
    if (await this.#here(row)) {
      if (await this.#removeOrKeep(row)) return true;
      this.#o.audit(`env:${row.envId}`, `snapshots.keep:${row.id}`, row.envId, "its store could not be reached");
      return false;
    }
    this.#o.audit(`env:${row.envId}`, `snapshots.keep:${row.id}`, row.envId, `in the ${row.store} store`);
    return false;
  }

  async #remove(row: SnapshotRow): Promise<void> {
    if (row.kind === "disk") {
      if (!this.#o.deleteDisk) throw new IsletError("internal", "this broker cannot delete disk snapshots");
      await this.#o.deleteDisk(row);
    } else {
      // Deleting the row alone would strand the archive in the other store, so neither goes.
      await (await this.#storeOf(row, "delete")).delete(row.key);
    }
    await this.#o.store.deleteSnapshot(row.id);
  }

  /** Delete what retention and `keep` no longer cover. Returns the ids removed. */
  async prune(): Promise<string[]> {
    const { retention, keep } = this.#o.policy.snapshots;
    const before = new Date(this.#o.now() - durationMs(retention)).toISOString();
    const rule = this.#o.deletedRule?.();
    // One in another store waits until that store is configured again.
    const expired = await this.#reachable(await this.#o.store.expiredSnapshots(before, keep, rule && { now: new Date(this.#o.now()).toISOString(), rule }));
    // Each on its own: one whose store fails (a bucket whose keys stopped working) is kept, saying why, and logged,
    // and the rest are still pruned. One already known unreachable is tried again on each pass.
    const removed: string[] = [];
    for (const row of expired) {
      try {
        if (await this.#removeOrKeep(row)) removed.push(row.id);
      } catch (error) {
        this.#o.logger?.warn("Could not prune a snapshot; it is kept and tried again on the next pass", { snapshot_ids: [row.id], env_id: row.envId, error_code: IsletError.wrap(error).code });
      }
    }
    return removed;
  }
}
