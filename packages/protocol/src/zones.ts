import { z } from "zod";
import { Duration } from "./duration.ts";

/**
 * Zones: extra capacity an environment asks for to deploy into, test against or spread across, beyond its
 * own pod. A template says what kind of environment may ask (its ceiling); policy says who gets it, how
 * much without asking, and who approves the rest. A zone follows its environment and is released with it.
 */

/**
 * What a zone is on its backend. Providers advertise the kinds they build in `capabilities.zoneKinds`.
 * `namespace` (Kubernetes) takes Kubernetes manifests; `compose` (Docker, Podman) takes compose files.
 */
export const ZoneKind = z.enum(["namespace", "compose"]);
export type ZoneKind = z.infer<typeof ZoneKind>;

const Size = z.string().regex(/^\d+(\.\d+)?\s*(kb|mb|gb|tb)$/i, "expected a size like 8gb");

/** How much a zone may use: CPU cores, memory and (optionally) pods. */
export const ZoneSize = z.strictObject({
  cpus: z.number().positive(),
  memory: Size,
  pods: z.number().int().positive().optional(),
});
export type ZoneSize = z.infer<typeof ZoneSize>;

/** Where a zone lives: a namespace made for it, or a named one that already exists. */
export const ZoneTarget = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("dynamic") }),
  z.strictObject({ mode: z.literal("fixed"), namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, "a namespace name") }),
]);
export type ZoneTarget = z.infer<typeof ZoneTarget>;

/** In a template (customizations.hangar.zones): the most this kind of environment may ask for. Later layers can only narrow it. */
export const ZoneCeiling = z.strictObject({
  kinds: z.array(ZoneKind).min(1).default(["namespace", "compose"]),
  /** Totals across the environment's live zones. */
  max: z.strictObject({ cpus: z.number().positive(), memory: Size, count: z.number().int().positive().default(1) }),
});
export type ZoneCeiling = z.infer<typeof ZoneCeiling>;

/** A target a policy rule allows, and how much of it is granted without approval. */
export const ZonePolicyTarget = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("dynamic"), maxPerEnv: z.number().int().positive().default(1), quota: ZoneSize.optional() }),
  z.strictObject({
    mode: z.literal("fixed"),
    namespace: z.string().min(1),
    /** One zone at a time in this namespace. */
    exclusive: z.boolean().default(true),
    maxPerEnv: z.number().int().positive().default(1),
    quota: ZoneSize.optional(),
  }),
  /** Allow all: any dynamic zone, and any fixed namespace. */
  z.strictObject({ mode: z.literal("any"), maxPerEnv: z.number().int().positive().default(4), quota: ZoneSize.optional() }),
]);
export type ZonePolicyTarget = z.infer<typeof ZonePolicyTarget>;

export const ZoneRule = z.strictObject({
  name: z.string().min(1),
  /** Globs over user ids and template names; omitted matches everyone. */
  match: z.strictObject({ users: z.array(z.string()).optional(), templates: z.array(z.string()).optional() }).default({}),
  targets: z.array(ZonePolicyTarget).min(1),
  /** Totals across every live zone this rule granted (a team's share of the cluster). */
  budget: z.strictObject({ cpus: z.number().positive().optional(), memory: Size.optional(), count: z.number().int().positive().optional() }).default({}),
  /** `none`: beyond the limits is denied. `above-quota` (default): beyond them needs approval. `always`: every request does. */
  approval: z.enum(["none", "above-quota", "always"]).default("above-quota"),
  approvers: z.array(z.string()).default([]),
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

/** What an agent asks for. `duration` declares long work up front, so it is approved before it starts. Omitted `kind`: the provider's. */
export const ZoneRequest = z.strictObject({
  kind: ZoneKind.optional(),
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
export const ZONE_FORMATS: Record<ZoneKind, string> = { namespace: "Kubernetes manifests (YAML)", compose: "a compose file (YAML)" };
