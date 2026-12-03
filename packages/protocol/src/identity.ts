import { z } from "zod";

/**
 * Workload identity (next.md section 19): the broker is an OIDC issuer, and every environment gets short-lived
 * tokens from it that clouds accept directly (AWS AssumeRoleWithWebIdentity, GCP Workload Identity Federation,
 * Azure federated credentials, Vault's JWT auth), so code on any provider calls any cloud without a stored key.
 * The issuer has its own RS256 key (not the gateway's ES256 one): RS256 is the algorithm every one of those
 * clouds accepts. docs/architecture.md, "Workload identity".
 */

/** How long an identity token lasts. */
export const IDENTITY_TOKEN_TTL_SECONDS = 15 * 60;
/** The control runtime asks for a fresh one when this much of it is left. */
export const IDENTITY_REFRESH_SECONDS = 5 * 60;
/** The audience of the token the control runtime keeps fresh in the environment, when none is asked for. */
export const IDENTITY_DEFAULT_AUDIENCE = "hangar";
/** Where the issuer's keys are, under the issuer URL. */
export const IDENTITY_JWKS_PATH = "/.well-known/identity-jwks.json";

/** An audience: what the cloud's trust configuration names (`sts.amazonaws.com`, a GCP provider's URL, `api://AzureADTokenExchange`). */
export const IdentityAudience = z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/, "an audience is printable ASCII without spaces");

/** POST /v1/environment/identity-token, with the environment's own credential. */
export const IdentityTokenRequest = z.object({ audience: IdentityAudience.default(IDENTITY_DEFAULT_AUDIENCE) });
export type IdentityTokenRequest = z.input<typeof IdentityTokenRequest>;

export const IdentityTokenResponse = z.object({ token: z.string(), expiresAt: z.string() });
export type IdentityTokenResponse = z.infer<typeof IdentityTokenResponse>;

/**
 * The claims, besides `iss`, `aud`, `iat`, `nbf`, `exp` and `jti`. There is no provider claim, so a trust policy
 * written for an environment keeps working when it moves to another provider.
 */
export const IdentityClaims = z.object({
  /** `env:<owner>/<envId>`: what trust policies match. */
  sub: z.string(),
  env_id: z.string(),
  /** Its name now, which a rename changes: for reading, not for a trust policy to match. */
  env_name: z.string().optional(),
  owner: z.string(),
  /** The org's slug, when an org owns it. */
  org: z.string().optional(),
  template: z.string().optional(),
  /** The networks it is in, by name. */
  networks: z.array(z.string()),
});
export type IdentityClaims = z.infer<typeof IdentityClaims>;

/**
 * `env:<owner>/<envId>`: the envId survives a move and a rename (so a trust policy keeps working) and is never
 * reused, so a new environment given a deleted one's name is not the same subject. The name is its own claim,
 * `env_name`, since a rename changes it. A trust policy names one environment with the whole subject, or an owner's
 * with `env:<owner>/*` (StringLike); a name is never enough.
 */
export const identitySubject = (owner: string, envId: string) => `env:${owner}/${envId}`;

/** GET /.well-known/openid-configuration */
export const OpenIdConfiguration = z.object({
  issuer: z.string(),
  jwks_uri: z.string(),
  response_types_supported: z.array(z.string()),
  subject_types_supported: z.array(z.string()),
  id_token_signing_alg_values_supported: z.array(z.string()),
  claims_supported: z.array(z.string()),
  scopes_supported: z.array(z.string()),
});
export type OpenIdConfiguration = z.infer<typeof OpenIdConfiguration>;
