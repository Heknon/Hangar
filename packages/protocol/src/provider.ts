import { z } from "zod";
import { Estimate, EstimateCapabilities, ProviderPricingSource } from "./cost.ts";
import { DiskSource, ForkCapabilities, ProbeResult, ProbeScope, SnapshotCapabilities } from "./fork.ts";
import { PauseDescriptor, PauseLevel, PauseState } from "./pause.ts";
import { Placement, PlacementCapabilities } from "./placement.ts";
import { Spec } from "./spec.ts";
import { ZoneApp, ZoneAppName, ZoneCredentials, ZoneKind, ZoneKindInfo, ZoneSize, ZoneTarget } from "./zones.ts";

export const PROTOCOL = "islet/1";
export const PROTOCOL_MAJOR = 1;

export const ErrorCode = z.enum([
  "not_found",
  "invalid_spec",
  "unsupported_field",
  "unsupported_protocol",
  "locked_field",
  "policy_denied",
  "quota_exceeded",
  "backend_unavailable",
  "conflict",
  "unauthorized",
  "forbidden",
  /**
   * The provider cannot do this here and trying again will not help (a method its probe said worked, whose
   * RBAC was revoked since). Distinct from a failure: the broker falls back to the next method in the same
   * request, and checks the scope again.
   */
  "unsupported",
  /**
   * The action is part of a plan the caller's org is not on (cloud mode only, billing.md). Not retryable: the
   * message names the feature and where an owner or admin subscribes.
   */
  "plan_required",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorBody = z.object({
  code: ErrorCode,
  message: z.string(),
  path: z.string().optional(),
  retryable: z.boolean(),
});
export type ErrorBody = z.infer<typeof ErrorBody>;
export const ErrorResponse = z.object({ error: ErrorBody });
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const State = z.enum([
  "pending",
  "provisioning",
  "bootstrapping",
  "ready",
  "pausing",
  "paused",
  "failed",
  "deleted",
]);
export type State = z.infer<typeof State>;

export const Labels = z.record(z.string(), z.string());

/** A runtime the harness wants running inside the environment, e.g. `t3-server@>=0.0.40`. */
export const RuntimeRequest = z.object({ name: z.string().min(1), version: z.string().optional() });
export type RuntimeRequest = z.infer<typeof RuntimeRequest>;

export const DiagnosticEvent = z.object({
  type: z.enum(["Normal", "Warning"]),
  reason: z.string(),
  message: z.string(),
  /** `<Kind>/<name>` */
  object: z.string(),
  count: z.number().int().optional(),
  lastSeen: z.string().optional(),
});
export type DiagnosticEvent = z.infer<typeof DiagnosticEvent>;

const PodContainerState = z.object({
  state: z.enum(["running", "waiting", "terminated"]),
  reason: z.string().optional(),
  exitCode: z.number().int().optional(),
  signal: z.number().int().optional(),
  message: z.string().optional(),
});

/** A summary of the environment's pod (Kubernetes): derived from its status, never the raw object. */
export const PodSummary = z.object({
  name: z.string(),
  phase: z.string(),
  reason: z.string().optional(),
  message: z.string().optional(),
  node: z.string().optional(),
  qosClass: z.string().optional(),
  conditions: z.array(z.object({ type: z.string(), status: z.string(), reason: z.string().optional(), message: z.string().optional() })).default([]),
  containers: z
    .array(
      PodContainerState.extend({
        name: z.string(),
        init: z.boolean(),
        ready: z.boolean(),
        started: z.boolean().optional(),
        restartCount: z.number().int(),
        lastState: PodContainerState.optional(),
      }),
    )
    .default([]),
});
export type PodSummary = z.infer<typeof PodSummary>;

/** Provider-neutral causes of an unhealthy environment. Providers map into these and never invent others. */
export const ProblemCode = z.enum([
  "out_of_memory",
  "out_of_disk",
  "evicted",
  "node_lost",
  "insufficient_resources",
  "image_unavailable",
  "disk_unavailable",
  "admission_denied",
  "quota_exceeded",
  "backend_unavailable",
  "bootstrap_failed",
  "runtime_crashed",
  "environment_crashed",
  "unknown",
]);
export type ProblemCode = z.infer<typeof ProblemCode>;

/** Whether trying again plausibly helps, absent anything more specific. */
export const PROBLEM_RETRYABLE: Record<ProblemCode, boolean> = {
  out_of_memory: false,
  out_of_disk: false,
  evicted: true,
  node_lost: true,
  insufficient_resources: true,
  image_unavailable: false,
  disk_unavailable: true,
  admission_denied: false,
  quota_exceeded: false,
  backend_unavailable: true,
  bootstrap_failed: false,
  runtime_crashed: true,
  environment_crashed: true,
  unknown: false,
};

export const Problem = z.object({
  code: ProblemCode,
  /** One human line, e.g. "Ran out of memory (limit 8 GB)". */
  message: z.string(),
  retryable: z.boolean(),
  /** `scheduling`, `image`, `disk`, `bootstrap:<step>`, `runtime:<name>` or `running`. */
  phase: z.string().optional(),
  since: z.string(),
  /** The provider's raw reason, e.g. `OOMKilled` or `ImagePullBackOff`. */
  detail: z.string().optional(),
});
export type Problem = z.infer<typeof Problem>;

/** The broker bringing an environment that went down unexpectedly back up. */
export const Recovery = z.object({
  attempt: z.number().int(),
  maxAttempts: z.number().int(),
  startedAt: z.string(),
  nextAttemptAt: z.string().optional(),
  /** Set once the broker stopped trying. */
  gaveUp: z.boolean().optional(),
  lastProblem: Problem,
});
export type Recovery = z.infer<typeof Recovery>;

/** Why an environment is not healthy. Providers fill it only then, so healthy status stays small. */
export const Diagnostics = z.object({
  pod: PodSummary.optional(),
  /** Newest first, at most 20. */
  events: z.array(DiagnosticEvent).default([]),
  /** At most 100 lines per source; `source` is `<pod>/<container>`, with ` (previous)` for the prior instance. */
  logs: z.array(z.object({ source: z.string(), lines: z.array(z.string()) })).default([]),
});
export type Diagnostics = z.infer<typeof Diagnostics>;

/** One started runtime, as the environment reports it. */
export const RuntimeHealth = z.object({
  name: z.string(),
  kind: z.enum(["ws", "ssh", "none"]),
  healthy: z.boolean(),
  /** Its last log line while it is unhealthy. */
  error: z.string().optional(),
});
export type RuntimeHealth = z.infer<typeof RuntimeHealth>;

export const Status = z.object({
  envId: z.string(),
  owner: z.string(),
  state: State,
  phase: z.string().optional(),
  message: z.string().optional(),
  createdAt: z.string(),
  lastActiveAt: z.string(),
  specHash: z.string(),
  labels: Labels.default({}),
  runtimes: z.array(RuntimeRequest).default([]),
  /** The runtimes a ready environment last reported started, and whether each is healthy. */
  running: z.array(RuntimeHealth).optional(),
  /** Requested runtimes it did not start, and why (sshd when the entrypoint is not root). */
  skipped: z.array(z.object({ name: z.string(), reason: z.string() })).optional(),
  problem: Problem.optional(),
  diagnostics: Diagnostics.optional(),
  /** Set by the broker, never by providers. */
  recovery: Recovery.optional(),
  /** While paused: the level, copied from its descriptor when it paused. Set by the broker. */
  pause: PauseState.optional(),
  /** Where it actually runs: the region the provider picked, the architecture and the capacity. */
  placement: Placement.optional(),
});
export type Status = z.infer<typeof Status>;

const WsEndpoint = z.object({
  runtime: z.string(),
  kind: z.literal("ws"),
  url: z.string(),
  token: z.string().optional(),
  expiresAt: z.string().optional(),
  /**
   * Where other environments reach this runtime without the gateway, best first, when they share one of the
   * provider's direct scopes (`capabilities.network.direct`): its address on the private network, then `url` if
   * that is reachable too. Absent: `url` alone. Used for environment networks' `direct` path (next.md section 19).
   */
  direct: z.array(z.string()).max(4).optional(),
});
const SshEndpoint = z.object({
  runtime: z.string(),
  kind: z.literal("ssh"),
  host: z.string(),
  port: z.number().int(),
  user: z.string(),
  jump: z.string().optional(),
  /** Reach the host through this command (`ssh -o ProxyCommand=…`), e.g. `devpod ssh --stdio …`. */
  proxyCommand: z.string().optional(),
  /** Absent only when `proxyCommand` authenticates the host itself. */
  hostKey: z.string().optional(),
  credential: z.object({
    /** `none`: `proxyCommand` authenticates, e.g. DevPod's tunnel. */
    type: z.enum(["cert", "key", "none"]),
    /** The certificate (`cert`) or private key (`key`). */
    value: z.string().optional(),
    privateKey: z.string().optional(),
    expiresAt: z.string().optional(),
  }),
});
export const Endpoint = z.discriminatedUnion("kind", [WsEndpoint, SshEndpoint]);
export type Endpoint = z.infer<typeof Endpoint>;
export type WsEndpoint = z.infer<typeof WsEndpoint>;
export type SshEndpoint = z.infer<typeof SshEndpoint>;

/** How the environment can verify gateway-forwarded `X-Islet-Assertion` tokens. */
export const AssertionConfig = z.object({
  issuer: z.string(),
  jwksUrl: z.string(),
  /** The JWKS's public keys themselves, so the environment verifies without reaching the broker (the control runtime does). */
  keys: z.array(z.record(z.string(), z.unknown())).max(8).optional(),
});
export type AssertionConfig = z.infer<typeof AssertionConfig>;

/** Which secret (already in `secrets`) clones the repo, and the username to send with it. */
export const GitCredential = z.object({ username: z.string().default("oauth2"), secret: z.string() });
export type GitCredential = z.infer<typeof GitCredential>;

/**
 * How the environment reaches the broker for its owner's forge tokens: a per-environment credential,
 * minted at create and rotated at every start, that can only read those tokens.
 */
export const IsletAccess = z.object({
  url: z.string().min(1),
  token: z.string().min(1),
  /**
   * The environment starts from a snapshot (a light fork, or a create with restoreFrom): its restore step waits
   * a bounded time for it, rather than starting empty if it asks before the broker has recorded its credential
   * or the snapshot. Providers pass it through with the rest of `islet`.
   */
  restore: z.boolean().optional(),
  /**
   * Where the environment puts and gets its light snapshots, when not at `url`: its agent's snapshot endpoint
   * (docs/agent.md), so the archive goes to the agent's own store and never through the control plane.
   */
  snapshotUrl: z.string().min(1).optional(),
});
export type IsletAccess = z.infer<typeof IsletAccess>;

/**
 * Where an environment's bootstrap reports its traces: the W3C context of the call that created or
 * started it, and the OTLP/HTTP endpoint the environment can reach. Providers pass it into inputs.json
 * unchanged (or with their own span as the parent). Without `otlpEndpoint` the bootstrap exports nothing.
 */
export const EnvironmentTelemetry = z
  .object({
    traceparent: z.string().max(64).regex(/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/).optional().catch(undefined),
    tracestate: z.string().max(512).optional().catch(undefined),
    otlpEndpoint: z.url({ protocol: /^https?$/ }).max(2048).optional().catch(undefined),
  })
  // Telemetry never fails a create, a start or a boot: anything malformed is dropped, not refused.
  .optional()
  .catch(undefined);
export type EnvironmentTelemetry = z.infer<typeof EnvironmentTelemetry>;

/**
 * What the environment is told about itself (the environment contract): its name and the Islet URL it can
 * reach, as ISLET_ENV_NAME and ISLET_URL. Providers add the region they picked and pass it to inputs.json.
 */
export const EnvironmentContext = z.object({
  name: z.string().max(64).optional(),
  url: z.string().max(2048).optional(),
  /** The networks it is in at start, by name (ISLET_NETWORKS); the control runtime keeps the live list. */
  networks: z.array(z.string().max(64)).max(64).optional(),
});
export type EnvironmentContext = z.infer<typeof EnvironmentContext>;

/** An envId in the form a provider gives (`env-<id>`). */
const PLAIN_ENV_ID = /^env-[a-z0-9]{1,32}$/;
/** An envId in the ssh provider's form, which names its host (`env-<host>-<id>`). */
const HOSTED_ENV_ID = /^env-[a-z0-9]{1,20}-[a-z0-9]{1,32}$/;

/** The envIds a provider adopts (its capabilities' `envIds`): the forms, and how long one may be. */
export const EnvIdForms = z.object({
  /** `env-<host>-<id>` too, besides `env-<id>`. */
  hosted: z.boolean().default(false),
  /** The longest it takes (names it derives from one have limits of their own). */
  maxLength: z.number().int().min(5).max(64).default(36),
});
export type EnvIdForms = z.input<typeof EnvIdForms>;

/** Whether a provider whose capabilities say `forms` takes `envId` on create (absent: the plain form, up to 36 characters). */
export function envIdAdoptable(forms: EnvIdForms | undefined, envId: string): boolean {
  const { hosted, maxLength } = EnvIdForms.parse(forms ?? {});
  return envId.length <= maxLength && (PLAIN_ENV_ID.test(envId) || (hosted && HOSTED_ENV_ID.test(envId)));
}

/** What `forms` takes, in words: "envIds like env-<id> or env-<host>-<id>, up to 48 characters". */
export function envIdFormsText(forms: EnvIdForms | undefined): string {
  const { hosted, maxLength } = EnvIdForms.parse(forms ?? {});
  return `envIds like env-<id>${hosted ? " or env-<host>-<id>" : ""}, up to ${maxLength} characters`;
}

/** Every provider request carries the protocol version. */
const Req = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ protocol: z.string().default(PROTOCOL), ...shape });

