import { hkdfSync } from "node:crypto";
import { parseOrThrow, parsePolicyText, permissivePolicy } from "@islet/core";
import type { Policy } from "@islet/protocol";
import { BrokerConfig } from "../config.ts";
import { originAllowed, vercelPreviewPattern } from "../broker/authjs.ts";

/**
 * The hosted profile: the control plane as a project-kit app on Vercel (docs/operations/hosted.md). It builds the
 * broker's config from the environment variables the kit gives every app (its contract, "Environment variables
 * the app receives") and the few of Islet's own the kit generates, instead of a broker.yaml:
 *
 * | Variable | Becomes |
 * |---|---|
 * | `APP_URL` (previews: `https://$VERCEL_BRANCH_URL`, else `$VERCEL_URL`) | publicUrl; a preview signs in on either |
 * | `ISLET_PREVIEW_ORIGINS` (plain, optional) | more preview origins the dev deployment returns sign-ins to |
 * | `APP_ENV` | the instance's name suffix outside production; nothing else depends on it |
 * | `DATABASE_URL` | database.url, through Neon's pooler in transaction mode when `DATABASE_URL_UNPOOLED` differs |
 * | `DATABASE_URL_UNPOOLED` | migrations only (`bun run db:migrate:deploy`); the function never migrates |
 * | `S3_BUCKET`, `S3_REGION`, `S3_PREFIX`, `S3_ROLE_ARN` | the snapshot store and the hosted store, under `S3_PREFIX` |
 * | `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | local only: MinIO instead of AWS, with keys |
 * | `CRON_SECRET` | the tick endpoint's secret (production only; without it ticks are off) |
 * | `AUTH_SECRET` | signs the sign-in `state` (the redirect proxy) |
 * | `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` | the Google sign-in provider, verified emails only |
 * | `AUTH_URL` | checked against publicUrl when set |
 * | `AUTH_REDIRECT_PROXY_URL` | dev and previews: where Google sends the callback (the dev deployment) |
 * | `ISLET_ENCRYPTION_SECRET` (generated) | the AES-256 key (HKDF) for secrets, keys and payloads at rest |
 * | `ISLET_GATEWAY_SECRET` (generated) | gatewaySecret |
 * | `ISLET_ADMINS` (plain, optional) | auth.admins, comma-separated (`google:<sub>`) |
 *
 * Cloud mode, providers on agents only, payments off (the free beta), background jobs from Vercel Cron, the audit
 * log in Postgres, nothing written outside /tmp.
 */
export type Env = Record<string, string | undefined>;

/** The profile applies with `ISLET_PROFILE=vercel`, or on Vercel (`VERCEL=1`) unless `ISLET_PROFILE=none`. */
export function hostedProfileActive(env: Env): boolean {
  if (env.ISLET_PROFILE === "vercel") return true;
  if (env.ISLET_PROFILE === "none") return false;
  return env.VERCEL === "1";
}

