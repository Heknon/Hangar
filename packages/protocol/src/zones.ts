import { z } from "zod";
import { Duration } from "./duration.ts";
import { HangarError } from "./errors.ts";

/**
 * Zones: extra capacity an environment asks for to deploy into, test against or spread across, beyond its
 * own pod. A template says what kind of environment may ask (its ceiling); policy says who gets it, how
 * much without asking, and who approves the rest. A zone follows its environment and is released with it.
 */

/**
 * What a zone is on its backend: any name a zone provider advertises in `capabilities.zoneKinds`. Built in:
 * `namespace` (Kubernetes, takes manifests) and `compose` (Docker or Podman, takes compose files). Plugins add
 * their own, e.g. `vm` or `android-device`.
 */
export const ZoneKind = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "zone kinds are lowercase letters, digits and dashes");
export type ZoneKind = z.infer<typeof ZoneKind>;

const Size = z.string().regex(/^\d+(\.\d+)?\s*(kb|mb|gb|tb)$/i, "expected a size like 8gb");

/** Units a zone provider counts besides CPU and memory, e.g. `{ devices: 2 }` or `{ gpus: 1 }`. */
export const ZoneUnits = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), z.number().positive());

/** How much a zone may use: any of CPU cores, memory, pods, and the units its kind counts. */
export const ZoneSize = z
  .strictObject({
    cpus: z.number().positive().optional(),
    memory: Size.optional(),
    pods: z.number().int().positive().optional(),
    units: ZoneUnits.optional(),
  })
  .refine((s) => s.cpus !== undefined || s.memory !== undefined || s.pods !== undefined || Object.keys(s.units ?? {}).length > 0, "a size needs at least one of cpus, memory, pods or units");
export type ZoneSize = z.infer<typeof ZoneSize>;

/** A size with CPU and memory, which compute kinds (namespace, compose) need. */
export type ComputeSize = ZoneSize & { cpus: number; memory: string };

/** The size as a compute size, or a clear error for a kind that needs CPU and memory. */
export function computeSize(size: ZoneSize, kind: string): ComputeSize {
  if (size.cpus === undefined || size.memory === undefined) throw new HangarError("invalid_spec", `${kind} zones need a size with cpus and memory`, { path: "size" });
  return size as ComputeSize;
}

/** What a zone provider tells about one of its kinds, for policy, agents and the console. */
export const ZoneKindInfo = z.object({
  /** One line, e.g. "Android device from the Sahara lab". */
  description: z.string().optional(),
  /** Whether the zone holds apps deployed through Hangar (namespace, compose). Without apps, releasing the zone is the whole promise. */
  apps: z.boolean().default(false),
  /** What an app is deployed from, e.g. "Kubernetes manifests (YAML)". */
  format: z.string().optional(),
  /** The units its sizes count, e.g. ["devices"]. */
  units: z.array(z.string()).default([]),
  /** Options a request may pass (`--option android=14`): name → one line about it. */
  options: z.record(z.string(), z.string()).default({}),
});
export type ZoneKindInfo = z.infer<typeof ZoneKindInfo>;

/** Where a zone lives: a namespace made for it, or a named one that already exists. */
export const ZoneTarget = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("dynamic") }),
  z.strictObject({ mode: z.literal("fixed"), namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, "a namespace name") }),
]);
export type ZoneTarget = z.infer<typeof ZoneTarget>;

/** In a template (customizations.hangar.zones): the most this kind of environment may ask for. Later layers can only narrow it. */
export const ZoneCeiling = z.strictObject({
  /** Omitted: any kind policy allows. */
  kinds: z.array(ZoneKind).min(1).optional(),
  /** Totals across the environment's live zones; a dimension left out is not capped here. */
  max: z.strictObject({ cpus: z.number().positive().optional(), memory: Size.optional(), units: ZoneUnits.optional(), count: z.number().int().positive().default(1) }),
});
export type ZoneCeiling = z.infer<typeof ZoneCeiling>;

/** A target a policy rule allows, and how much of it is granted without approval. */
/** Shared by every target: which kinds it covers (omitted: all) and which zone provider builds them (omitted: the first that can). */
const TargetScope = { kinds: z.array(ZoneKind).optional(), provider: z.string().optional() };
export const ZonePolicyTarget = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("dynamic"), ...TargetScope, maxPerEnv: z.number().int().positive().default(1), quota: ZoneSize.optional() }),
  z.strictObject({
    mode: z.literal("fixed"),
    ...TargetScope,
    namespace: z.string().min(1),
    /** One zone at a time in this namespace. */
    exclusive: z.boolean().default(true),
    maxPerEnv: z.number().int().positive().default(1),
    quota: ZoneSize.optional(),
  }),
  /** Allow all: any dynamic zone, and any fixed namespace. */
  z.strictObject({ mode: z.literal("any"), ...TargetScope, maxPerEnv: z.number().int().positive().default(4), quota: ZoneSize.optional() }),
]);
export type ZonePolicyTarget = z.infer<typeof ZonePolicyTarget>;

