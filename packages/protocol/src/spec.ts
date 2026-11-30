import { z } from "zod";
import { OperatorEnvironment, PackageOverrides } from "./packages.ts";
import { PauseLevel } from "./pause.ts";
import { Arch, Capacity, Region } from "./placement.ts";
import { ComponentName } from "./runtime.ts";
import { ZoneCeiling } from "./zones.ts";

/** `${secret:<name>}` reference syntax, allowed only in env-like maps. */
export const SECRET_REF = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;

const EnvMap = z.record(z.string(), z.string().nullable());

const LifecycleCommand = z.union([
  z.string(),
  z.array(z.string()).min(1),
  z.record(z.string(), z.union([z.string(), z.array(z.string()).min(1)])),
]);
export type LifecycleCommand = z.infer<typeof LifecycleCommand>;

export const McpServer = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: EnvMap.optional(),
  }),
  z.strictObject({
    type: z.literal("http"),
    url: z.url(),
    headers: EnvMap.optional(),
  }),
]);
export type McpServer = z.infer<typeof McpServer>;

import { Duration, durationMs } from "./duration.ts";
export { Duration, durationMs } from "./duration.ts";

/**
 * One step of a pause escalation: the first pauses `idle` after the last activity, each later one goes
 * deeper `after` that long in the previous step. Without `level`, the broker's usual choice applies.
 */
export const PauseStep = z.strictObject({ idle: Duration.optional(), after: Duration.optional(), level: PauseLevel.optional() });
export type PauseStep = z.infer<typeof PauseStep>;

/** `{ idle: 2h }` then `{ after: 3d, level: archive }`: the first step has `idle`, every later one `after`. */
export const PauseSteps = z
  .array(PauseStep)
  .min(1)
  .max(4)
  .superRefine((steps, ctx) => {
    steps.forEach((step, i) => {
      if (i === 0 && (!step.idle || step.after)) ctx.addIssue({ code: "custom", path: [i], message: "the first pause step has idle (and no after)" });
      if (i > 0 && (!step.after || step.idle)) ctx.addIssue({ code: "custom", path: [i], message: "every pause step after the first has after (and no idle)" });
    });
  });

/**
 * Both clocks run from the last activity: `idleTimeout` pauses the environment, `ttl` deletes it and its disk.
 * `pause` escalates over time; `idleTimeout` is shorthand for its first step.
 */
export const Lifecycle = z
  .strictObject({
    idleTimeout: Duration.optional(),
    pause: PauseSteps.optional(),
    ttl: Duration.optional(),
    /** Defaults to true: the workspace and home directory survive a pause. `false` wipes them on pause. */
    persistent: z.boolean().optional(),
  })
  .refine((l) => !l.idleTimeout || !l.ttl || durationMs(l.ttl) > durationMs(l.idleTimeout), {
    message: "ttl must be longer than idleTimeout",
    path: ["ttl"],
  })
  .refine((l) => !l.idleTimeout || !l.pause?.[0]?.idle || l.pause[0].idle === l.idleTimeout, {
    message: "idleTimeout is shorthand for pause[0].idle: set one, or the same value in both",
    path: ["idleTimeout"],
  });

/** Who shares one volume: each environment its own, every environment of a template, or every environment of a user. */
export const StorageScope = z.enum(["environment", "template", "user"]);
export type StorageScope = z.infer<typeof StorageScope>;

/**
 * A storage volume after policy resolved the spec's `storage` name: what the provider builds. Environments
 * of one `key` share the volume, each in `envs/<envId>/`; `exclusive` volumes take one environment at a time.
 */
export const ResolvedVolume = z.strictObject({
  name: z.string().min(1),
  scope: StorageScope,
  /** The template name or the user for shared scopes; absent for `environment`. */
  key: z.string().min(1).optional(),
  size: z.string().optional(),
  access: z.enum(["exclusive", "shared"]),
  class: z.string().optional(),
});
export type ResolvedVolume = z.infer<typeof ResolvedVolume>;

/** Snapshot settings policy resolved for this environment: what the bundle needs to take them. */
export const ResolvedSnapshots = z.strictObject({
  /** Also snapshot this often while the environment is active (besides every stop). */
  interval: Duration,
  /** Larger snapshots are refused rather than truncated. */
  maxSize: z.string(),
});
export type ResolvedSnapshots = z.infer<typeof ResolvedSnapshots>;