/** Every variable the profile reads, with what it is for: `.env.example` and the docs list these. */
export const HOSTED_VARIABLES: readonly { name: string; from: "kit" | "generated" | "plain" | "vercel" | "local"; about: string }[] = [
  { name: "ISLET_PROFILE", from: "plain", about: "vercel to use this profile off Vercel (tests, a local run); none to turn it off on Vercel" },
  { name: "APP_ENV", from: "kit", about: "production, dev or preview" },
  { name: "APP_URL", from: "kit", about: "the deployment's public origin; unset in previews" },
  { name: "VERCEL", from: "vercel", about: "set to 1 on Vercel" },
  { name: "VERCEL_URL", from: "vercel", about: "the deployment's own *.vercel.app host" },
  { name: "VERCEL_BRANCH_URL", from: "vercel", about: "the branch's *.vercel.app host" },
  { name: "VERCEL_OIDC_TOKEN", from: "vercel", about: "the function's OIDC token, when not given per request" },
  { name: "CRON_SECRET", from: "kit", about: "production only: Vercel Cron's bearer secret for /internal/tick/<job>" },
  { name: "DATABASE_URL", from: "kit", about: "Postgres, pooled (Neon's PgBouncer, transaction mode)" },
  { name: "DATABASE_URL_UNPOOLED", from: "kit", about: "Postgres, direct: migrations" },
  { name: "S3_BUCKET", from: "kit", about: "the bucket the control plane stores snapshots in" },
  { name: "S3_REGION", from: "kit", about: "the bucket's region" },
  { name: "S3_PREFIX", from: "kit", about: "every key's prefix: empty in production, dev/ or preview/pr-<n>/" },
  { name: "S3_ROLE_ARN", from: "kit", about: "the IAM role the function assumes with its Vercel OIDC token" },
  { name: "S3_ENDPOINT", from: "local", about: "local only: an S3-compatible endpoint (MinIO) instead of AWS" },
  { name: "S3_ACCESS_KEY_ID", from: "local", about: "local only: the endpoint's access key" },
  { name: "S3_SECRET_ACCESS_KEY", from: "local", about: "local only: the endpoint's secret key" },
  { name: "AUTH_SECRET", from: "kit", about: "signs the sign-in state; shared by dev and previews" },
  { name: "AUTH_GOOGLE_ID", from: "kit", about: "the Google OAuth client id" },
  { name: "AUTH_GOOGLE_SECRET", from: "kit", about: "the Google OAuth client secret" },
  { name: "AUTH_URL", from: "kit", about: "the sign-in origin (production and dev); unset in previews" },
  { name: "AUTH_REDIRECT_PROXY_URL", from: "kit", about: "dev and previews: the dev deployment's /api/auth" },
  { name: "ISLET_PREVIEW_ORIGINS", from: "plain", about: "optional: more preview origins dev returns sign-ins to, comma-separated (exact, or one * as in https://<project>-*-<team>.vercel.app)" },
  { name: "ISLET_ENCRYPTION_SECRET", from: "generated", about: "derives the key that encrypts secrets, signing keys and queued agent calls at rest" },
  { name: "ISLET_GATEWAY_SECRET", from: "generated", about: "the shared secret of a gateway run beside the control plane (none by default)" },
  { name: "ISLET_ADMINS", from: "plain", about: "optional: operator admins, comma-separated, as google:<subject>" },
  { name: "ISLET_INSTANCE_NAME", from: "plain", about: "optional: the name the console and CLI show (default Islet)" },
  { name: "ISLET_INLINE_WAIT_SECONDS", from: "plain", about: "optional: how long a request waits on an agent before answering 202 (default 20)" },
  { name: "ISLET_DB_MAX_CONNECTIONS", from: "plain", about: "optional: connections per function instance (default 3)" },
  { name: "ISLET_POLICY", from: "plain", about: "optional: the policy, as YAML or one line of JSON (default: everything allowed, snapshots on)" },
  { name: "ISLET_IDLE_TICKS", from: "plain", about: "optional: off runs every tick against Postgres, even with nothing to do (default on)" },
  { name: "ISLET_AGENT_POLL", from: "plain", about: "optional: long holds every agent poll open and answers it from Postgres (default adaptive)" },
  { name: "OTEL_EXPORTER_OTLP_ENDPOINT", from: "plain", about: "optional: where traces and metrics are pushed (OTLP over HTTP)" },
  { name: "AUTH_GOOGLE_ISSUER", from: "local", about: "local only: another OpenID Connect issuer in place of Google's (a test identity provider)" },
  { name: "ISLET_ENVIRONMENT_BROKER_URL", from: "local", about: "local only: where environments reach the control plane when APP_URL is not reachable from them" },
];

/** What the hosted profile gives the broker: its config, and how it gets its S3 credentials. */
export interface HostedProfile {
  config: BrokerConfig;
  /** Where its S3 credentials come from: the role, by the function's OIDC token, or static keys (local MinIO). */
  s3: { bucket: string; region: string; prefix: string; endpoint: string } & ({ kind: "role"; roleArn: string } | { kind: "keys"; accessKeyId: string; secretAccessKey: string } | { kind: "chain" });
  /** The return origins the dev deployment accepts sign-ins for, for the docs and the log. */
  returnOrigins: string[];
  /** ISLET_POLICY, or everything allowed with snapshots on (no policy file is deployed). */
  policy: Policy;
  /** The idle marker (hosted/idle.ts), when ticks may skip Postgres: production, unless ISLET_IDLE_TICKS is off. */
  idle?: { endpoint: string; region: string; bucket: string; key: string; forcePathStyle: boolean };
  /** Adaptive polling's agent signals (hosted/presence.ts): keys under `prefix`, unless ISLET_AGENT_POLL is long. */
  agentSignals?: { endpoint: string; region: string; bucket: string; prefix: string; forcePathStyle: boolean };
}