export const ZoneRule = z.strictObject({
  name: z.string().min(1),
  /** Globs over user ids and template names; omitted matches everyone. */
  match: z.strictObject({ users: z.array(z.string()).optional(), templates: z.array(z.string()).optional() }).default({}),
  targets: z.array(ZonePolicyTarget).min(1),
  /** Totals across every live zone this rule granted (a team's share of the cluster). */
  budget: z.strictObject({ cpus: z.number().positive().optional(), memory: Size.optional(), units: ZoneUnits.optional(), count: z.number().int().positive().optional() }).default({}),
  /** `none`: beyond the limits is denied. `above-quota` (default): beyond them needs approval. `always`: every request does. */
  approval: z.enum(["none", "above-quota", "always"]).default("above-quota"),
  approvers: z.array(z.string()).default([]),
  /**
   * Whether the environment's owner may approve their own agent's requests (an agent asking its human
   * before it grows). Off by default: approval then means a second person looked.
   */
  ownerMayApprove: z.boolean().default(false),
  /** A checkpoint, not a kill: past it someone must say why the zone is still needed. Unset means none. */
  maxLifetime: Duration.optional(),
  onMaxLifetime: z
    .strictObject({ agentResponse: Duration.default("15m"), approvalResponse: Duration.default("4h") })
    .default({ agentResponse: "15m", approvalResponse: "4h" }),
});
export type ZoneRule = z.infer<typeof ZoneRule>;

/** policy.yaml `zones`. Default deny: no rule matching means no zones. */
export const ZonePolicy = z.strictObject({
  default: z.enum(["deny", "allow"]).default("deny"),
  /** Approve for every rule, besides each rule's own approvers and admins. */
  approvers: z.array(z.string()).default([]),
  /** How long a create request waits for an approver before it expires. */
  approvalTimeout: Duration.default("24h"),
  rules: z.array(ZoneRule).default([]),
});
export type ZonePolicy = z.infer<typeof ZonePolicy>;

export const ZoneState = z.enum(["pending", "provisioning", "ready", "checkpoint", "releasing", "released", "denied", "failed"]);
export type ZoneState = z.infer<typeof ZoneState>;

/** A request waiting for an approver: a zone, more of one, or more time for one. */
export const ZoneApproval = z.object({
  id: z.string(),
  zoneId: z.string(),
  envId: z.string(),
  /** The environment's repo, so the approver knows what it is for. */
  repo: z.string().optional(),
  /** What the zone is, for the approver: its kind, the provider's words for it, and the options asked. */
  kind: z.string().optional(),
  kindDescription: z.string().optional(),
  options: z.record(z.string(), z.string()).optional(),
  owner: z.string(),
  type: z.enum(["create", "resize", "extend"]),
  size: ZoneSize.optional(),
  /** For `extend`: the new expiry asked for. */
  until: z.string().optional(),
  reason: z.string(),
  /** Why it needs approval: which limit it goes past. */
  exceeds: z.string(),
  rule: z.string(),
  state: z.enum(["pending", "approved", "denied", "expired"]),
  createdAt: z.string(),
  decideBy: z.string(),
  decidedBy: z.string().optional(),
  note: z.string().optional(),
});
export type ZoneApproval = z.infer<typeof ZoneApproval>;

/** A zone as users and agents see it. */
export const Zone = z.object({
  zoneId: z.string(),
  envId: z.string(),
  owner: z.string(),
  kind: ZoneKind,
  target: ZoneTarget,
  size: ZoneSize,
  options: z.record(z.string(), z.string()).default({}),
  /** The zone provider that built it, and what it says about the kind. */
  provider: z.string().optional(),
  kindInfo: ZoneKindInfo.optional(),
  state: ZoneState,
  /** The backend's name for it, e.g. the namespace. */
  handle: z.string().optional(),
  rule: z.string(),
  reason: z.string(),
  createdAt: z.string(),
  /** The maxLifetime checkpoint; absent when policy sets none. */
  expiresAt: z.string().optional(),
  /** Kept past its environment going idle until then (zone.touch). */
  keepUntil: z.string().optional(),
  /** Set while the checkpoint waits: the agent must extend or release by `respondBy`. */
  checkpoint: z.object({ respondBy: z.string(), waitingFor: z.enum(["agent", "approver"]) }).optional(),
  /** Requests waiting for an approver. */
  pending: z.array(ZoneApproval).default([]),
  /** Fixed namespaces are shared: Hangar only tracks (and cleans up) objects carrying these labels. */
  labels: z.record(z.string(), z.string()).default({}),
  warnings: z.array(z.string()).default([]),
  message: z.string().optional(),
});
export type Zone = z.infer<typeof Zone>;

