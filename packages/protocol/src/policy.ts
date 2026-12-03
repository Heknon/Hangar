import { z } from "zod";
import { ArtifactoryPolicy } from "./packages.ts";
import { PauseLevel } from "./pause.ts";
import { Duration, PauseSteps, StorageScope } from "./spec.ts";
import { ZonePolicy } from "./zones.ts";

const Glob = z.string();

/** policy.yaml: operator-owned; a spec can request capabilities, only policy grants them. */
export const Policy = z.strictObject({
  apiVersion: z.literal("hangar/1"),
  kind: z.literal("Policy"),
  images: z.strictObject({ allow: z.array(Glob).default([]) }).default({ allow: [] }),
  features: z.strictObject({ allow: z.array(Glob).default([]) }).default({ allow: [] }),
  repos: z.strictObject({ allow: z.array(Glob).default(["**"]) }).default({ allow: ["**"] }),
  networkProfiles: z
    .record(z.string(), z.strictObject({ egress: z.array(z.string()).default([]), default: z.boolean().optional() }))
    .default({}),
  secrets: z
    .record(
      z.string(),
      z.strictObject({
        /** env:NAME, file:/path, user:<provider> (per-user credential), or vault:<path>#<key>. */
        from: z.string(),
        allow: z.array(z.string()).default(["*"]),
      }),
    )
    .default({}),
  /**
   * Named storage volumes a spec's `customizations.hangar.storage` may pick. `exclusive` (ReadWriteOnce)
   * volumes take one running environment at a time; `shared` (ReadWriteMany) need a storage class that supports it.
   */
  storage: z
    .record(
      z.string().regex(/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/, "volume names are lowercase letters, digits and dashes, at most 32"),
      z.strictObject({
        scope: StorageScope.default("environment"),
        size: z.string().optional(),
        access: z.enum(["exclusive", "shared"]).default("exclusive"),
        class: z.string().optional(),
        allow: z.array(z.string()).default(["*"]),
      }),
    )
    .default({}),
  /**
   * Snapshots of each environment's state (harness and agent state, uncommitted work), so a deleted
   * environment can be resumed. Where they are stored is the broker's `snapshots.store`.
   */
  snapshots: z
    .strictObject({
      enabled: z.boolean().default(false),
      interval: Duration.default("30m"),
      /** Snapshots older than this are deleted, newest `keep` per environment excepted. */
      retention: Duration.default("30d"),
      keep: z.number().int().min(1).default(3),
      maxSize: z.string().default("256mb"),
      /** Named snapshots per user: never pruned, so they have a quota of their own. `maxBytes` counts archives in the broker's store; disk ones (the provider's) count toward `max` only. */
      named: z
        .strictObject({ max: z.number().int().min(0).default(20), maxBytes: z.string().default("5gb") })
        .default({ max: 20, maxBytes: "5gb" }),
    })
    .default({ enabled: false, interval: "30m", retention: "30d", keep: 3, maxSize: "256mb", named: { max: 20, maxBytes: "5gb" } }),
  /** Who may request zones, where, and how much without approval. Default deny. */
  zones: ZonePolicy.default({ default: "deny", approvers: [], approvalTimeout: "24h", rules: [] }),
  mcp: z
    .strictObject({ allowHttp: z.array(Glob).default([]), allowStdio: z.array(Glob).default([]) })
    .default({ allowHttp: [], allowStdio: [] }),
  skills: z.strictObject({ allow: z.array(Glob).default([]) }).default({ allow: [] }),
  runtimes: z.strictObject({ allow: z.array(Glob).default(["**"]) }).default({ allow: ["**"] }),
  /** Forge hosts (from the broker's `forges`) whose tokens environments may receive. */
  forges: z.strictObject({ allow: z.array(Glob).default(["**"]) }).default({ allow: ["**"] }),
  limits: z
    .strictObject({
      perEnv: z
        .strictObject({
          cpus: z.number().optional(),
          memory: z.string().optional(),
          storage: z.string().optional(),
          /** Longer lifecycle durations in specs are clamped to these. */
          maxIdleTimeout: Duration.optional(),
          maxTtl: Duration.optional(),
        })
        .default({}),
      perUser: z.strictObject({ running: z.number().default(4), total: z.number().default(20) }).default({ running: 4, total: 20 }),
    })
    .default({ perEnv: {}, perUser: { running: 4, total: 20 } }),
  /** Applied when the resolved spec sets no lifecycle duration of its own. */
  lifecycle: z
    .strictObject({
      defaultIdleTimeout: Duration.optional(),
      defaultTtl: Duration.optional(),
      /** The escalation for specs that set neither `pause` nor `idleTimeout`; `defaultIdleTimeout` is shorthand for its first step. */
      defaultPause: PauseSteps.optional(),
      /** The level a pause goes to when neither the request nor the step names one, if the provider offers it. */
      defaultPauseLevel: PauseLevel.optional(),
    })
    .refine((l) => !l.defaultIdleTimeout || !l.defaultPause || l.defaultPause[0]!.idle === l.defaultIdleTimeout, {
      message: "defaultIdleTimeout is shorthand for defaultPause[0].idle: set one",
      path: ["defaultIdleTimeout"],
    })
    .default({}),
  /** Where environments get packages; see docs/architecture.md#artifactory. */
  artifactory: ArtifactoryPolicy.optional(),
  /** `allow`: a remoteUser may run apt-get/dnf install through a narrow sudo rule, when init runs as root. */
  osPackages: z.enum(["allow", "deny"]).default("deny"),
  /** Markdown every agent reads first (its user-scope CLAUDE.md/AGENTS.md); templates and users add after it. */
  instructions: z.string().optional(),
  /** PEM (or a path in policy.yaml) of a corporate CA environments trust, e.g. for a TLS-intercepting proxy. */
  ca: z.string().optional(),
  runtime: z
    .strictObject({ isolation: z.enum(["standard", "sandboxed"]).default("standard") })
    .default({ isolation: "standard" }),
});
export type Policy = z.infer<typeof Policy>;
