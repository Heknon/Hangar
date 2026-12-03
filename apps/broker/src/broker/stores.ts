import { z } from "zod";
import { randomBytes } from "node:crypto";
import { HangarError, sortStorage, StorageSort, storeLabel, StoreInput, type StorageQuota, type StorageUsage, type StoreTestResult, type StoreView } from "@hangar/protocol";
import { parseOrThrow, parseSize } from "@hangar/core";
import { addPersonal, addSecrets } from "@hangar/telemetry";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { allowList, checkedFetch } from "./outbound.ts";
import { s3Store, type S3StoreOptions, type SnapshotStore } from "./snapshot-store.ts";
import type { EnvRow, SnapshotStoreRow, Store } from "./store.ts";

/**
 * Where light snapshots go (next.md section 9, "Snapshot stores"), chosen per environment: its provider's bucket when
 * the provider has one; else its owner's bucket (a person's, or their org's, POST /v1/stores); else the hosted store,
 * in cloud mode (billing.md); else the broker's own `snapshots.store`. Each snapshot row records the reference of the
 * store it went to, and is read and deleted there, so a later change to any of these never strands an archive.
 *
 * Every store that is not the broker's own is reached at an address a person chose: through outbound.ts's checks
 * (public addresses only, unless `snapshots.stores.allowPrivate` names them; the address checked is the one dialled).
 * Their names, buckets, endpoints and keys are kept out of telemetry.
 */

/** What the broker's own store and the hosted one are called on snapshot rows (their kind, as before stores were routed). */
export const HOSTED = "hosted";
const bucketRef = (owner: string, name: string) => `bucket:${owner}/${name}`;
const providerRef = (owner: string, name: string) => `provider:${owner}/${name}`;
/** At this share of a quota, owners are warned; at 1, saves and archives are refused. */
const WARNING_AT = 0.8;

export interface SnapshotStoresOptions {
  store: Store;
  config: BrokerConfig;
  audited: Audited;
  now: () => number;
  /** The broker's own store (`snapshots.store`). */
  own: SnapshotStore;
  /** The hosted store, in cloud mode when configured. */
  hosted?: SnapshotStore | undefined;
  /** The bucket of the user provider an environment runs on, when its kind has one. */
  providerBucket: (owner: string, name: string) => Promise<Omit<S3StoreOptions, "fetch" | "now"> | undefined>;
  memberships: (user: string) => Promise<Map<string, "owner" | "admin" | "member">>;
  /** How many members an org has: its hosted quota is `perSeat` times that. */
  seats: (slug: string) => Promise<number>;
  /**
   * The hosted quota of an owner (a user id or `org:<slug>`), in bytes. Defaults to broker.yaml's
   * `snapshots.hosted.quota`; the entitlements module (phase 8, `limit(subject, "hosted_storage_bytes")`) replaces it.
   */
  hostedLimit?: (owner: string) => Promise<number>;
  /** Wraps each store opened (tracing). */
  wrap?: (store: SnapshotStore) => SnapshotStore;
}

/** Where an archive goes: the reference recorded on its row, and the store. */
export interface Target {
  ref: string;
  store: SnapshotStore;
}

export class SnapshotStores {
  readonly #o: SnapshotStoresOptions;
  readonly #fetch: typeof fetch;

  constructor(options: SnapshotStoresOptions) {
    this.#o = options;
    this.#fetch = checkedFetch(allowList(options.config.snapshots.stores.allowPrivate));
  }

  /** The broker's own store's kind: the reference rows from before routing carry, and the default. */
  get ownRef(): string {
    return this.#o.own.kind;
  }

  get hostedEnabled(): boolean {
    return !!this.#o.hosted && this.#o.config.mode === "cloud";
  }

