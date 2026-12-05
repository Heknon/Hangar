import { webIdentityCredentials } from "@islet/provider-aws";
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

  /** A request's `x-vercel-oidc-token`, when it carries one. */
  note(token: string | null | undefined): void {
    if (token && token.length > 20) this.#latest = token;
  }

  current(): string {
    const token = this.#latest ?? this.#env.VERCEL_OIDC_TOKEN?.trim();
    if (!token) throw new Error("no Vercel OIDC token: the function gets one per request (x-vercel-oidc-token) once OIDC federation is on for the project");
    return token;
  }
}

export interface HostedCredentialOptions {
  /** STS's URL (a fake's in tests); AWS_ENDPOINT_URL_STS, as AWS's SDKs read it, otherwise AWS's own. */
  stsEndpoint?: string;
  now?: () => number;
}

export function hostedS3Credentials(s3: HostedProfile["s3"], env: Env, tokens: OidcTokenSource, options: HostedCredentialOptions = {}): () => Promise<S3Credentials> {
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
  const source = webIdentityCredentials({
    token: async () => tokens.current(),
    region: s3.region,
    roleArn: s3.roleArn,
    sessionName: "islet-control-plane",
    ...(sts ? { client: { endpoints: { sts } } } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return async () => source();
}
