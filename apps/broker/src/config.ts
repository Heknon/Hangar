import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parseOrThrow } from "@hangar/core";

const Listen = z.strictObject({ host: z.string().default("0.0.0.0"), port: z.number().int().min(0).default(8080) });

const TokenAuth = z.strictObject({
  kind: z.literal("token"),
  tokens: z.record(z.string().min(16), z.strictObject({ user: z.string().min(1), name: z.string().optional(), admin: z.boolean().default(false) })),
});
const OidcAuth = z.strictObject({
  kind: z.literal("oidc"),
  oidc: z.strictObject({
    issuer: z.url(),
    clientId: z.string(),
    audience: z.string().optional(),
    userClaim: z.string().default("preferred_username"),
  }),
  admins: z.array(z.string()).default([]),
});

const ProviderConfig = z.union([
  z.strictObject({ cli: z.array(z.string()).min(1), env: z.record(z.string(), z.string()).default({}) }),
  z.strictObject({ http: z.url(), token: z.string().optional() }),
]);

export const RuntimeInfo = z.strictObject({ name: z.string(), version: z.string(), kind: z.enum(["ws", "ssh", "none"]) });
export type RuntimeInfo = z.infer<typeof RuntimeInfo>;

export const DEFAULT_RUNTIMES: RuntimeInfo[] = [
  { name: "echo", version: "0.1.0", kind: "ws" },
  { name: "agents", version: "0.1.0", kind: "none" },
  { name: "t3-server", version: "0.0.40", kind: "ws" },
  { name: "sshd", version: "0.1.0", kind: "ssh" },
];

export const GatewaySection = z.strictObject({
  listen: Listen.default({ host: "0.0.0.0", port: 8081 }),
  /** Where the gateway reaches the broker (JWKS, activity); defaults to publicUrl. */
  brokerUrl: z.url().optional(),
  /** Host routing: `<envId>--<runtime>.<hostSuffix>`; defaults to the top-level gatewayHostSuffix. */
  hostSuffix: z.string().optional(),
  idleTimeoutMinutes: z.number().positive().default(60),
  activityIntervalSeconds: z.number().positive().default(30),
});

export const BrokerConfig = z.strictObject({
  instanceName: z.string().min(1),
  publicUrl: z.url(),
  gatewayUrl: z.url(),
  /** When set, connect returns `<scheme>://<envId>--<runtime>.<suffix>[:port]/` instead of the path form. */
  gatewayHostSuffix: z.string().optional(),
  listen: Listen.default({ host: "0.0.0.0", port: 8080 }),
  dataDir: z.string(),
  auth: z.discriminatedUnion("kind", [TokenAuth, OidcAuth]),
  providers: z.record(z.string(), ProviderConfig).refine((p) => Object.keys(p).length > 0, "at least one provider is required"),
  defaultProvider: z.string().optional(),
  templates: z.string().optional(),
  defaultTemplate: z.string().default("default"),
  policy: z.string().optional(),
  gatewaySecret: z.string().min(16),
  /** Browser origins allowed to call the API (harnesses like T3 Code's web app). Bearer auth only, so "*" is safe. */
  corsOrigins: z.array(z.string()).default(["*"]),
  reaper: z.strictObject({ intervalSeconds: z.number().positive().default(60) }).default({ intervalSeconds: 60 }),
  runtimes: z.array(RuntimeInfo).default(DEFAULT_RUNTIMES),
  gateway: GatewaySection.optional(),
});
export type BrokerConfig = z.infer<typeof BrokerConfig>;
export type AuthConfig = BrokerConfig["auth"];

/** The subset of a broker config the gateway needs, so a gateway-only file can stay small. */
export const GatewayFileConfig = z.object({
  publicUrl: z.url(),
  gatewaySecret: z.string().min(16),
  gatewayHostSuffix: z.string().optional(),
  gateway: GatewaySection.default({ listen: { host: "0.0.0.0", port: 8081 }, idleTimeoutMinutes: 60, activityIntervalSeconds: 30 }),
});
export type GatewayFileConfig = z.infer<typeof GatewayFileConfig>;

function readYaml(path: string): unknown {
  return parseYaml(readFileSync(path, "utf8"));
}

/** Load broker.yaml; relative paths resolve against the file's directory. */
export function loadBrokerConfig(path: string): BrokerConfig {
  const config = parseOrThrow(BrokerConfig, readYaml(path), path);
  const base = dirname(resolve(path));
  const rel = (p: string | undefined) => (p === undefined ? undefined : resolve(base, p));
  return { ...config, dataDir: resolve(base, config.dataDir), templates: rel(config.templates), policy: rel(config.policy) };
}

export function loadGatewayConfig(path: string): GatewayFileConfig {
  return parseOrThrow(GatewayFileConfig, readYaml(path), path);
}