/** How often an idle agent polls a hosted control plane (adaptive polling), in seconds. */
export const AGENT_IDLE_POLL_SECONDS = 30;

/** The hosted policy without ISLET_POLICY: the permissive one, with light snapshots on (they go to agents' stores). */
export function hostedPolicy(env: Env): Policy {
  const text = env.ISLET_POLICY?.trim();
  if (text) return parsePolicyText(text, "ISLET_POLICY");
  const policy = permissivePolicy();
  return { ...policy, snapshots: { ...policy.snapshots, enabled: true } };
}

const need = (env: Env, name: string, why: string): string => {
  const value = env[name]?.trim();
  if (!value) throw new Error(`the hosted profile needs ${name} (${why})`);
  return value;
};

const origin = (url: string, name: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) throw new Error(`${name} must be https (or http on localhost)`);
  return parsed.origin;
};

/** The AES-256 key, from the generated secret: HKDF-SHA256, so the secret's alphabet and length do not matter. */
export function encryptionKeyFrom(secret: string): string {
  if (secret.length < 32) throw new Error("ISLET_ENCRYPTION_SECRET must be at least 32 characters (the kit generates 48)");
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), Buffer.from("islet encryption key v1"), 32)).toString("base64");
}

/**
 * The previews the dev deployment returns sign-ins to: the project's own preview hosts, from its deployment URL
 * (and branch URL, when Vercel gives one), and ISLET_PREVIEW_ORIGINS. The same in dev and every preview, which
 * share the project and the team.
 */
export function previewOrigins(env: Env): string[] {
  const derived = vercelPreviewPattern(env.VERCEL_URL?.trim(), env.VERCEL_BRANCH_URL?.trim() || undefined) ?? vercelPreviewPattern(env.VERCEL_URL?.trim());
  const listed = (env.ISLET_PREVIEW_ORIGINS ?? "").split(",").map((each) => each.trim()).filter(Boolean);
  for (const each of listed) {
    if (!/^https:\/\/[a-z0-9*.-]+$/.test(each) || (each.match(/\*/g) ?? []).length > 1 || /\*\.|\.\*/.test(each)) {
      throw new Error(`ISLET_PREVIEW_ORIGINS holds ${JSON.stringify(each)}: give https origins, each with at most one * inside a host label`);
    }
  }
  return [...new Set([...(derived ? [derived] : []), ...listed])];
}

/**
 * The deployment's public origin, and in a preview its other one. APP_URL when set; a preview (no APP_URL) answers
 * on its deployment URL and its branch URL, and signs in on each that the dev deployment returns sign-ins to
 * (accounts.ts, signInOrigin): publicUrl is the branch URL when it is one of those, else the deployment URL.
 */
export function publicOrigins(env: Env): { publicUrl: string; selfOrigins: string[] } {
  if (env.APP_URL?.trim()) return { publicUrl: origin(env.APP_URL.trim(), "APP_URL"), selfOrigins: [] };
  const hosts = [env.VERCEL_BRANCH_URL?.trim(), env.VERCEL_URL?.trim()].filter((h): h is string => !!h).map((h) => origin(`https://${h}`, "VERCEL_URL"));
  if (!hosts.length) throw new Error("the hosted profile needs APP_URL (or, in a preview, VERCEL_BRANCH_URL or VERCEL_URL)");
  const patterns = previewOrigins(env);
  const signIn = hosts.filter((h) => originAllowed(h, patterns));
  const publicUrl = signIn[0] ?? hosts[0]!;
  return { publicUrl, selfOrigins: [...new Set(hosts)].filter((h) => h !== publicUrl) };
}

/** The deployment's public origin (publicOrigins). */
export function publicOrigin(env: Env): string {
  return publicOrigins(env).publicUrl;
}

