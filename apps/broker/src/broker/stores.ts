import { z } from "zod";
import { randomBytes } from "node:crypto";
import { IsletError, sortStorage, StorageSort, storeLabel, StoreInput, StoreUpdate, type StorageItem, type StorageQuota, type StorageUsage, type StoreTestResult, type StoreView } from "@islet/protocol";
import { parseOrThrow, parseSize } from "@islet/core";
import { addPersonal, addSecrets } from "@islet/telemetry";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { allowList, checkedFetch, SMALL_ANSWER } from "./outbound.ts";
import { withinLimits } from "./scopes.ts";
import { s3Store, storeLocation, type S3Credentials, type S3StoreOptions, type SnapshotStore } from "./snapshot-store.ts";
import type { AgentSnapshotStore } from "@islet/protocol";
import type { EnvRow, SnapshotStoreRow, Store } from "./store.ts";

/**
 * Where light snapshots go (next.md section 9, "Snapshot stores"), chosen per environment: its provider's bucket when
 * the provider has one and the environment is the provider's owner's (an org's environment on a member's provider
 * goes to the org's store, not the member's); else its owner's bucket (a person's, or their org's, POST /v1/stores);
 * else the hosted store, in cloud mode (billing.md); else the broker's own `snapshots.store`. Each snapshot row
 * records the store it went to, by an id never reused (`bucket:<id>`), and is read and deleted there. A bucket that
 * holds snapshots cannot be removed, nor its bucket or prefix changed, nor a provider whose bucket holds some; a
 * provider's bucket is recorded as it was, so changing its settings leaves earlier snapshots where they are.
 *
 * Every store that is not the broker's own is reached at an address a person chose: through outbound.ts's checks
 * (public addresses only, unless `snapshots.stores.allowPrivate` names them; the address checked is the one dialled).
 * Their names, buckets, endpoints and keys are kept out of telemetry.
 */

/** What the broker's own store and the hosted one are called on snapshot rows (their kind, as before stores were routed). */
export const HOSTED = "hosted";
const bucketRef = (id: string) => `bucket:${id}`;
/** An agent's store on a snapshot row: its location (what makes two stores one place) and its name in agent.yaml. */
export const agentRef = (store: Pick<AgentSnapshotStore, "location" | "name">) => `agent:${store.location}/${store.name}`;
const agentRefParts = (ref: string | undefined) => {
  const match = ref ? /^agent:([0-9a-f]{32})\/(.+)$/.exec(ref) : null;
  return match ? { location: match[1]!, name: match[2]! } : undefined;
};

/** Light snapshots are off for this environment: why, and what to configure. */
export class NoSnapshotStore extends IsletError {
  constructor(message: string) {
    super("policy_denied", message, { retryable: false });
  }
}

/** The agent an environment's provider runs on, and its snapshot store if it keeps one. */
export interface EnvAgent {
  id: string;
  name: string;
  store?: AgentSnapshotStore | undefined;
  /** Where its environments put and get their snapshots (agent.yaml `snapshots.url`), with a store. */
  snapshotUrl?: string | undefined;
}
/** At this share of a quota, owners are warned; at 1, saves and archives are refused. */
const WARNING_AT = 0.8;
/** GET /v1/storage's page size, unless asked for fewer. */
const STORAGE_PAGE = 200;

/** Where a page of GET /v1/storage ended: the sort, and the last item's place in it. */
const StorageCursor = z.object({ s: StorageSort, b: z.number(), n: z.string(), c: z.number(), l: z.string(), e: z.string() });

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
  /** The most an archive's GET from a person's bucket reads (the policy's snapshot maxSize plus slack); SMALL_ANSWER by default. */
  archiveMax?: () => number;
  /** The agent an environment's provider runs on (undefined: it runs on none). */
  agentOf?: (env: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">) => Promise<EnvAgent | undefined>;
  /** An agent of `owner`'s with a store at `location`, as a store the control plane can delete and copy in (by calls). */
  agentStore?: (owner: string, location: string) => Promise<SnapshotStore | undefined>;
  /** `agent-only`: no archive passes through the control plane, so light snapshots live in agents' stores alone. */
  custody?: "broker" | "agent-only";
  /** What a refusal under agent-only custody says for an environment on no agent. */
  agentOnlyMessage?: string;
}

