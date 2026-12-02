import { z } from "zod";

/** What the bundle can supply when the environment image lacks it (`/opt/hangar/components/<name>`). */
export const COMPONENT_NAMES = ["node", "t3", "claude-code", "codex", "opencode", "python", "uv", "code-server"] as const;
export const ComponentName = z.enum(COMPONENT_NAMES);
export type ComponentName = z.infer<typeof ComponentName>;

/** Where bootstrap took a component from: the image (preferred when compatible), the bundle, or neither. */
export const ComponentStatus = z.object({
  name: ComponentName,
  source: z.enum(["image", "bundle", "missing"]),
  version: z.string().optional(),
  path: z.string().optional(),
  note: z.string().optional(),
});
export type ComponentStatus = z.infer<typeof ComponentStatus>;

/**
 * A runtime bundle's manifest, at `/opt/hangar/runtimes/<name>/runtime.json` inside an environment.
 * Paths in `start.command` may use `${HANGAR_HOME}` (the bundle root) and `${PORT}`.
 */
export const RuntimeManifest = z.object({
  /** Never `p` followed by digits: those names are previews' (`p3000` is port 3000's, ports.ts). */
  name: z.string().refine((name) => !/^p[0-9]+$/.test(name), { message: "runtime names of the form p<digits> are reserved for port previews" }),
  version: z.string(),
  description: z.string().optional(),
  /** What `connect` returns for it: a WebSocket server, an SSH server, or nothing (supporting runtime). */
  kind: z.enum(["ws", "ssh", "none"]),
  /** Port inside the environment; for `ws` runtimes the gateway routes to it. */
  port: z.number().int().optional(),
  start: z
    .object({
      command: z.array(z.string()).min(1),
      env: z.record(z.string(), z.string()).default({}),
      /** Run as root instead of remoteUser (only sshd needs this). */
      root: z.boolean().default(false),
    })
    .optional(),
  /** Runs once per start, before `start`, e.g. to write config. */
  setup: z.array(z.string()).optional(),
  health: z
    .union([z.object({ http: z.string() }), z.object({ tcp: z.literal(true) })])
    .optional(),
  /**
   * Started in every environment, first, whether requested or not, and never listed by `connect` (the control
   * runtime): Hangar's own clients reach it through the gateway.
   */
  always: z.boolean().default(false),
  /** Other runtimes this one needs, e.g. t3-server needs agents. */
  requires: z.array(z.string()).default([]),
  /** Paths (`~/…` or absolute) holding this runtime's state, kept by snapshots, e.g. a thread database. */
  state: z.array(z.string()).default([]),
});
export type RuntimeManifest = z.infer<typeof RuntimeManifest>;

/** Written by bootstrap to /run/hangar/bootstrap.json. */
export const BootstrapReport = z.object({
  state: z.enum(["running", "ready", "failed"]),
  step: z.string().optional(),
  message: z.string().optional(),
  log: z.array(z.string()).default([]),
  runtimes: z
    .array(
      z.object({
        name: z.string(),
        version: z.string(),
        kind: z.enum(["ws", "ssh", "none"]),
        port: z.number().optional(),
        healthy: z.boolean(),
        /** The runtime's last log line while it is unhealthy. */
        error: z.string().optional(),
      }),
    )
    .default([]),
  /** Runtimes that were requested but not started, and why (sshd when the entrypoint is not root). */
  skipped: z.array(z.object({ name: z.string(), reason: z.string() })).optional(),
  /** The forge credential agent: never fails bootstrap, only notes its last refresh and error. */
  forge: z.object({ lastRefreshAt: z.string().optional(), hosts: z.array(z.string()).default([]), error: z.string().optional() }).optional(),
  /** Each component the environment needs, and where it came from. */
  components: z.array(ComponentStatus).optional(),
  /** Newest mtime under /run/hangar/activity: a runtime was busy on a user's behalf (e.g. an agent turn). */
  activeAt: z.string().optional(),
  updatedAt: z.string(),
});
export type BootstrapReport = z.infer<typeof BootstrapReport>;

/** Written by the materializer to /run/hangar/materialized.json. */
export const MaterializedReport = z.object({
  agents: z.array(z.string()),
  mcp: z.array(z.object({ name: z.string(), type: z.enum(["stdio", "http"]), writtenTo: z.array(z.string()) })),
  skills: z.array(z.object({ name: z.string(), source: z.string(), digest: z.string(), writtenTo: z.array(z.string()) })),
  /** User-scope instruction files holding the environment's instructions (between hangar markers). */
  instructions: z.array(z.string()).optional(),
});
export type MaterializedReport = z.infer<typeof MaterializedReport>;
