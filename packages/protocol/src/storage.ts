import { z } from "zod";
import { ChosenName } from "./console.ts";

/**
 * Where light snapshots are kept (next.md section 9, "Snapshot stores"), and how much they take (section 6,
 * "Storage usage").
 *
 * A snapshot's store is chosen per environment, in this order: its provider's bucket, when the provider has
 * one and the environment is its owner's; its owner's bucket (a person's, or their org's); the hosted store, in cloud
 * mode; else the broker's own (`snapshots.store` in broker.yaml). Each snapshot records the store it went to
 * (`Snapshot.store`). Store references:
 *
 * - `filesystem`, `s3`: the broker's own store, by its kind;
 * - `hosted`: the hosted store (cloud mode), with a quota per owner;
 * - `bucket:<id>`: a bucket a person or an org added (POST /v1/stores), or a provider's bucket as it was when a
 *   snapshot went to it. Ids are never reused: a new bucket of the same name holds none of an old one's snapshots.
 */

/**
 * POST /v1/stores: a bucket of your own (or, with `org`, your org's, by its admins) for your snapshots.
 * S3-compatible: AWS S3, MinIO, Ceph, Hetzner, DigitalOcean Spaces, Tigris, Cloudflare R2. The keys are
 * write-only. The broker writes, reads and deletes a test object before saving it.
 */
export const StoreInput = z.object({
  name: ChosenName,
  kind: z.literal("s3").default("s3"),
  /** https://s3.eu-west-1.amazonaws.com, https://minio.internal:9000 */
  endpoint: z.url({ protocol: /^https?$/ }).refine((value) => {
    const url = new URL(value);
    return !url.search && !url.hash && !url.username && !url.password;
  }, "an endpoint is an address, without a query, a fragment or credentials"),
  region: z.string().min(1).max(64).default("us-east-1"),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "an S3 bucket name: 3 to 63 lowercase letters, digits, dots and dashes"),
  /** Put before every key, e.g. `islet/`. No `.` or `..` folders: a key never leaves the bucket's own path. */
  prefix: z
    .string()
    .regex(/^([A-Za-z0-9._-]+\/)*$/, "folders ending in /, like islet/snapshots/")
    .refine((value) => !value.split("/").some((part) => part === "." || part === ".."), "no . or .. folders")
    .max(200)
    .default(""),
  /** The bucket in the path (MinIO, Ceph) rather than in the host name (AWS). */
  forcePathStyle: z.boolean().default(true),
  accessKeyId: z.string().min(1).max(256),
  secretAccessKey: z.string().min(1).max(1024),
  /** For an org's admins: the org's bucket, for the org's environments. */
  org: z.string().optional(),
});
export type StoreInput = z.input<typeof StoreInput>;

/**
 * PATCH /v1/stores/{name}[?org=]: new keys (rotated at the bucket), or new settings. Left out, a value stays. The
 * changed bucket is tested again (a put, get and delete) before anything is saved. The bucket and prefix of one that
 * holds snapshots cannot change: those snapshots are where they are.
 */
export const StoreUpdate = z
  .object({
    endpoint: StoreInput.shape.endpoint,
    // Without their defaults: one left out stays as it is.
    region: StoreInput.shape.region.unwrap(),
    bucket: StoreInput.shape.bucket,
    prefix: StoreInput.shape.prefix.unwrap(),
    forcePathStyle: StoreInput.shape.forcePathStyle.unwrap(),
    accessKeyId: StoreInput.shape.accessKeyId,
    secretAccessKey: StoreInput.shape.secretAccessKey,
  })
  .partial()
  .strict();
export type StoreUpdate = z.input<typeof StoreUpdate>;

/** GET /v1/stores → { items: StoreView[] }: yours, and those of the orgs you administer. Keys are never returned. */
export const StoreView = z.object({
  /** Never reused. */
  id: z.string().optional(),
  name: z.string(),
  kind: z.literal("s3"),
  /** `alice`, or `org:lab` for an org's. */
  owner: z.string(),
  /** The reference snapshots record (`bucket:<id>`). */
  ref: z.string(),
  endpoint: z.string(),
  region: z.string(),
  bucket: z.string(),
  prefix: z.string(),
  forcePathStyle: z.boolean(),
  createdAt: z.string(),
  /** How many snapshots it holds, and their bytes. */
  snapshots: z.number().int(),
  bytes: z.number(),
});
export type StoreView = z.infer<typeof StoreView>;