/** Where an archive goes: the reference recorded on its row, and the store. */
export interface Target {
  ref: string;
  store: SnapshotStore;
  /** A bucket's settings as the archive is put with them: it is recorded only while they are still the bucket's. */
  settings?: SnapshotStoreRow["settings"];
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

  /**
   * Where a new archive of this environment goes. On an agent with a store: that store (the environment puts it
   * there through the agent). Under agent-only custody, nowhere else: an environment on no agent, or on one without
   * a store, is refused saying what to configure.
   */
  async choose(env: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">, options: { notAgent?: boolean } = {}): Promise<Target> {
    const agent = options.notAgent ? undefined : await this.agentOf(env);
    if (agent?.store) {
      const ref = agentRef(agent.store);
      const store = await this.open(ref, env.owner);
      return { ref, store: store ?? unreadable(ref) };
    }
    if (this.#o.custody === "agent-only") {
      throw new NoSnapshotStore(
        agent
          ? `provider ${env.provider} runs on agent ${agent.name} (${agent.id}), which keeps no snapshot store, and this control plane keeps no archives (agents.custody: agent-only): add a snapshots section to that agent's agent.yaml (docs/agent.md, "Snapshots") and restart it`
          : (this.#o.agentOnlyMessage ?? "light snapshots are off on this control plane (agents.custody: agent-only)"),
      );
    }
    // A provider's bucket is its owner's: only their own environments' snapshots go there.
    if (env.providerScope === "user" && env.providerOwner === env.owner) {
      const bucket = await this.#o.providerBucket(env.providerOwner, env.provider);
      if (bucket) {
        const { credentials, ...settings } = bucket;
        const row = await this.#o.store.providerSnapshotStore(env.providerOwner, env.provider, providerSettings(settings), credentials() as S3Credentials);
        return { ref: bucketRef(row.id), store: this.#bucket(row), settings: row.settings };
      }
    }
    if (this.#o.config.snapshots.stores.enabled) {
      const [bucket] = await this.#o.store.listSnapshotStores([env.owner]);
      if (bucket) return { ref: bucketRef(bucket.id), store: this.#bucket(bucket), settings: bucket.settings };
    }
    if (this.hostedEnabled) return { ref: HOSTED, store: this.#o.hosted! };
    return { ref: this.ownRef, store: this.#o.own };
  }

  /** The agent `env`'s provider runs on, if any, with its store if it keeps one. */
  async agentOf(env: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">): Promise<EnvAgent | undefined> {
    return this.#o.agentOf?.(env);
  }

  /** agent-only custody: no archive passes through the control plane. */
  get agentOnly(): boolean {
    return this.#o.custody === "agent-only";
  }

  /** Whether the control plane reads and writes `ref`'s archives itself (not only through an agent's calls). */
  async readable(ref: string | undefined, owner: string): Promise<boolean> {
    const store = await this.open(ref, owner);
    return store !== undefined && store.kind !== "agent";
  }

  /**
   * Whether this environment's light snapshots have somewhere to go (choose would not refuse), and if not, why.
   */
  async why(env: Pick<EnvRow, "owner" | "providerScope" | "providerOwner" | "provider">): Promise<string | undefined> {
    try {
      await this.choose(env);
      return undefined;
    } catch (error) {
      if (error instanceof NoSnapshotStore) return error.message;
      throw error;
    }
  }

  /**
   * Where `ref`'s archives are, as a hash (storeLocation): an agent's store's, or a bucket's of the owner's.
   * Undefined for the broker's own store and the hosted one, which no agent reads.
   */
  async locationOf(ref: string | undefined): Promise<string | undefined> {
    const agent = agentRefParts(ref);
    if (agent) return agent.location;
    if (!ref?.startsWith("bucket:")) return undefined;
    const row = await this.#o.store.getSnapshotStoreById(ref.slice("bucket:".length));
    return row ? bucketLocation(row.settings) : undefined;
  }

  /** A bucket of `owner`'s at `location`, which the control plane reads and writes itself. */
  async #bucketAt(owner: string, location: string): Promise<SnapshotStore | undefined> {
    if (this.#o.custody === "agent-only") return undefined;
    const row = (await this.#o.store.listSnapshotStores([owner])).find((each) => bucketLocation(each.settings) === location);
    return row ? this.#bucket(row) : undefined;
  }

  /** The store a reference names, or undefined when it is not set up here (any more): its archives wait for it. */
  async open(ref: string | undefined, owner?: string): Promise<SnapshotStore | undefined> {
    const agent = agentRefParts(ref);
    if (agent) {
      if (!owner) return undefined;
      // The same place configured as the owner's bucket here: read and written directly. Else through an agent.
      return (await this.#bucketAt(owner, agent.location)) ?? (await this.#o.agentStore?.(owner, agent.location));
    }
    if (!ref || ref === this.ownRef) return this.#o.own;
    if (ref === HOSTED) return this.#o.hosted;
    if (!ref.startsWith("bucket:")) return undefined;
    const row = await this.#o.store.getSnapshotStoreById(ref.slice("bucket:".length));
    if (!row) return undefined;
    if (row.provider) {
      // The provider's keys now, while its bucket is still the one this row records (keys rotate).
      const live = await this.#o.providerBucket(row.owner, row.provider).catch(() => undefined);
      if (live) {
        const { credentials, ...settings } = live;
        if (JSON.stringify(providerSettings(settings)) === JSON.stringify(row.settings)) return this.#bucket({ ...row, credentials: credentials() as S3Credentials });
      }
    }
    return this.#bucket(row);
  }

  /** How people read these references: a bucket by its name (`Bucket team-archive`, `Provider lab's bucket`). */
  async labels(refs: readonly (string | undefined)[]): Promise<Map<string, string>> {
    const ids = [...new Set(refs.filter((ref): ref is string => !!ref?.startsWith("bucket:")).map((ref) => ref.slice("bucket:".length)))];
    const rows = new Map((await this.#o.store.listSnapshotStoresById(ids)).map((row) => [row.id, row]));
    const labels = new Map<string, string>();
    for (const ref of refs) {
      const row = ref?.startsWith("bucket:") ? rows.get(ref.slice("bucket:".length)) : undefined;
      labels.set(ref ?? "", row ? (row.provider ? `Provider ${row.provider}'s bucket` : `Bucket ${row.name}`) : ref?.startsWith("bucket:") ? "A removed bucket" : storeLabel(ref || undefined));
    }
    return labels;
  }

  async label(ref: string | undefined): Promise<string> {
    return (await this.labels([ref])).get(ref ?? "")!;
  }

  /** Whether a provider's buckets still hold snapshots (it cannot be deleted then), and forgets the empty ones. */
  async providerDeleting(owner: string, provider: string): Promise<void> {
    const held = await this.#o.store.snapshotsInProviderStores(owner, provider);
    if (held) throw new IsletError("conflict", `provider ${provider}'s bucket still holds ${held} snapshot${held === 1 ? "" : "s"}; delete them (Storage page) first`, { retryable: false });
    await this.#o.store.deleteProviderStores(owner, provider);
  }

  #bucket(row: SnapshotStoreRow): SnapshotStore {
    return this.#s3({ ...row.settings, credentials: () => row.credentials }, row);
  }

  /** A person's bucket, reached through the outbound checks; what names it is kept out of telemetry by whoever uses it. */
  #s3(options: Omit<S3StoreOptions, "fetch" | "now">, row?: Pick<SnapshotStoreRow, "owner" | "name">): SnapshotStore {
    if (options.prefix?.split("/").some((part) => part === "." || part === "..")) throw new IsletError("invalid_spec", "a bucket's prefix cannot hold . or .. folders", { path: "prefix" });
    // A person's bucket has keys of its own, never temporary ones.
    const credentials = options.credentials() as S3Credentials;
    const names = [options.bucket, options.endpoint, new URL(options.endpoint).host, ...(options.prefix ? [options.prefix] : []), ...(row ? [row.owner, row.name] : [])];
    addPersonal(names);
    addSecrets([credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken]);
    // What it reads of an answer is capped: an archive at the policy's size, anything else (an error) at SMALL_ANSWER.
    const raw = s3Store({ ...options, maxBytes: options.maxBytes ?? this.#o.archiveMax?.() ?? SMALL_ANSWER, fetch: this.#fetch, now: this.#o.now });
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
   * with quota_exceeded when its owner's quota is used up, or would be by `bytes` more (its size, when known),
   * saying how much to free and where.
   */
  async mustFit(target: Pick<Target, "ref">, owner: string, what: string, bytes = 0): Promise<void> {
    if (target.ref !== HOSTED) return;
    const quota = await this.quota(owner);
    if (!quota || (quota.level !== "full" && quota.usedBytes + bytes <= quota.limitBytes)) return;
    const over = quota.usedBytes + bytes - quota.limitBytes;
    throw new IsletError(
      "quota_exceeded",
      `${what} needs ${bytes ? `${gb(bytes)} of ` : ""}hosted snapshot storage, and it is ${quota.level === "full" ? "full" : "too full"}: ${gb(quota.usedBytes)} of ${gb(quota.limitBytes)} used. Free at least ${gb(Math.max(1, over || 1))} on the Storage page (/storage), or add a bucket of your own.`,
      { retryable: false },
    );
  }

  /** After a save went in: over the owner's hosted quota after all (saves racing), throws as mustFit does. */
  async stillFits(ref: string | undefined, owner: string, what: string): Promise<void> {
    if (ref !== HOSTED) return;
    const quota = await this.quota(owner);
    if (!quota || quota.usedBytes <= quota.limitBytes) return;
    throw new IsletError("quota_exceeded", `${what} would take hosted snapshot storage past its quota: ${gb(quota.usedBytes)} of ${gb(quota.limitBytes)}. Free at least ${gb(quota.usedBytes - quota.limitBytes)} on the Storage page (/storage), or add a bucket of your own.`, { retryable: false });
  }

  readonly #saving = new Map<string, Promise<unknown>>();

  /**
   * Runs `fn` after any other save of `owner`'s: saves against one quota go one at a time, on this broker (in memory,
   * so they do not each hold a database connection while they wait) and across brokers on one database (an advisory
   * lock on the owner).
   */
  async exclusive<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const before = this.#saving.get(owner) ?? Promise.resolve();
    const locked = () => this.#o.store.exclusive(`hosted-saves:${owner}`, fn);
    const run = before.then(locked, locked);
    const settled = run.catch(() => undefined);
    this.#saving.set(owner, settled);
    try {
      return await run;
    } finally {
      if (this.#saving.get(owner) === settled) this.#saving.delete(owner);
    }
  }

  // ---- Buckets people and orgs add (/v1/stores) ----

  /** Whose stores `user` may change: their own, and with `org`, that org's when they administer it. */
  async #owner(user: Principal, org: string | undefined): Promise<string> {
    if (!this.#o.config.snapshots.stores.enabled) throw new IsletError("forbidden", "this broker does not take buckets of your own (snapshots.stores.enabled)");
    if (!org) return user.id;
    const role = user.admin ? "owner" : (await this.#o.memberships(user.id)).get(org);
    if (!role) throw new IsletError("not_found", `no org ${org}`, { path: "org" });
    if (role === "member") throw new IsletError("forbidden", `only an admin of ${org} can change its buckets`, { path: "org" });
    return `org:${org}`;
  }

  /** GET /v1/stores: the caller's buckets, and those of every org they are in (members see where their snapshots go). */
  async list(user: Principal): Promise<StoreView[]> {
    const orgs = await this.#o.memberships(user.id);
    const rows = await this.#o.store.listSnapshotStores([user.id, ...[...orgs.keys()].map((slug) => `org:${slug}`)]);
    const counts = await this.#o.store.snapshotsInStores(rows.map((row) => bucketRef(row.id)));
    return rows.map((row) => this.#view(row, counts.get(bucketRef(row.id))));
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
      if (existing) throw new IsletError("conflict", `${owner === user.id ? "you" : input.org} already ${owner === user.id ? "have" : "has"} bucket ${existing.name}; remove it first`, { path: "name", retryable: false });
      const result = await this.#test(input);
      if (!result.ok) throw new IsletError("invalid_spec", `the bucket did not work: ${result.checks.find((c) => !c.ok)?.message ?? "a check failed"}`, { path: "bucket" });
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

  /**
   * PATCH /v1/stores/{name}[?org=]: new keys (rotated at the bucket) or settings, tested (a put, get and delete)
   * before anything is saved. A bucket that holds snapshots keeps its bucket and prefix: they are where they are.
   * Its snapshots whose deletes failed are tried again from then on.
   */
  async update(user: Principal, name: string, org: string | undefined, body: unknown): Promise<StoreView> {
    const input = parseOrThrow(StoreUpdate, body, "store");
    return this.#o.audited(user.id, `stores.update:${name}`, async () => {
      const owner = await this.#owner(user, org);
      const row = await this.#o.store.getSnapshotStore(owner, name);
      if (!row) throw new IsletError("not_found", `no bucket ${name}`);
      const settings = {
        endpoint: (input.endpoint ?? row.settings.endpoint).replace(/\/$/, ""),
        region: input.region ?? row.settings.region,
        bucket: input.bucket ?? row.settings.bucket,
        prefix: input.prefix ?? row.settings.prefix,
        forcePathStyle: input.forcePathStyle ?? row.settings.forcePathStyle,
      };
      const credentials = { accessKeyId: input.accessKeyId ?? row.credentials.accessKeyId, secretAccessKey: input.secretAccessKey ?? row.credentials.secretAccessKey };
      // Where its archives are: none of it changes while it holds any, or they could no longer be read. Checked here,
      // and again under a lock on its row as it is saved.
      const moved = PLACE.find((key) => settings[key] !== row.settings[key]);
      const holds = (count: number) => {
        if (count && moved) throw new IsletError("conflict", `bucket ${name} holds ${count} snapshot${count === 1 ? "" : "s"}, so where it is (endpoint, region, bucket, folder, path style) stays; delete them first, or add the new place as another owner's bucket`, { path: moved, retryable: false });
      };
      holds((await this.#o.store.snapshotsInStores([bucketRef(row.id)])).get(bucketRef(row.id))?.snapshots ?? 0);
      const result = await this.#test({ ...settings, ...credentials });
      if (!result.ok) throw new IsletError("invalid_spec", `the bucket did not work, so nothing changed: ${result.checks.find((c) => !c.ok)?.message ?? "a check failed"}`, { path: "bucket" });
      const updated = await this.#o.store.updateSnapshotStore(row.id, row.settings, settings, credentials, holds);
      if (!updated) throw new IsletError("not_found", `no bucket ${name}`);
      if (updated === "changed") throw new IsletError("conflict", `bucket ${name} was changed by someone else meanwhile; nothing changed: try again`, { retryable: true });
      await this.#o.store.clearUnreachable(bucketRef(row.id));
      return this.#view(updated, (await this.#o.store.snapshotsInStores([bucketRef(row.id)])).get(bucketRef(row.id)));
    });
  }

  /** DELETE /v1/stores/{name}[?org=]: refused while it holds snapshots, which would have nowhere to be read from. */
  async delete(user: Principal, name: string, org: string | undefined): Promise<void> {
    await this.#o.audited(user.id, `stores.delete:${name}`, async () => {
      const owner = await this.#owner(user, org);
      const row = await this.#o.store.getSnapshotStore(owner, name);
      if (!row) throw new IsletError("not_found", `no bucket ${name}`);
      // Counted under a lock on its row: a snapshot being recorded in it now is either counted or refused.
      const held = await this.#o.store.deleteSnapshotStore(row.id);
      if (held) throw new IsletError("conflict", `bucket ${name} still holds ${held} snapshot${held === 1 ? "" : "s"}; delete them (Storage page) first`, { retryable: false });
    });
  }

  async #test(input: Pick<ReturnType<typeof StoreInput.parse>, "endpoint" | "region" | "bucket" | "prefix" | "forcePathStyle" | "accessKeyId" | "secretAccessKey">): Promise<StoreTestResult> {
    // Its test object is small: so is all it reads.
    const store = this.#s3({ endpoint: input.endpoint, region: input.region, bucket: input.bucket, prefix: input.prefix, forcePathStyle: input.forcePathStyle, maxBytes: SMALL_ANSWER, credentials: () => ({ accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey }) });
    const key = `.islet-check/${randomBytes(6).toString("hex")}`;
    const body = Buffer.from("islet store check");
    const checks: StoreTestResult["checks"] = [];
    const step = async (name: string, ok: string, run: () => Promise<boolean | void>) => {
      if (checks.some((c) => !c.ok)) return checks.push({ name, ok: false, message: "skipped: an earlier step failed" });
      try {
        const passed = (await run()) !== false;
        checks.push({ name, ok: passed, message: passed ? ok : "the object read back differs from the one written" });
      } catch (error) {
        checks.push({ name, ok: false, message: IsletError.wrap(error).message });
      }
    };
    await step("write", "wrote a test object", () => store.put(key, body));
    await step("read", "read it back", async () => (await store.get(key))?.equals(body) === true);
    await step("delete", "deleted it", () => store.delete(key));
    return { ok: checks.every((c) => c.ok), testedAt: new Date(this.#o.now()).toISOString(), checks };
  }

  #view(row: SnapshotStoreRow, held: { snapshots: number; bytes: number } | undefined): StoreView {
    return { id: row.id, name: row.name, kind: "s3", owner: row.owner, ref: bucketRef(row.id), ...row.settings, createdAt: row.createdAt, snapshots: held?.snapshots ?? 0, bytes: held?.bytes ?? 0 };
  }

  // ---- Storage usage (GET /v1/storage) ----

  /**
   * Every environment the caller owns or administers (within their token's limits, as GET /v1/environments), with
   * what its snapshots take, sorted, a page at a time; and the hosted quotas and the total, of all of them.
   */
  async usage(user: Principal, query: { sort?: unknown; limit?: unknown; cursor?: unknown }): Promise<StorageUsage> {
    const parsed = parseOrThrow(
      z.object({ sort: StorageSort.default("size"), limit: z.coerce.number().int().min(1).max(STORAGE_PAGE).default(STORAGE_PAGE), cursor: z.string().max(2000).optional() }),
      { sort: query.sort ?? undefined, limit: query.limit ?? undefined, cursor: query.cursor ?? undefined },
      "query",
    );
    const { sort, limit } = parsed;
    const cursor = parsed.cursor === undefined ? undefined : decodeCursor(this.#o.store.unseal(parsed.cursor), sort);
    const orgs = await this.#o.memberships(user.id);
    const rows = (await this.#o.store.storageUsage(user.id, { all: [...orgs.keys()], admin: [...orgs].filter(([, role]) => role !== "member").map(([slug]) => slug) })).filter((row) => withinLimits(user.limits, row));
    // Their names are the user's: kept out of telemetry like any list of environments.
    addPersonal(rows.flatMap((row) => [row.name, row.owner]));
    const target = await this.choose({ owner: user.id, providerScope: "shared", providerOwner: "", provider: "" });
    const labels = await this.labels([...rows.flatMap((row) => row.stores.map((ref) => ref || undefined)), target.ref]);
    const all = sortStorage(
      rows.map((row) => ({
        envId: row.envId,
        name: row.name,
        owner: row.owner,
        state: row.state,
        snapshots: row.snapshots,
        bytes: row.bytes,
        diskSnapshots: row.diskSnapshots,
        stores: [...new Set(row.stores.map((ref) => labels.get(ref)!))],
        ...(row.lastSnapshotAt ? { lastSnapshotAt: row.lastSnapshotAt } : {}),
        ...(row.unreachable ? { unreachable: row.unreachable } : {}),
      })),
      sort,
    );
    const start = cursor ? all.findIndex((item) => sortStorage([cursor, item], sort)[0] === cursor && !sameItem(item, cursor)) : 0;
    const from = start < 0 ? all.length : start;
    const items = all.slice(from, from + limit);
    const last = items.at(-1);
    // Sealed: it holds the last item's name, which is the caller's to see, not anyone's who reads a URL it is in.
    const nextCursor = from + limit < all.length && last ? this.#o.store.seal(encodeCursor(sort, last)) : undefined;
    const owners = [...new Set([user.id, ...rows.map((row) => row.owner)])];
    const quotas = (await Promise.all(owners.map((owner) => this.quota(owner)))).filter((q): q is StorageQuota => !!q);
    return { items, totalBytes: all.reduce((sum, item) => sum + item.bytes, 0), quotas, defaultStore: labels.get(target.ref)!, ...(nextCursor ? { nextCursor } : {}) };
  }
}

/** What says where a bucket's archives are: fixed while it holds any. */
const PLACE = ["endpoint", "region", "bucket", "prefix", "forcePathStyle"] as const;

/** A provider bucket's settings as a store row keeps them (the same shape, so equal settings compare equal). */
/** A bucket's location (storeLocation): an agent's S3 store with the same endpoint, bucket and prefix is the same place. */
const bucketLocation = (settings: SnapshotStoreRow["settings"]) => storeLocation({ kind: "s3", endpoint: settings.endpoint, bucket: settings.bucket, prefix: settings.prefix ?? "" });

/** A store the control plane cannot reach at all (an agent's, with no live agent to ask): it refuses every use, saying so. */
function unreadable(ref: string): SnapshotStore {
  const refuse = async (): Promise<never> => {
    throw new IsletError("backend_unavailable", `no agent of yours with the snapshot store ${agentRefParts(ref)?.name ?? ref} is enrolled now; start one`, { retryable: true });
  };
  return { kind: "agent", put: refuse, get: refuse, delete: refuse, prepare: async () => undefined, check: async () => undefined, copy: refuse };
}

const providerSettings = (s: Omit<S3StoreOptions, "fetch" | "now" | "credentials">): SnapshotStoreRow["settings"] => ({ endpoint: s.endpoint.replace(/\/$/, ""), region: s.region, bucket: s.bucket, prefix: s.prefix ?? "", forcePathStyle: s.forcePathStyle ?? true });

const sameItem = (a: StorageItem, b: StorageItem) => a.envId === b.envId;

/**
 * Where a page ended: the last item's sort keys. Paging is by those keys, so an environment whose size changed between
 * pages may be listed twice or not at all on a size sort (documented in architecture.md); the totals are always whole.
 */
function encodeCursor(sort: StorageSort, item: StorageItem): string {
  return JSON.stringify({ s: sort, b: item.bytes, n: item.name, c: item.snapshots + item.diskSnapshots, l: item.lastSnapshotAt ?? "", e: item.envId });
}

/** The last item of the page before, as a StorageItem that sorts where it did. */
function decodeCursor(text: string | undefined, sort: StorageSort): StorageItem {
  let parsed: z.infer<typeof StorageCursor> | undefined;
  try {
    parsed = StorageCursor.parse(JSON.parse(text ?? ""));
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.s !== sort) throw new IsletError("invalid_spec", "cursor must be the nextCursor of an earlier answer with the same sort", { path: "cursor" });
  return { envId: parsed.e, name: parsed.n, owner: "", state: "", snapshots: parsed.c, diskSnapshots: 0, bytes: parsed.b, stores: [], ...(parsed.l ? { lastSnapshotAt: parsed.l } : {}) };
}

const gb = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
