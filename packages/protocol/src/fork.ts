import { z } from "zod";

/**
 * Snapshots and fork (next.md section 6). Two kinds: `light` is the broker's archive of what a fresh disk
 * cannot rebuild (runtime-declared paths, the repo's uncommitted work), stored in the broker's snapshot
 * store and available on every provider; `disk` is the whole data disk, provider-native, only where the
 * provider and its scope allow it.
 */
export const SnapshotKind = z.enum(["light", "disk"]);
export type SnapshotKind = z.infer<typeof SnapshotKind>;

/**
 * How a provider copies a disk, best first in `capabilities.fork.methods`: `volume-clone` makes the new disk
 * from the source disk directly (Kubernetes PVC clone), `volume-snapshot` from a snapshot of it (Kubernetes
 * VolumeSnapshot). `light` is the broker's own and is always the last choice.
 */
export const DiskMethod = z.enum(["volume-clone", "volume-snapshot"]);
export type DiskMethod = z.infer<typeof DiskMethod>;
export const ForkMethod = z.enum(["volume-clone", "volume-snapshot", "light"]);
export type ForkMethod = z.infer<typeof ForkMethod>;

/** What a fork or a restore brings over: the whole disk, or the workspace and the declared state paths. */
export const Fidelity = z.enum(["disk", "workspace"]);
export type Fidelity = z.infer<typeof Fidelity>;

/** `capabilities.snapshots`: whether the provider takes disk snapshots (`snapshotCreate`, `snapshotStatus`, `snapshotDelete`, `snapshotRestore`). */
export const SnapshotCapabilities = z.object({ disk: z.boolean().default(false) });
/** `capabilities.fork`: the disk methods the provider has for `create` with a `source`, best first. */
export const ForkCapabilities = z.object({ methods: z.array(DiskMethod).default([]) });

/**
 * Where a provider checks what works: a namespace, a storage class, a region. Its own keys; the provider
 * fills in what it defaults (an empty scope asks about the provider's default one).
 */
export const ProbeScope = z.record(z.string().max(64), z.string().max(253));
export type ProbeScope = z.infer<typeof ProbeScope>;

/** One capability's answer for one scope. `reason` is the provider's own words, shown verbatim (a long one cut at 500 characters). */
export const ProbeCheck = z.looseObject({
  available: z.boolean(),
  reason: z
    .string()
    .transform((reason) => (reason.length > 500 ? `${reason.slice(0, 499)}…` : reason))
    .optional(),
});
export type ProbeCheck = z.infer<typeof ProbeCheck>;

/**
 * What a `probe` found: each capability the provider advertises (`fork.volume-clone`, `fork.volume-snapshot`,
 * `snapshots.disk`), checked for real in `scope`. Checks never touch user data.
 */
export const ProbeResult = z.object({
  checkedAt: z.string(),
  scope: ProbeScope,
  results: z.record(z.string(), ProbeCheck),
});
export type ProbeResult = z.infer<typeof ProbeResult>;

/** A disk for `create` to start from instead of an empty one. */
export const DiskSource = z
  .object({
    method: DiskMethod,
    /** The environment whose disk is copied (`volume-clone`, or `volume-snapshot` taken now). */
    envId: z.string().optional(),
    /** A disk snapshot `snapshotCreate` returned (`volume-snapshot` only). */
    handle: z.string().optional(),
  })
  .refine((source) => !!source.envId !== !!source.handle, "a source names an environment or a snapshot handle, one of them")
  .refine((source) => source.method === "volume-snapshot" || !source.handle, "only volume-snapshot starts from a snapshot handle");
export type DiskSource = z.infer<typeof DiskSource>;

/**
 * The generic words for each capability a probe reports, for every client: a client never words a
 * capability itself, and never by provider.
 */
export const CAPABILITY_LABELS: Record<string, string> = {
  "fork.volume-clone": "Fork by cloning the disk",
  "fork.volume-snapshot": "Fork from a disk snapshot",
  "fork.light": "Fork from a light snapshot",
  "snapshots.disk": "Disk snapshots",
  "snapshots.light": "Light snapshots",
  snapshotStore: "Snapshot store",
  "pause.suspend": "Pause by hibernating",
  "capacity.spot": "Spot capacity",
  "instance-types": "Machine sizes offered here",
  "quota.on-demand": "Room in the on-demand quota",
  "quota.spot": "Room in the spot quota",
  locations: "Locations that offer the sizes",
  "network.nat": "IPv4 egress for IPv6-only servers",
  "project.usage": "What the project already holds",
};

/** The label for a capability name, or the name itself for one this table does not know yet. */
export const capabilityLabel = (name: string): string => CAPABILITY_LABELS[name] ?? name;