  /** Where a new archive of this environment goes. */
  async choose(env: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">): Promise<Target> {
    if (env.providerScope === "user") {
      const bucket = await this.#o.providerBucket(env.providerOwner, env.provider);
      if (bucket) return { ref: providerRef(env.providerOwner, env.provider), store: this.#s3(bucket) };
    }
    if (this.#o.config.snapshots.stores.enabled) {
      const [bucket] = await this.#o.store.listSnapshotStores([env.owner]);
      if (bucket) return { ref: bucketRef(bucket.owner, bucket.name), store: this.#bucket(bucket) };
    }
    if (this.hostedEnabled) return { ref: HOSTED, store: this.#o.hosted! };
    return { ref: this.ownRef, store: this.#o.own };
  }

  /** The store a reference names, or undefined when it is not set up here (any more): its archives wait for it. */
  async open(ref: string | undefined): Promise<SnapshotStore | undefined> {
    if (!ref || ref === this.ownRef) return this.#o.own;
    if (ref === HOSTED) return this.#o.hosted;
    const bucket = /^bucket:([^/]+)\/(.+)$/.exec(ref);
    if (bucket) {
      const row = await this.#o.store.getSnapshotStore(bucket[1]!, bucket[2]!);
      return row && this.#bucket(row);
    }
    const provider = /^provider:([^/]+)\/(.+)$/.exec(ref);
    if (provider) {
      const options = await this.#o.providerBucket(provider[1]!, provider[2]!);
      return options && this.#s3(options);
    }
    return undefined;
  }

  #bucket(row: SnapshotStoreRow): SnapshotStore {
    return this.#s3({ ...row.settings, credentials: () => row.credentials }, row);
  }

  /** A person's bucket, reached through the outbound checks; what names it is kept out of telemetry by whoever uses it. */
  #s3(options: Omit<S3StoreOptions, "fetch" | "now">, row?: Pick<SnapshotStoreRow, "owner" | "name">): SnapshotStore {
    const credentials = options.credentials();
    const names = [options.bucket, options.endpoint, new URL(options.endpoint).host, ...(options.prefix ? [options.prefix] : []), ...(row ? [row.owner, row.name] : [])];
    addPersonal(names);
    addSecrets([credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken]);
    const raw = s3Store({ ...options, fetch: this.#fetch, now: this.#o.now });
    const store = this.#o.wrap ? this.#o.wrap(raw) : raw;
    // Each call adds them to its caller's scope too, outside the span's own (the wrap): the error it throws is
    // logged after it returns, and with it whatever the caller then fails on (its row, naming the store).
    return {
      kind: store.kind,
      put: (key, body) => (this.#scope(names, credentials), store.put(key, body)),
      get: (key) => (this.#scope(names, credentials), store.get(key)),
      delete: (key) => (this.#scope(names, credentials), store.delete(key)),
      prepare: () => store.prepare(),
      check: (ms) => store.check(ms),
    };
  }

  #scope(names: string[], credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string | undefined }): void {
    addPersonal(names);
    addSecrets([credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken]);
  }

  // ---- The hosted store's quota ----

  async #limit(owner: string): Promise<number> {
    if (this.#o.hostedLimit) return this.#o.hostedLimit(owner);
    const quota = this.#o.config.snapshots.hosted?.quota ?? { personal: "1gb", perSeat: "25gb" };
    if (!owner.startsWith("org:")) return parseSize(quota.personal);
    return parseSize(quota.perSeat) * Math.max(1, await this.#o.seats(owner.slice(4)));
  }

  /** An owner's use of the hosted store against its quota; undefined when there is no hosted store. */
  async quota(owner: string): Promise<StorageQuota | undefined> {
    if (!this.hostedEnabled) return undefined;
    const [usedBytes, limitBytes] = await Promise.all([this.#o.store.bytesInStore(owner, HOSTED), this.#limit(owner)]);
    const level = usedBytes >= limitBytes ? "full" : usedBytes >= limitBytes * WARNING_AT ? "warning" : "ok";
    return { owner, usedBytes, limitBytes, level };
  }

  /**
   * Before a snapshot someone asked for (a named save, the archive pause level) goes to the hosted store: refused
   * with quota_exceeded when its owner's quota is used up, saying how much to free and where.
   */
  async mustFit(target: Pick<Target, "ref">, owner: string, what: string): Promise<void> {
    if (target.ref !== HOSTED) return;
    const quota = await this.quota(owner);
    if (quota?.level !== "full") return;
    throw new HangarError(
      "quota_exceeded",
      `${what} needs hosted snapshot storage, and it is full: ${gb(quota.usedBytes)} of ${gb(quota.limitBytes)} used. Free at least ${gb(quota.usedBytes - quota.limitBytes + 1)} on the Storage page (/storage), or add a bucket of your own.`,
      { retryable: false },
    );
  }

  // ---- Buckets people and orgs add (/v1/stores) ----

  /** Whose stores `user` may change: their own, and with `org`, that org's when they administer it. */
  async #owner(user: Principal, org: string | undefined): Promise<string> {
    if (!this.#o.config.snapshots.stores.enabled) throw new HangarError("forbidden", "this broker does not take buckets of your own (snapshots.stores.enabled)");
    if (!org) return user.id;
    const role = user.admin ? "owner" : (await this.#o.memberships(user.id)).get(org);
    if (!role) throw new HangarError("not_found", `no org ${org}`, { path: "org" });
    if (role === "member") throw new HangarError("forbidden", `only an admin of ${org} can change its buckets`, { path: "org" });
    return `org:${org}`;
  }

  /** GET /v1/stores: the caller's buckets, and those of every org they are in (members see where their snapshots go). */
  async list(user: Principal): Promise<StoreView[]> {
    const orgs = await this.#o.memberships(user.id);
    const rows = await this.#o.store.listSnapshotStores([user.id, ...[...orgs.keys()].map((slug) => `org:${slug}`)]);
    const counts = await this.#o.store.snapshotsInStores(rows.map((row) => bucketRef(row.owner, row.name)));
    return rows.map((row) => this.#view(row, counts.get(bucketRef(row.owner, row.name))));
  }

  /** POST /v1/stores:test: a put, a get and a delete of a small test object, each reported. Nothing is saved. */
  async test(user: Principal, body: unknown): Promise<StoreTestResult> {
    const input = parseOrThrow(StoreInput, body, "store");
    await this.#owner(user, input.org);
    return this.#test(input);
  }

  /** POST /v1/stores: saved once its test passes; one bucket per owner (where their snapshots go is never a guess). */
  async create(user: Principal, body: unknown): Promise<StoreView> {
    const input = parseOrThrow(StoreInput, body, "store");
    return this.#o.audited(user.id, `stores.create:${input.name}`, async () => {
      const owner = await this.#owner(user, input.org);
      const [existing] = await this.#o.store.listSnapshotStores([owner]);
      if (existing) throw new HangarError("conflict", `${owner === user.id ? "you" : input.org} already ${owner === user.id ? "have" : "has"} bucket ${existing.name}; remove it first`, { path: "name", retryable: false });
      const result = await this.#test(input);
      if (!result.ok) throw new HangarError("invalid_spec", `the bucket did not work: ${result.checks.find((c) => !c.ok)?.message ?? "a check failed"}`, { path: "bucket" });
      const row = await this.#o.store.insertSnapshotStore({
        owner,
        name: input.name,
        kind: "s3",
        settings: { endpoint: input.endpoint.replace(/\/$/, ""), region: input.region, bucket: input.bucket, prefix: input.prefix, forcePathStyle: input.forcePathStyle },
        credentials: { accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey },
        createdBy: user.id,
      });
      return this.#view(row, undefined);
    });
  }

  /** DELETE /v1/stores/{name}[?org=]: refused while it holds snapshots, which would have nowhere to be read from. */
  async delete(user: Principal, name: string, org: string | undefined): Promise<void> {
    await this.#o.audited(user.id, `stores.delete:${name}`, async () => {
      const owner = await this.#owner(user, org);
      const row = await this.#o.store.getSnapshotStore(owner, name);
      if (!row) throw new HangarError("not_found", `no bucket ${name}`);
      const held = (await this.#o.store.snapshotsInStores([bucketRef(owner, name)])).get(bucketRef(owner, name));
      if (held?.snapshots) throw new HangarError("conflict", `bucket ${name} still holds ${held.snapshots} snapshot${held.snapshots === 1 ? "" : "s"}; delete them (Storage page) first`, { retryable: false });
      await this.#o.store.deleteSnapshotStore(owner, name);
    });
  }

  async #test(input: ReturnType<typeof StoreInput.parse>): Promise<StoreTestResult> {
    const store = this.#s3({ endpoint: input.endpoint, region: input.region, bucket: input.bucket, prefix: input.prefix, forcePathStyle: input.forcePathStyle, credentials: () => ({ accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey }) });
    const key = `.hangar-check/${randomBytes(6).toString("hex")}`;
    const body = Buffer.from("hangar store check");
    const checks: StoreTestResult["checks"] = [];
    const step = async (name: string, ok: string, run: () => Promise<boolean | void>) => {
      if (checks.some((c) => !c.ok)) return checks.push({ name, ok: false, message: "skipped: an earlier step failed" });
      try {
        const passed = (await run()) !== false;
        checks.push({ name, ok: passed, message: passed ? ok : "the object read back differs from the one written" });
      } catch (error) {
        checks.push({ name, ok: false, message: HangarError.wrap(error).message });
      }
    };
    await step("write", "wrote a test object", () => store.put(key, body));
    await step("read", "read it back", async () => (await store.get(key))?.equals(body) === true);
    await step("delete", "deleted it", () => store.delete(key));
    return { ok: checks.every((c) => c.ok), testedAt: new Date(this.#o.now()).toISOString(), checks };
  }

  #view(row: SnapshotStoreRow, held: { snapshots: number; bytes: number } | undefined): StoreView {
    return { name: row.name, kind: "s3", owner: row.owner, ref: bucketRef(row.owner, row.name), ...row.settings, createdAt: row.createdAt, snapshots: held?.snapshots ?? 0, bytes: held?.bytes ?? 0 };
  }

  // ---- Storage usage (GET /v1/storage) ----

  /** Every environment the caller owns or administers, with what its snapshots take, sorted; and the hosted quotas. */
  async usage(user: Principal, query: { sort?: unknown }): Promise<StorageUsage> {
    const sort = parseOrThrow(z.object({ sort: StorageSort.default("size") }), { sort: query.sort ?? undefined }, "query").sort;
    const orgs = await this.#o.memberships(user.id);
    const rows = await this.#o.store.storageUsage(user.id, { all: [...orgs.keys()], admin: [...orgs].filter(([, role]) => role !== "member").map(([slug]) => slug) });
    // Their names are the user's: kept out of telemetry like any list of environments.
    addPersonal(rows.flatMap((row) => [row.name, row.owner]));
    const items = sortStorage(
      rows.map((row) => ({
        envId: row.envId,
        name: row.name,
        owner: row.owner,
        state: row.state,
        snapshots: row.snapshots,
        bytes: row.bytes,
        diskSnapshots: row.diskSnapshots,
        stores: [...new Set(row.stores.map((ref) => storeLabel(ref || undefined)))],
        ...(row.lastSnapshotAt ? { lastSnapshotAt: row.lastSnapshotAt } : {}),
      })),
      sort,
    );
    const owners = [...new Set([user.id, ...rows.map((row) => row.owner)])];
    const quotas = (await Promise.all(owners.map((owner) => this.quota(owner)))).filter((q): q is StorageQuota => !!q);
    const target = await this.choose({ owner: user.id, providerScope: "shared", providerOwner: "", provider: "" });
    return { items, totalBytes: items.reduce((sum, item) => sum + item.bytes, 0), quotas, defaultStore: storeLabel(target.ref) };
  }
}

const gb = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