export const HangarCustomizations = z.strictObject({
  schemaVersion: z.literal(1).optional(),
  template: z.string().optional(),
  repo: z.strictObject({ url: z.string().min(1), ref: z.string().optional() }).optional(),
  agents: z.array(z.string()).optional(),
  /**
   * The runtimes to run besides control (`name` or `name@range`). Absent: the default set (agents). `[]`: control
   * alone. Layers join their lists; a create request's list replaces them (see CreateEnvironmentRequest).
   */
  runtimes: z.array(z.string()).optional(),
  env: EnvMap.optional(),
  secrets: z.array(z.string()).optional(),
  network: z.string().optional(),
  /** The CPU architecture, the same on every provider (the environment contract, next.md section 19). */
  arch: Arch.optional(),
  /** `on-demand` (the default), `spot`, or `spot-with-fallback`. */
  capacity: Capacity.optional(),
  /** A portable region (`eu`, `eu-de`, `us-east`) or a provider's own location name, which works only there. */
  region: Region.optional(),
  lifecycle: Lifecycle.optional(),
  mcp: z.record(z.string(), McpServer.nullable()).optional(),
  skills: z.array(z.string()).optional(),
  /** Forge hosts whose tokens the environment receives; omitted means every connected forge policy allows. */
  forges: z.array(z.string().min(1)).optional(),
  /** A storage volume policy defines, for the workspace and home directory; omitted means a disk of the environment's own. */
  storage: z.string().min(1).optional(),
  /** Set by policy from `storage`, never by a layer: what the provider mounts. */
  volume: ResolvedVolume.optional(),
  /**
   * Extra paths (`~/…` or absolute) a snapshot keeps, besides what runtimes and agent CLIs declare.
   * A snapshot also keeps uncommitted work in the repo, so a deleted environment can be resumed.
   */
  state: z.array(z.string().regex(/^(~\/|\/)[^\0]*$/, "state paths start with ~/ or /")).optional(),
  /** Set by policy when snapshots are enabled, never by a layer. */
  snapshots: ResolvedSnapshots.optional(),
  /** Zones this kind of environment may request (a template's ceiling; later layers can only narrow it). */
  zones: ZoneCeiling.optional(),
  /** Per-ecosystem default Artifactory repository, within policy's `artifactory.allowRepos`. */
  packages: PackageOverrides.optional(),
  /**
   * Markdown for every agent's user-scope instructions, after the operator's. Layers add, not replace:
   * resolution keys each layer's text (`1-template`, `3-user`) and policy joins them under headings.
   */
  instructions: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  /**
   * Force where a component comes from instead of detecting it: `image` uses the image's even at an
   * incompatible version, `bundle` puts the bundle's ahead of the image's on PATH.
   */
  tools: z.partialRecord(ComponentName, z.enum(["image", "bundle"])).optional(),
  operator: OperatorEnvironment.optional(),
  locked: z.array(z.string()).optional(),
});
export type HangarCustomizations = z.infer<typeof HangarCustomizations>;

const Size = z.string().regex(/^\d+(\.\d+)?\s*(kb|mb|gb|tb)$/i, "expected a size like 8gb");

export const HostRequirements = z.strictObject({
  cpus: z.number().positive().optional(),
  memory: Size.optional(),
  storage: Size.optional(),
  gpu: z.union([z.boolean(), z.literal("optional")]).optional(),
});
export type HostRequirements = z.infer<typeof HostRequirements>;

/** Fields every provider must support. */
export const REQUIRED_FIELDS = [
  "name",
  "image",
  "containerEnv",
  "remoteEnv",
  "onCreateCommand",
  "postCreateCommand",
  "postStartCommand",
  "hostRequirements",
  "workspaceFolder",
  "remoteUser",
  "customizations",
] as const;

/** Fields a provider may support or refuse with `unsupported_field`. `build` and `features` need an image builder. */
export const OPTIONAL_FIELDS = ["build", "features", "mounts", "runArgs", "forwardPorts", "dockerComposeFile"] as const;

/**
 * A devcontainer.json (after JSONC parsing). Unknown top-level fields are kept so that
 * providers can pass them through or refuse them; they are never silently dropped.
 */
export const Spec = z.looseObject({
  name: z.string().optional(),
  image: z.string().optional(),
  build: z
    .strictObject({
      dockerfile: z.string(),
      context: z.string().optional(),
      args: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  features: z.record(z.string(), z.unknown()).optional(),
  containerEnv: EnvMap.optional(),
  remoteEnv: EnvMap.optional(),
  onCreateCommand: LifecycleCommand.optional(),
  postCreateCommand: LifecycleCommand.optional(),
  postStartCommand: LifecycleCommand.optional(),
  hostRequirements: HostRequirements.optional(),
  workspaceFolder: z.string().optional(),
  remoteUser: z.string().optional(),
  customizations: z
    .looseObject({ hangar: HangarCustomizations.optional() })
    .optional(),
});
export type Spec = z.infer<typeof Spec>;

/** A spec after resolution: the image and Hangar settings are always present. */
export type ResolvedSpec = Spec & {
  customizations: { hangar: HangarCustomizations } & Record<string, unknown>;
};