/** POST /v1/stores:test (and on save): each step of a put, get and delete of a small test object. */
export const StoreTestResult = z.object({
  ok: z.boolean(),
  testedAt: z.string(),
  checks: z.array(z.object({ name: z.string(), ok: z.boolean(), message: z.string() })),
});
export type StoreTestResult = z.infer<typeof StoreTestResult>;

/** One environment's snapshot storage. */
export const StorageItem = z.object({
  envId: z.string(),
  name: z.string(),
  /** `alice`, or `org:lab`. */
  owner: z.string(),
  /** Its state; `deleted` for one deleted with its snapshots kept. */
  state: z.string(),
  snapshots: z.number().int(),
  /** Compressed bytes of its light snapshots (disk ones are the provider's and not counted). */
  bytes: z.number(),
  diskSnapshots: z.number().int(),
  /** Which stores hold them, as people read them ("Hosted", "Bucket team-archive", "This Islet's store"). */
  stores: z.array(z.string()),
  lastSnapshotAt: z.string().optional(),
  /** Snapshots kept because their store could not be reached as they were to be deleted (Snapshot.unreachable). */
  unreachable: z.number().int().optional(),
});
export type StorageItem = z.infer<typeof StorageItem>;

/** Use of the hosted store against its quota, per owner who uses it. */
export const StorageQuota = z.object({
  owner: z.string(),
  usedBytes: z.number(),
  limitBytes: z.number(),
  /** `warning` from 80%; `full` at 100%: saves and archives are refused, automatic snapshots keep only the newest. */
  level: z.enum(["ok", "warning", "full"]),
});
export type StorageQuota = z.infer<typeof StorageQuota>;

/**
 * GET /v1/storage[?sort=size|name|snapshots|last][&limit=][&cursor=]: every environment you own or administer (live,
 * paused, archived, or deleted with snapshots kept), largest first by default, a page at a time (`nextCursor`).
 * `totalBytes` and `quotas` are for all of them, on every page.
 */
export const StorageUsage = z.object({
  items: z.array(StorageItem),
  totalBytes: z.number(),
  quotas: z.array(StorageQuota),
  /** Where a new snapshot of yours would go now. */
  defaultStore: z.string(),
  /** More environments: ask again with `cursor`. */
  nextCursor: z.string().optional(),
});
export type StorageUsage = z.infer<typeof StorageUsage>;
export const StorageSort = z.enum(["size", "name", "snapshots", "last"]);
export type StorageSort = z.infer<typeof StorageSort>;

/** Sorts storage rows: size and last largest/newest first, name and snapshots as people expect (A to Z, most first). */
export function sortStorage(items: readonly StorageItem[], sort: StorageSort = "size"): StorageItem[] {
  const by = {
    size: (a: StorageItem, b: StorageItem) => b.bytes - a.bytes,
    name: (a: StorageItem, b: StorageItem) => a.name.localeCompare(b.name),
    snapshots: (a: StorageItem, b: StorageItem) => b.snapshots + b.diskSnapshots - (a.snapshots + a.diskSnapshots),
    last: (a: StorageItem, b: StorageItem) => (b.lastSnapshotAt ?? "").localeCompare(a.lastSnapshotAt ?? ""),
  }[sort];
  return [...items].sort((a, b) => by(a, b) || a.name.localeCompare(b.name) || a.envId.localeCompare(b.envId));
}

/** How people read a store reference. */
export function storeLabel(ref: string | undefined): string {
  if (!ref || ref === "filesystem" || ref === "s3") return "This Islet's store";
  if (ref === "hosted") return "Hosted";
  if (ref === "provider") return "Provider disk";
  const bucket = /^bucket:(?:[^/]+)\/(.+)$/.exec(ref);
  if (bucket) return `Bucket ${bucket[1]}`;
  // By id: the broker names it (its rows know the bucket's name); without them, just a bucket.
  if (ref.startsWith("bucket:")) return "Bucket";
  const provider = /^provider:(?:[^/]*)\/(.+)$/.exec(ref);
  if (provider) return `Provider ${provider[1]}'s bucket`;
  // An agent's own store (docs/agent.md, "Snapshots"): its location, then its name in agent.yaml.
  const agent = /^agent:[0-9a-f]{32}\/(.+)$/.exec(ref);
  if (agent) return `Agent store ${agent[1]}`;
  return ref;
}
