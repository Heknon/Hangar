import { z } from "zod";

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

const Duration = z.string().regex(/^\d+(s|m|h|d)$/, "expected a duration like 30m, 2h or 7d");

export const Lifecycle = z.strictObject({
  idleTimeout: Duration.optional(),
  maxLifetime: Duration.optional(),
  persistent: z.boolean().optional(),
});

export const HangarCustomizations = z.strictObject({
  schemaVersion: z.literal(1).optional(),
  template: z.string().optional(),
  repo: z.strictObject({ url: z.string().min(1), ref: z.string().optional() }).optional(),
  agents: z.array(z.string()).optional(),
  runtimes: z.array(z.string()).optional(),
  env: EnvMap.optional(),
  secrets: z.array(z.string()).optional(),
  network: z.string().optional(),
  lifecycle: Lifecycle.optional(),
  mcp: z.record(z.string(), McpServer.nullable()).optional(),
  skills: z.array(z.string()).optional(),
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