/** Every S3 key the control plane writes starts with S3_PREFIX: `""`, `dev/` or `preview/pr-<n>/`. */
export function s3Prefix(env: Env): string {
  const prefix = env.S3_PREFIX?.trim() ?? "";
  if (prefix && !/^[A-Za-z0-9!_.*'()/-]+\/$/.test(prefix)) throw new Error(`S3_PREFIX must end with / and hold only key-safe characters (it is ${JSON.stringify(prefix)})`);
  return prefix;
}

const seconds = (env: Env, name: string, fallback: number, min: number, max: number): number => {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return value;
};

/**
 * The broker config the hosted profile builds from `env`. Throws, naming the variable, when one it needs is
 * missing or wrong: a deployment that cannot serve says why at its first request.
 */
export function hostedProfile(env: Env): HostedProfile {
  const { publicUrl, selfOrigins } = publicOrigins(env);
  const appEnv = env.APP_ENV?.trim() || "local";
  if (!["production", "dev", "preview", "local"].includes(appEnv)) throw new Error(`APP_ENV is ${appEnv}; the kit sets production, dev or preview`);
  if (env.AUTH_URL?.trim() && origin(env.AUTH_URL.trim(), "AUTH_URL") !== publicUrl) {
    throw new Error(`AUTH_URL's origin is not APP_URL's: the sign-in callback would go to another deployment`);
  }

  // Postgres: the pooled URL serves requests; the unpooled one is for migrations, which run before each deploy.
  const databaseUrl = need(env, "DATABASE_URL", "the Postgres connection the kit gives the app");
  const unpooled = env.DATABASE_URL_UNPOOLED?.trim();
  const pooled = !!unpooled && unpooled !== databaseUrl;

  // S3: the bucket, under the prefix; on Vercel through the role, locally MinIO's keys or the default chain.
  const bucket = need(env, "S3_BUCKET", "where the control plane stores snapshots");
  const region = need(env, "S3_REGION", "the bucket's region");
  const prefix = s3Prefix(env);
  const endpoint = env.S3_ENDPOINT?.trim() ? origin(env.S3_ENDPOINT.trim(), "S3_ENDPOINT") : `https://s3.${region}.amazonaws.com`;
  const roleArn = env.S3_ROLE_ARN?.trim();
  const keys = env.S3_ACCESS_KEY_ID?.trim() && env.S3_SECRET_ACCESS_KEY?.trim() ? { accessKeyId: env.S3_ACCESS_KEY_ID.trim(), secretAccessKey: env.S3_SECRET_ACCESS_KEY.trim() } : undefined;
  const s3: HostedProfile["s3"] = roleArn ? { bucket, region, prefix, endpoint, kind: "role", roleArn } : keys ? { bucket, region, prefix, endpoint, kind: "keys", ...keys } : { bucket, region, prefix, endpoint, kind: "chain" };
  // MinIO and other local endpoints want path-style URLs; AWS gets virtual-hosted ones.
  const pathStyle = !!env.S3_ENDPOINT?.trim();

  // Sign-in: Google, verified emails only, with the Auth.js callback and the redirect proxy for previews.
  const googleId = need(env, "AUTH_GOOGLE_ID", "the Google OAuth client");
  need(env, "AUTH_GOOGLE_SECRET", "the Google OAuth client's secret");
  need(env, "AUTH_SECRET", "signs the sign-in state");
  const proxy = env.AUTH_REDIRECT_PROXY_URL?.trim() ? new URL(env.AUTH_REDIRECT_PROXY_URL.trim()) : undefined;
  if (proxy) origin(proxy.href, "AUTH_REDIRECT_PROXY_URL");
  const returnOrigins = [...new Set([...(proxy ? [proxy.origin] : []), publicUrl, ...previewOrigins(env), "http://localhost:*", "http://127.0.0.1:*"])];

  const encryptionKey = encryptionKeyFrom(need(env, "ISLET_ENCRYPTION_SECRET", "generated by the kit: the key for data at rest"));
  const gatewaySecret = need(env, "ISLET_GATEWAY_SECRET", "generated by the kit");
  const admins = (env.ISLET_ADMINS ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  // Vercel Cron calls each tick once a minute at most: a job's interval sits a little under its cron's period, so
  // a call a little early still runs it.
  const minute = 50;

  const agentPoll = env.ISLET_AGENT_POLL?.trim().toLowerCase() || "adaptive";
  if (!["adaptive", "long"].includes(agentPoll)) throw new Error("ISLET_AGENT_POLL must be adaptive or long");
  const adaptive = agentPoll === "adaptive";
  const raw = {
    instanceName: env.ISLET_INSTANCE_NAME?.trim() || (appEnv === "production" || appEnv === "local" ? "Islet" : `Islet (${appEnv})`),
    publicUrl,
    // No gateway of its own: environments run on agents, whose gateways serve them. Nothing is served here.
    gatewayUrl: publicUrl,
    allowSharedHost: true,
    ...(env.ISLET_ENVIRONMENT_BROKER_URL?.trim() ? { environmentBrokerUrl: env.ISLET_ENVIRONMENT_BROKER_URL.trim() } : {}),
    dataDir: "/tmp/islet",
    database: { url: databaseUrl, ...(pooled ? { pooler: "transaction" } : {}), maxConnections: seconds(env, "ISLET_DB_MAX_CONNECTIONS", 3, 1, 20), migrate: false },
    encryptionKey,
    gatewaySecret,
    // Vercel's edge sets x-forwarded-for to the client's address, replacing what the client sent.
    trustedProxyHops: 1,
    mode: "cloud",
    billing: { payments: { provider: "none" } },
    auth: {
      providers: [
        {
          kind: "oidc",
          id: "google",
          label: "Google",
          issuer: env.AUTH_GOOGLE_ISSUER?.trim() ? origin(env.AUTH_GOOGLE_ISSUER.trim(), "AUTH_GOOGLE_ISSUER") : "https://accounts.google.com",
          clientId: googleId,
          clientSecretEnv: "AUTH_GOOGLE_SECRET",
          requireVerifiedEmail: true,
        },
      ],
      admins,
      authjs: { secretEnv: "AUTH_SECRET", ...(proxy ? { redirectProxyUrl: proxy.href.replace(/\/$/, "") } : {}), returnOrigins, selfOrigins },
    },
    background: {
      mode: "external",
      cronSecretEnv: "CRON_SECRET",
      // The kit gives CRON_SECRET to production only, where Vercel Cron calls: elsewhere no job runs.
      cronSecretRequired: appEnv === "production",
      reapSeconds: minute,
      recoverSeconds: minute,
      forgeRefreshSeconds: minute,
      webhookSeconds: minute,
      agentCallsSeconds: minute,
      retentionSeconds: 10 * 60 - 10,
    },
    cost: { budgetSeconds: 5 * 60 - 10, repriceSeconds: 60 * 60 - 10 },
    agents: {
      custody: "agent-only",
      inlineWaitSeconds: seconds(env, "ISLET_INLINE_WAIT_SECONDS", 20, 1, 40),
      // Adaptive polling: an idle agent polls every 30 s and is answered from S3, which records its last poll
      // every fourth poll (presence.ts): offline after ten intervals, 5 minutes.
      ...(adaptive ? { pollIdleSeconds: AGENT_IDLE_POLL_SECONDS, offlineAfterSeconds: 10 * AGENT_IDLE_POLL_SECONDS } : {}),
    },
    snapshots: {
      store: { kind: "s3", endpoint, region, bucket, prefix: `${prefix}islet/snapshots/`, forcePathStyle: pathStyle },
      hosted: { endpoint, region, bucket, prefix: `${prefix}islet/hosted/`, forcePathStyle: pathStyle },
    },
    audit: { sinks: [{ kind: "postgres" }] },
    // No query at an instance's start or between its requests: the agent-calls tick re-reads the gauges.
    telemetry: { gaugeRefresh: "tick" },
  };
  const idleTicks = env.ISLET_IDLE_TICKS?.trim().toLowerCase() || "on";
  const agentSignals = adaptive ? { endpoint, region, bucket, prefix: `${prefix}islet/agents/`, forcePathStyle: pathStyle } : undefined;
  if (!["on", "off"].includes(idleTicks)) throw new Error("ISLET_IDLE_TICKS must be on or off");
  const idle = idleTicks === "on" && env.CRON_SECRET?.trim() ? { endpoint, region, bucket, key: `${prefix}islet/idle.json`, forcePathStyle: pathStyle } : undefined;
  return { config: parseOrThrow(BrokerConfig, raw, "the hosted profile"), s3, returnOrigins, policy: hostedPolicy(env), ...(idle ? { idle } : {}), ...(agentSignals ? { agentSignals } : {}) };
}