/**
 * What an agent asks for. `duration` declares long work up front, so it is approved before it starts.
 * Omitted `kind`: the first the environment may have. `options` go to the zone provider as they are
 * (e.g. an Android version or a VM image); it says which it takes in `zoneKindInfo`.
 */
export const ZoneRequest = z.strictObject({
  kind: ZoneKind.optional(),
  options: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), z.string().max(200)).optional(),
  target: ZoneTarget.default({ mode: "dynamic" }),
  size: ZoneSize,
  duration: Duration.optional(),
  reason: z.string().min(1).max(500),
});
export type ZoneRequest = z.input<typeof ZoneRequest>;

/**
 * How to look inside a zone. `namespace`: a kubeconfig that can read, follow logs, exec and port-forward,
 * but not write (deploys go through Hangar); its token expires, fetch another. `compose`: nothing to hold,
 * the zone's services answer by name on its network.
 */
export const ZoneCredentials = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kubeconfig"), kubeconfig: z.string(), namespace: z.string(), expiresAt: z.string() }),
  z.object({ kind: z.literal("network"), network: z.string(), message: z.string() }),
  /**
   * Anything else, for plugins: environment variables and files that reach the zone (an SSH key and host,
   * an ADB server address, a VNC URL). `hangar-zone connect` writes the files under the zone's directory
   * (paths are relative to it) and prints the variables to export; `${dir}` in a value or a file is that directory.
   */
  z.object({
    kind: z.literal("env"),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).default({}),
    files: z.array(z.object({ path: z.string().regex(/^[\w.-]+(\/[\w.-]+)*$/), content: z.string(), mode: z.number().int().optional() })).default([]),
    message: z.string().optional(),
    expiresAt: z.string().optional(),
  }),
]);
export type ZoneCredentials = z.infer<typeof ZoneCredentials>;

/** The labels every object in a zone should carry: they group it as one app, and they are how a fixed zone is cleaned up. */
export function zoneLabels(zoneId: string, envId: string): Record<string, string> {
  return {
    "app.kubernetes.io/managed-by": "hangar",
    "app.kubernetes.io/part-of": `zone-${zoneId}`,
    "app.kubernetes.io/instance": `zone-${zoneId}`,
    "hangar.dev/zone": zoneId,
    "hangar.dev/zone-env": envId,
  };
}

/** An app's name in a zone: the handle Hangar deploys, lists and removes it by. */
export const ZoneAppName = z.string().regex(/^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$/, "app names are lowercase letters, digits and dashes, at most 32");

/** One thing an app deployed: a Kubernetes object, or a compose service. */
export const ZoneAppObject = z.object({
  kind: z.string(),
  name: z.string(),
  ready: z.boolean().optional(),
  /** One line, e.g. "2/2 ready" or "CrashLoopBackOff". */
  status: z.string().optional(),
});

/**
 * An app in a zone: what Hangar deployed under one name, and nothing else. Hangar is the only writer in a
 * zone, so this inventory is complete, and removing the app (or the zone) removes exactly it.
 */
export const ZoneApp = z.object({
  name: ZoneAppName,
  state: z.enum(["deploying", "ready", "degraded", "failed"]),
  objects: z.array(ZoneAppObject).default([]),
  deployedAt: z.string(),
  message: z.string().optional(),
});
export type ZoneApp = z.infer<typeof ZoneApp>;

/** Deploy (create or update) an app from a manifest in the zone kind's format; objects it no longer lists are removed. */
export const ZoneDeploy = z.strictObject({
  app: ZoneAppName,
  manifest: z.string().min(1).max(1_000_000),
});
export type ZoneDeploy = z.input<typeof ZoneDeploy>;

/** What each kind deploys from, for messages and the console. */
export const ZONE_FORMATS: Record<string, string> = { namespace: "Kubernetes manifests (YAML)", compose: "a compose file (YAML)" };
