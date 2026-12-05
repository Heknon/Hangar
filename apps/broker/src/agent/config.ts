import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { AGENT_CONTROL_VERBS, AGENT_STORE_VERBS, AgentProviderName, Verbs } from "@islet/protocol";
import { parseOrThrow } from "@islet/core";
import { distinctDockerPrefixes, ProviderConfig, readYaml } from "../config.ts";

/** The verbs an agent's policy may name: every provider verb, the two control calls and the two on its snapshot store. */
export const AGENT_VERBS = [...Object.keys(Verbs), ...AGENT_CONTROL_VERBS, ...AGENT_STORE_VERBS] as readonly string[];

const VerbName = z.string().refine((verb) => AGENT_VERBS.includes(verb), { message: `a provider verb (${Object.keys(Verbs).join(", ")}), ${AGENT_CONTROL_VERBS.join(", ")} or ${AGENT_STORE_VERBS.join(", ")}` });

/**
 * What the agent lets the control plane ask of it, checked before every call. `providers` limits the providers
 * calls may use (default: all of agent.yaml's); `allow` limits the verbs (default: all); `deny` refuses verbs
 * whatever else says (`delete` keeps every environment it runs from being deleted through the control plane).
 */
export const AgentPolicy = z.strictObject({
  providers: z.array(AgentProviderName).optional(),
  allow: z.array(VerbName).optional(),
  deny: z.array(VerbName).default([]),
});
export type AgentPolicy = z.infer<typeof AgentPolicy>;

export const AgentGatewayConfig = z.strictObject({
  /** Where the gateway listens (default 127.0.0.1:7480; port 0 takes a free one). */
  listen: z.strictObject({ host: z.string().default("127.0.0.1"), port: z.number().int().min(0).max(65535).default(7480) }).default({ host: "127.0.0.1", port: 7480 }),
  /** The URL clients connect to: your ingress or tunnel. Default: http://<listen host>:<port>. */
  publicUrl: z.url({ protocol: /^https?$/ }).optional(),
  /** Route `<envId>--<runtime>.<hostSuffix>` hosts (a wildcard DNS name pointing at the gateway). */
  hostSuffix: z.string().regex(/^[a-z0-9.-]+(:\d+)?$/).optional(),
});
export type AgentGatewayConfig = z.infer<typeof AgentGatewayConfig>;

/**
 * Where the agent keeps its environments' light snapshots (docs/agent.md, "Snapshots"): a directory on this host,
 * or an S3 bucket whose keys are read from the agent's environment. The control plane never sees the keys, the
 * bucket or the directory; it records each snapshot's id, size, digest and the store's name and location (a hash).
 */
export const AgentSnapshotStoreConfig = z.union([
  z.strictObject({ name: AgentProviderName, filesystem: z.strictObject({ dir: z.string().min(1) }) }),
  z.strictObject({
    name: AgentProviderName,
    s3: z.strictObject({
      endpoint: z.url({ protocol: /^https?$/ }),
      region: z.string().default("us-east-1"),
      bucket: z.string().min(1),
      prefix: z.string().default(""),
      forcePathStyle: z.boolean().default(false),
      accessKeyIdEnv: z.string().default("AWS_ACCESS_KEY_ID"),
      secretAccessKeyEnv: z.string().default("AWS_SECRET_ACCESS_KEY"),
      sessionTokenEnv: z.string().default("AWS_SESSION_TOKEN"),
    }),
  }),
]);
export type AgentSnapshotStoreConfig = z.infer<typeof AgentSnapshotStoreConfig>;

export const AgentSnapshotsConfig = z.strictObject({
  /** Where environments put and get their snapshots (default 127.0.0.1:7481; port 0 takes a free one). */
  listen: z.strictObject({ host: z.string().default("127.0.0.1"), port: z.number().int().min(0).max(65535).default(7481) }).default({ host: "127.0.0.1", port: 7481 }),
  /** The URL environments reach that on (a container on Linux reaches the host at Docker's bridge, 172.17.0.1; on Docker Desktop at host.docker.internal). Default: http://<listen host>:<port>. */
  url: z.url({ protocol: /^https?$/ }).optional(),
  store: AgentSnapshotStoreConfig,
  /** Archives going in or out at once (default 4); more are answered 503 to retry. Each is spooled to disk, not held in memory. */
  concurrency: z.number().int().min(1).max(64).optional(),
  /** Where an upload is spooled before it goes to the store (default: the system's temporary directory). */
  spoolDir: z.string().optional(),
});
export type AgentSnapshotsConfig = z.infer<typeof AgentSnapshotsConfig>;

/** agent.yaml: its providers as broker.yaml declares them, its gateway, and its local policy. */
export const AgentFileConfig = z.strictObject({
  /** The control plane's URL (or --control-plane, ISLET_AGENT_CONTROL_PLANE). */
  controlPlane: z.url({ protocol: /^https?$/ }).optional(),
  /** What the agent is called in agent lists (default: the host's name); used at enrollment only. */
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/).optional(),
  /** Where its credential, gateway token, audit log and status live (default $XDG_STATE_HOME/islet/agent). */
  stateDir: z.string().optional(),
  providers: z.record(AgentProviderName, ProviderConfig).default({}).superRefine((providers, ctx) => distinctDockerPrefixes(providers, ctx)),
  /** Its gateway; absent: none, and its environments take no shells, ports or runs. */
  gateway: AgentGatewayConfig.optional(),
  /** Its snapshot store; absent: its environments' light snapshots go to the control plane, or none under agent-only custody. */
  snapshots: AgentSnapshotsConfig.optional(),
  policy: AgentPolicy.default({ deny: [] }),
  /** The longest one poll waits for work, in seconds (default: what the control plane says, 25). */
  pollWaitSeconds: z.number().min(1).max(55).optional(),
  /** Calls run at once. */
  concurrency: z.number().int().min(1).max(32).default(4),
  /** The audit log (JSONL, appended); default <stateDir>/audit.jsonl. */
  audit: z.string().optional(),
});
export type AgentFileConfig = z.infer<typeof AgentFileConfig>;

export function loadAgentConfig(path: string | undefined): AgentFileConfig {
  if (!path) return AgentFileConfig.parse({});
  const config = parseOrThrow(AgentFileConfig, readYaml(path), path);
  const base = resolve(path, "..");
  const at = (p: string | undefined) => (p && !isAbsolute(p) ? resolve(base, p) : p);
  const snapshots = config.snapshots && "filesystem" in config.snapshots.store ? { ...config.snapshots, store: { ...config.snapshots.store, filesystem: { dir: at(config.snapshots.store.filesystem.dir)! } } } : config.snapshots;
  return { ...config, ...(config.stateDir ? { stateDir: at(config.stateDir) } : {}), ...(config.audit ? { audit: at(config.audit) } : {}), ...(snapshots ? { snapshots } : {}) };
}

/** $XDG_STATE_HOME/islet/agent, or ~/.local/state/islet/agent. */
export function defaultStateDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(env.HOME ?? homedir(), ".local", "state");
  return join(base, "islet", "agent");
}