/**
 * A snapshot's name: chosen by its owner, unique per environment, and never shaped like an id. Personal
 * data, like an environment's name.
 */
export const SnapshotName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}$/, "a snapshot name is 1 to 39 lowercase letters, digits and hyphens, starting with a letter or digit")
  .refine((name) => !name.includes("--"), "a snapshot name cannot contain --")
  .refine((name) => !name.endsWith("-"), "a snapshot name cannot end with -")
  .refine((name) => !/^(env|snap|z)-/.test(name), "a snapshot name cannot start with env-, snap- or z-, which is how ids start");
export type SnapshotName = z.infer<typeof SnapshotName>;

/** POST /v1/environments/{id}/snapshots: a named snapshot, kept until it is deleted. */
export const SaveSnapshotRequest = z.object({ name: SnapshotName, kind: SnapshotKind.default("light") });
export type SaveSnapshotRequest = z.input<typeof SaveSnapshotRequest>;

/** POST /v1/environments/{id}:restore: back to one of its snapshots, by name or id. */
export const RestoreSnapshotRequest = z.object({ snapshot: z.string().min(1) });
export type RestoreSnapshotRequest = z.infer<typeof RestoreSnapshotRequest>;

/** "A copy, but changed": what a fork or a move may change about the source's spec. */
export const SpecOverrides = z.strictObject({
  /** A portable region (`eu`, `eu-de`) or the target provider's own location name. */
  region: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/).optional(),
});
export type SpecOverrides = z.infer<typeof SpecOverrides>;

/**
 * POST /v1/environments/{id}:fork: a new environment with the source's files (and its agents' stored
 * history), its own envId, disk, credentials and secrets. Zones are not copied. `snapshot` forks from one of
 * the source's snapshots instead of from how it is now. `dryRun` only says which method would be used.
 * A fork of an org's environment is that org's, like its source; `personal` makes it the caller's own, which
 * needs the org's admin role (or its owner's). A fork of a person's environment is the forker's.
 */
export const ForkRequest = z.object({
  name: z.string().min(1),
  snapshot: z.string().min(1).optional(),
  dryRun: z.boolean().default(false),
  personal: z.boolean().optional(),
  /**
   * Fork onto another provider (next.md section 19): a light fork, since a disk cannot cross providers. Absent,
   * the source's provider.
   */
  provider: z.string().min(1).optional(),
  overrides: SpecOverrides.optional(),
  /** Makes the fork idempotent: the same requestId from the same source gets the same fork back. */
  requestId: z.string().min(1).optional(),
});
export type ForkRequest = z.input<typeof ForkRequest>;

/**
 * POST /v1/environments/{id}:move: to another provider (or region), keeping the envId, name, shares, ports,
 * network memberships and identity subject. A light snapshot, a start on the target from it, then the source's
 * compute and disk are deleted once the target is ready; if the target fails, the source is resumed as it was.
 * `dryRun` says what would be carried over without moving.
 */
export const MoveRequest = z.object({
  provider: z.string().min(1).max(128),
  overrides: SpecOverrides.optional(),
  dryRun: z.boolean().default(false),
});
export type MoveRequest = z.input<typeof MoveRequest>;

/** What a move did (or, with `dryRun`, would do). */
export const MoveResult = z.object({
  envId: z.string(),
  name: z.string(),
  from: z.string(),
  to: z.string(),
  /** What it carries: always `workspace` (the workspace and the declared state paths of a light snapshot). */
  fidelity: z.literal("workspace"),
  /** What was not carried over and similar, in words. */
  notes: z.array(z.string()).default([]),
  /** What its light snapshot carries, in words (`the repository's files, uncommitted work included, and claude-code's history`). */
  carries: z.string().optional(),
  dryRun: z.boolean().optional(),
});
export type MoveResult = z.infer<typeof MoveResult>;

/** A method the broker passed over, and why (a stored probe result, or the provider's `unsupported`). */
export const SkippedMethod = z.object({ method: ForkMethod, reason: z.string() });

/** What a fork did (or, with `dryRun`, would do). */
export const ForkPlan = z.object({
  name: z.string(),
  method: ForkMethod,
  fidelity: Fidelity,
  /** The better methods it could not use, and why, in the provider's words. */
  skipped: z.array(SkippedMethod).default([]),
  notes: z.array(z.string()).default([]),
  /** A light fork's: what its snapshot carries, in words. */
  carries: z.string().optional(),
  /** The org the fork lands in (its slug); absent, the caller's own. */
  org: z.string().optional(),
});
export type ForkPlan = z.infer<typeof ForkPlan>;
