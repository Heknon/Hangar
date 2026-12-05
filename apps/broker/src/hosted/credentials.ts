import { webIdentityCredentials } from "@islet/provider-aws";
import { registerSecret } from "@islet/telemetry";
import type { S3Credentials } from "../broker/snapshot-store.ts";
import type { Env, HostedProfile } from "./profile.ts";

/**
 * The hosted control plane's S3 credentials, as the kit's contract gives them: on Vercel, the role in S3_ROLE_ARN
 * assumed with the function's OIDC token (no access key exists anywhere); locally, MinIO's keys
 * (S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY) or the default chain's (AWS_ACCESS_KEY_ID and the rest).
 *
 * Vercel gives the token per request (the `x-vercel-oidc-token` header) and, at build time and in some runtimes, as
 * VERCEL_OIDC_TOKEN: the newest seen is used (oidcToken.note on each request). The role's credentials are kept in
 * memory until five minutes before they expire, which an instance may lose at any time: the next request asks
 * STS again.
 */
export class OidcTokenSource {
  #latest: string | undefined;
  readonly #env: Env;

  constructor(env: Env) {
    this.#env = env;
  }

  /** A request's `x-vercel-oidc-token`, when it carries one: a secret to redact from then on. */
  note(token: string | null | undefined): void {
    if (!token || token.length <= 20 || token === this.#latest) return;
    registerSecret(token);
    this.#latest = token;
  }

  current(): string {
    const token = this.#latest ?? this.#env.VERCEL_OIDC_TOKEN?.trim();
    if (!token) throw new Error("no Vercel OIDC token: the function gets one per request (x-vercel-oidc-token) once OIDC federation is on for the project");
    return token;
  }
}

/** Every variable of the hosted contract whose value is a secret, or holds one (a connection string's password). */
export const HOSTED_SECRET_VARIABLES = [
  "AUTH_SECRET",
  "AUTH_GOOGLE_SECRET",
  "CRON_SECRET",
  "ISLET_ENCRYPTION_SECRET",
  "ISLET_GATEWAY_SECRET",
  "S3_SECRET_ACCESS_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "VERCEL_OIDC_TOKEN",
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
] as const;

/**
 * Registers the hosted contract's secrets for redaction (logs, traces, errors): each value, and a connection
 * string's password on its own too, since a driver's error may quote it without the rest of the URL.
 */
export function registerHostedSecrets(env: Env): void {
  for (const name of HOSTED_SECRET_VARIABLES) {
    const value = env[name]?.trim();
    if (!value) continue;
    registerSecret(value);
    if (name.startsWith("DATABASE_URL")) {
      try {
        const password = decodeURIComponent(new URL(value).password);
        registerSecret(password);
        registerSecret(new URL(value).password);
      } catch {
        // Not a URL: the whole value is registered above.
      }
    }
  }
}

export interface HostedCredentialOptions {
  /** STS's URL (a fake's in tests); AWS_ENDPOINT_URL_STS, as AWS's SDKs read it, otherwise AWS's own. */
  stsEndpoint?: string;
  now?: () => number;
}

export function hostedS3Credentials(s3: HostedProfile["s3"], env: Env, tokens: OidcTokenSource, options: HostedCredentialOptions = {}): () => Promise<S3Credentials> {
  registerHostedSecrets(env);
  if (s3.kind === "keys") {
    const keys = { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey };
    return async () => keys;
  }
  if (s3.kind === "chain") {
    return async () => {
      const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
      const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
      if (!accessKeyId || !secretAccessKey) throw new Error("no S3 credentials: set S3_ROLE_ARN (on Vercel), S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (MinIO), or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
      return { accessKeyId, secretAccessKey, ...(env.AWS_SESSION_TOKEN?.trim() ? { sessionToken: env.AWS_SESSION_TOKEN.trim() } : {}) };
    };
  }
  const sts = options.stsEndpoint ?? env.AWS_ENDPOINT_URL_STS?.trim();
  // The role's credentials as STS gives them: each new secret key and session token is redacted from then on.
  const source = webIdentityCredentials({
    token: async () => tokens.current(),
    region: s3.region,
    roleArn: s3.roleArn,
    sessionName: "islet-control-plane",
    ...(sts ? { client: { endpoints: { sts } } } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return async () => {
    const credentials = await source();
    registerSecret(credentials.secretAccessKey);
    if (credentials.sessionToken) registerSecret(credentials.sessionToken);
    return credentials;
  };
}