export const Verbs = {
  capabilities: {
    request: Req({}),
    response: z.object({
      provider: z.object({ name: z.string(), version: z.string() }),
      protocols: z.array(z.string()),
      supportedFields: z.array(z.string()),
      connectKinds: z.array(z.enum(["ws", "ssh"])),
      maxResources: z
        .object({ cpus: z.number().optional(), memory: z.string().optional(), storage: z.string().optional(), gpu: z.boolean().optional() })
        .default({}),
      persistentDisk: z.boolean().default(false),
      /**
       * Whether the environment's entrypoint runs as root (absent: it does). A runtime that needs root (sshd) cannot start where it
       * does not (restricted Kubernetes, OpenShift), and a spec that asks for one is refused before create.
       */
      root: z.boolean().optional(),
      /** Zone kinds the provider builds; empty means it has no zone verbs. */
      zoneKinds: z.array(ZoneKind).default([]),
      zoneTargets: z.array(z.enum(["dynamic", "fixed"])).default([]),
      /** About each kind in zoneKinds: whether it holds apps, its units and options. */
      zoneKindInfo: z.record(z.string(), ZoneKindInfo).default({}),
      /** The pause levels the provider has, in its own words; clients build the pause menu from these alone. */
      pause: z
        .array(PauseDescriptor)
        .default([])
        .refine((levels) => new Set(levels.map((l) => l.level)).size === levels.length, "each pause level is described once")
        .refine((levels) => levels.filter((l) => l.default).length <= 1, "at most one pause level is the default")
        .refine((levels) => levels.every((l) => l.level !== "archive"), "archive is the broker's level, added when snapshots are on"),
      /** The regions, architectures and capacity it can place environments in; a spec asking for more is refused before create. */
      placement: PlacementCapabilities.default({ regions: [], arch: [], capacity: ["on-demand"] }),
      /** Disk snapshots (absent: none). Light snapshots are the broker's and need nothing from the provider. */
      snapshots: SnapshotCapabilities.optional(),
      /** The disk methods `create` takes a `source` by, best first (absent: none; the broker forks light). */
      fork: ForkCapabilities.optional(),
      /**
       * Environment networks (next.md section 19): `direct` names the private networks its environments are on
       * (an operator's words: `lab`, `vpc-eu`). Two environments whose providers share a scope try each other's
       * `direct` addresses before the gateway's relay. Absent or empty: relay only.
       */
      network: z.object({ direct: z.array(z.string().min(1).max(64)).max(16).default([]) }).optional(),
      /**
       * Whether `create` takes an envId another provider gave, so a move can land here keeping it (absent: it
       * cannot, and a move to it is refused before anything happens; a fork still can).
       */
      adoptsEnvId: z.boolean().optional(),
      /**
       * Which envIds `create` takes from another provider, when it adopts them (absent: the plain form only, up to
       * 36 characters, which is all a provider took before this was said): `hosted` also takes the ssh provider's
       * form, `env-<host>-<id>`. A move whose envId it would refuse is refused before anything is made there, the
       * dry run included (envIdAdoptable).
       */
      envIds: EnvIdForms.optional(),
      /** It prices specs itself (the `estimate` verb), from these sources (absent: the broker's rate card, if any, prices it). */
      estimate: EstimateCapabilities.optional(),
    }),
  },
  create: {
    request: Req({
      requestId: z.string().min(1),
      /**
       * Create under this envId: one the provider returned before and has since deleted (resuming an archived
       * environment keeps its id), or one another provider gave (a move between providers keeps it). Absent, the
       * provider picks one.
       */
      envId: z.string().optional(),
      owner: z.string().min(1),
      spec: Spec,
      specHash: z.string(),
      labels: Labels.default({}),
      runtimes: z.array(RuntimeRequest).default([]),
      /** Resolved secret values, by name. Sent only on create and start; never stored in status. */
      secrets: z.record(z.string(), z.string()).default({}),
      assertion: AssertionConfig.optional(),
      git: GitCredential.optional(),
      islet: IsletAccess.optional(),
      telemetry: EnvironmentTelemetry.optional(),
      context: EnvironmentContext.optional(),
      /**
       * Start from a copy of this disk instead of an empty one, by a method in `capabilities.fork.methods`.
       * A method that does not work here fails with `unsupported`, having created nothing.
       */
      source: DiskSource.optional(),
    }),
    response: z.object({ envId: z.string(), state: State }),
  },
  resume: {
    request: Req({
      envId: z.string(),
      secrets: z.record(z.string(), z.string()).optional(),
      assertion: AssertionConfig.optional(),
      git: GitCredential.optional(),
      islet: IsletAccess.optional(),
      telemetry: EnvironmentTelemetry.optional(),
      context: EnvironmentContext.optional(),
    }),
    response: z.object({ state: State }),
  },
  pause: {
    /** `level`: one of `capabilities.pause`; absent, the provider's default. */
    request: Req({ envId: z.string(), level: PauseLevel.optional() }),
    response: z.object({ state: State }),
  },
  delete: {
    request: Req({ envId: z.string(), keepDisk: z.boolean().optional() }),
    response: z.object({ state: z.literal("deleted") }),
  },
  status: {
    request: Req({ envId: z.string() }),
    response: Status,
  },
  connect: {
    request: Req({ envId: z.string() }),
    response: z.object({ endpoints: z.array(Endpoint) }),
  },
  list: {
    request: Req({ owner: z.string().optional(), labels: Labels.optional() }),
    response: z.object({ items: z.array(Status) }),
  },
  probe: {
    /** Check each advertised capability for real in `scope` (empty: the provider's default scope). */
    request: Req({ scope: ProbeScope.default({}) }),
    response: ProbeResult,
  },
  estimate: {
    /**
     * What `spec` would cost here: compute, disk, and each pause level. `sources` are the ones to try, in the
     * broker's order; the provider answers with the first that works and says which (`pricingSource`).
     */
    request: Req({ spec: Spec, sources: z.array(ProviderPricingSource).min(1).default(["live", "bundled"]) }),
    response: Estimate,
  },
  snapshotCreate: {
    /** A disk snapshot of the environment's data disk, named after `snapshotId` (the broker's id for it). */
    request: Req({ envId: z.string(), snapshotId: z.string().regex(/^snap-[A-Za-z0-9]{6,32}$/) }),
    response: z.object({ handle: z.string(), state: z.enum(["pending", "ready"]), size: z.number().int().nonnegative().optional() }),
  },
  snapshotStatus: {
    /**
     * Where a disk snapshot `snapshotCreate` answered `pending` for stands: still being taken, ready (with its size),
     * or failed and why. A provider advertising `snapshots.disk` that can answer `pending` should implement it:
     * without it the broker cannot tell, and takes such a snapshot as finished an hour after it was saved.
     */
    request: Req({ handle: z.string() }),
    response: z.object({ state: z.enum(["pending", "ready", "failed"]), size: z.number().int().nonnegative().optional(), reason: z.string().max(500).optional() }),
  },
  snapshotDelete: {
    request: Req({ handle: z.string() }),
    response: z.object({ state: z.literal("deleted") }),
  },
  snapshotRestore: {
    /** Replace a paused environment's disk with the snapshot's; the broker resumes it after. */
    request: Req({ envId: z.string(), handle: z.string() }),
    response: z.object({ state: State }),
  },
  zoneCreate: {
    request: Req({
      zoneId: z.string().regex(/^z-[a-z0-9]{6,20}$/),
      envId: z.string(),
      owner: z.string(),
      kind: ZoneKind,
      target: ZoneTarget,
      size: ZoneSize,
      options: z.record(z.string(), z.string()).default({}),
      /** Whether the environment runs on this provider (so it may open the environment's egress to the zone). */
      env: z.object({ local: z.boolean() }).optional(),
    }),
    response: z.object({ zoneId: z.string(), handle: z.string(), state: z.enum(["provisioning", "ready"]), warnings: z.array(z.string()).default([]) }),
  },
  zoneResize: {
    request: Req({ zoneId: z.string(), size: ZoneSize }),
    response: z.object({ state: z.enum(["provisioning", "ready"]) }),
  },
  zoneDelete: {
    request: Req({ zoneId: z.string() }),
    /** Removes every app first, then the zone itself. `removed`: the apps that went. */
    response: z.object({ state: z.literal("deleted"), removed: z.array(z.string()).default([]) }),
  },
  zoneDeploy: {
    request: Req({ zoneId: z.string(), app: ZoneAppName, manifest: z.string().min(1) }),
    response: ZoneApp,
  },
  zoneApps: {
    request: Req({ zoneId: z.string() }),
    response: z.object({ items: z.array(ZoneApp) }),
  },
  zoneRemoveApp: {
    request: Req({ zoneId: z.string(), app: ZoneAppName }),
    response: z.object({ removed: z.array(z.string()) }),
  },
  zoneLogs: {
    request: Req({ zoneId: z.string(), app: ZoneAppName, tail: z.number().int().min(1).max(2000).default(200) }),
    response: z.object({ sources: z.array(z.object({ source: z.string(), lines: z.array(z.string()) })) }),
  },
  zoneStatus: {
    request: Req({ zoneId: z.string() }),
    response: z.object({
      zoneId: z.string(),
      state: z.enum(["provisioning", "ready", "failed", "deleted"]),
      handle: z.string().optional(),
      used: z.object({ cpus: z.number().optional(), memory: z.string().optional(), pods: z.number().int().optional(), units: z.record(z.string(), z.number()).optional() }).optional(),
      message: z.string().optional(),
    }),
  },
  zoneCredentials: {
    request: Req({ zoneId: z.string() }),
    response: ZoneCredentials,
  },
} as const;

