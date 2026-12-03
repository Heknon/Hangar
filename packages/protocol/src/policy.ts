import { z } from "zod";
import { ArtifactoryPolicy } from "./packages.ts";
import { PauseLevel } from "./pause.ts";
import { Duration, PauseSteps, StorageScope } from "./spec.ts";
import { ZonePolicy } from "./zones.ts";

const Glob = z.string();

/**
 * A rate card (next.md section 10, `ratecard`): what the operator charges back for on-prem capacity, per
 * provider. Amounts are in the policy's currency. A provider with none and no `estimate` of its own shows no cost.
 */
export const RateCard = z.strictObject({
  /** Provider names (globs) it prices: `local`, `k8s-*`, `*`. The first card that matches wins. */
  providers: z.array(Glob).min(1),
  /** Shown with every amount it priced, e.g. "Platform team chargeback, 2026". */
  name: z.string().min(1).max(100),
  cpuHourly: z.number().nonnegative().default(0),
  memoryGbHourly: z.number().nonnegative().default(0),
  diskGbMonthly: z.number().nonnegative().default(0),
  /** Archived environments' light snapshots, per GB-month. */
  snapshotGbMonthly: z.number().nonnegative().default(0),
});
export type RateCard = z.infer<typeof RateCard>;

/** Cost settings (next.md section 10): which pricing sources to use in which order, rate cards, and what a budget's cap does. */
export const CostPolicy = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
  /** The order sources are tried in: the first that works prices a spec. Leave one out to never use it. */
  sources: z.array(z.enum(["live", "bundled", "ratecard"])).min(1).default(["live", "bundled", "ratecard"]),
  ratecards: z.array(RateCard).default([]),
  /** The size priced when a spec names none, so an estimate is never made up silently (it says it assumed these). */
  defaultSize: z
    .strictObject({ cpus: z.number().positive().default(2), memory: z.string().default("4gb"), disk: z.string().default("10gb") })
    .default({ cpus: 2, memory: "4gb", disk: "10gb" }),
  budgets: z
    .strictObject({
      /** A reached hard cap pauses its running environments too (by default it only refuses creates and resumes). */
      pauseAtCap: z.boolean().default(false),
    })
    .default({ pauseAtCap: false }),
  /**
   * Raise it to have every environment nothing priced asked again (the cost-refresh job): for prices that
   * changed with nothing Hangar can see, such as a provider's own price list.
   */
  repriceEpoch: z.number().int().nonnegative().default(0),
});
export type CostPolicy = z.infer<typeof CostPolicy>;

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
  /** Previews (next.md section 4): whether share links may be made, and the longest one may last (default 1h). */
  ports: z
    .strictObject({ links: z.boolean().default(true), linkMaxTtl: Duration.default("24h") })
    .default({ links: true, linkMaxTtl: "24h" }),
  runtime: z
    .strictObject({ isolation: z.enum(["standard", "sandboxed"]).default("standard") })
    .default({ isolation: "standard" }),
  /**
   * Environment networks (next.md section 19): on or off; `sameOrg` keeps each network to one org's environments
   * (an org's network holds only its own, a person's none of an org's); `crossProvider: false` keeps each network to
   * one provider.
   */
  networks: z
    .strictObject({ enabled: z.boolean().default(true), sameOrg: z.boolean().default(false), crossProvider: z.boolean().default(true) })
    .default({ enabled: true, sameOrg: false, crossProvider: true }),
  /**
   * Moves (next.md section 19): a copy a move left behind whose provider has not been configured for `abandonAfter`
   * is given up (audited as `move.abandon`); until then, a provider missing by mistake can come back.
   */
  moves: z.strictObject({ abandonAfter: Duration.default("24h") }).default({ abandonAfter: "24h" }),
  /** Workload identity tokens (next.md section 19): on unless turned off. */
  identity: z.strictObject({ enabled: z.boolean().default(true) }).default({ enabled: true }),
  /** Who environments may be shared with, and at what role (next.md section 17). */
  sharing: z
    .strictObject({
      enabled: z.boolean().default(true),
      /** The highest role a share may give. */
      maxRole: z.enum(["viewer", "user", "admin"]).default("admin"),
      /** Only with people (and orgs) the owner shares an org with. Cloud mode always requires it. */
      sameOrg: z.boolean().default(false),
    })
    .default({ enabled: true, maxRole: "admin", sameOrg: false }),
  /** API tokens: the longest expiry one may have (all of them expire). */
  tokens: z.strictObject({ maxExpiry: Duration.default("90d") }).default({ maxExpiry: "90d" }),
  /**
   * Retention people choose for what they own (next.md section 17), within a floor and a ceiling in days.
   * Unset bounds leave the choice free; `default` applies to owners who chose nothing.
   */
  retention: z
    .strictObject({
      deletedDays: z.strictObject({ min: z.number().int().positive().optional(), max: z.number().int().positive().optional(), default: z.number().int().positive().default(30) }).default({ default: 30 }),
      costLedgerDays: z.strictObject({ min: z.number().int().positive().optional(), max: z.number().int().positive().optional(), default: z.number().int().positive().default(400) }).default({ default: 400 }),
      auditDays: z.strictObject({ min: z.number().int().positive().optional(), max: z.number().int().positive().optional(), default: z.number().int().positive().default(400) }).default({ default: 400 }),
    })
    .default({ deletedDays: { default: 30 }, costLedgerDays: { default: 400 }, auditDays: { default: 400 } }),
  /** Pricing sources, rate cards and budgets (next.md section 10). */
  cost: CostPolicy.default(CostPolicy.parse({})),
  /** What leaving an org does to the environments the person made in it: paused at once, then archived, then deleted. */
  orgs: z
    .strictObject({ offboarding: z.strictObject({ archiveAfter: Duration.default("7d"), deleteAfter: Duration.default("30d") }).default({ archiveAfter: "7d", deleteAfter: "30d" }) })
    .default({ offboarding: { archiveAfter: "7d", deleteAfter: "30d" } }),
});
export type Policy = z.infer<typeof Policy>;