/** Verbs every provider implements; the zone verbs are optional (`capabilities.zoneKinds` says which a provider has). */
export const CORE_VERBS = ["capabilities", "create", "resume", "pause", "delete", "status", "connect", "list"] as const;
export const ZONE_VERBS = ["zoneCreate", "zoneResize", "zoneDelete", "zoneStatus", "zoneCredentials", "zoneDeploy", "zoneApps", "zoneRemoveApp", "zoneLogs"] as const;
export type ZoneVerb = (typeof ZONE_VERBS)[number];
/**
 * Optional verbs for disk snapshots and fork: a provider that advertises `capabilities.snapshots` or
 * `capabilities.fork` implements `probe`, and the snapshot verbs with `snapshots.disk`.
 */
export const SNAPSHOT_VERBS = ["probe", "snapshotCreate", "snapshotStatus", "snapshotDelete", "snapshotRestore"] as const;
export type SnapshotVerb = (typeof SNAPSHOT_VERBS)[number];
/** The optional pricing verb: a provider that advertises `capabilities.estimate` implements it. */
export const COST_VERBS = ["estimate"] as const;
export type CostVerb = (typeof COST_VERBS)[number];
export type OptionalVerb = ZoneVerb | SnapshotVerb | CostVerb;

export type Verb = keyof typeof Verbs;
export const VERBS = Object.keys(Verbs) as Verb[];
export type VerbRequest<V extends Verb> = z.input<(typeof Verbs)[V]["request"]>;
export type ParsedRequest<V extends Verb> = z.output<(typeof Verbs)[V]["request"]>;
export type VerbResponse<V extends Verb> = z.output<(typeof Verbs)[V]["response"]>;
/** What a handler may return: fields with defaults can be left out. */
export type VerbResponseInput<V extends Verb> = z.input<(typeof Verbs)[V]["response"]>;

export type Capabilities = VerbResponse<"capabilities">;
