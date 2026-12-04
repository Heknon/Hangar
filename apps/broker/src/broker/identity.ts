import { randomBytes } from "node:crypto";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK } from "jose";
import { IDENTITY_JWKS_PATH, IDENTITY_TOKEN_TTL_SECONDS, type IdentityClaims, type OpenIdConfiguration } from "@hangar/protocol";
import type { KmsSigner } from "./identity-kms.ts";
import type { Store } from "./store.ts";

/**
 * The workload identity issuer (next.md section 19; docs/architecture.md, "Workload identity"): an OIDC issuer
 * whose discovery document and JWKS clouds fetch, and whose short-lived, audience-scoped tokens environments
 * exchange for cloud credentials. Its key is RS256 (what AWS, GCP, Azure and Vault all accept) and its own, apart
 * from the gateway's ES256 key, so rotating one never touches the other.
 *
 * Rotation: a new key is made once the newest is `rotateAfterMs` old. It is published at once and signs only once
 * it has been published for `publishAheadMs`, so a cloud that cached the JWKS before it appeared has had time to
 * fetch it again. Retired keys stay in the JWKS for `keepRetiredMs` (well past the last token they signed), then go.
 *
 * With `kms` (broker.yaml `identitySigning.kms`), the key lives in AWS KMS instead (identity-kms.ts): tokens are
 * ES256 signed by KMS, the JWKS is its one public key, and nothing rotates here.
 *
 * Subjects: an environment's `env:<owner>/<envId>`; a user-defined provider signing in to its cloud keyless,
 * `provider:<binding>` (aws-kind.ts), with only `sub` among Hangar's claims.
 */

/** Rotate every 30 days; publish a key an hour before it signs; keep a retired one a day. */
export const IDENTITY_ROTATE_AFTER_MS = 30 * 86_400_000;
export const IDENTITY_PUBLISH_AHEAD_MS = 3_600_000;
export const IDENTITY_KEEP_RETIRED_MS = 86_400_000;
/** How long replicas trust the keys they read. */
const CACHE_MS = 60_000;

interface Key {
  kid: string;
  publicJwk: JWK;
  privateKey: CryptoKey;
  createdAt: number;
  retiredAt?: number;
}

export interface IdentityIssuerOptions {
  store: Store;
  /** The issuer URL: tokens' `iss`, and where `/.well-known/openid-configuration` is served. */
  issuer: string;
  now: () => number;
  rotateAfterMs?: number;
  publishAheadMs?: number;
  keepRetiredMs?: number;
  /** The signing key in AWS KMS instead of the store's. */
  kms?: KmsSigner;
  /** Keys that signed before it (a rotation): published so their tokens verify until they expire, never signing. */
  kmsPrevious?: KmsSigner[];
}

/** What a token says besides the registered claims: an environment's claims, or a provider's subject alone. */
export type IssuedClaims = Pick<IdentityClaims, "sub"> & Partial<Omit<IdentityClaims, "sub">>;

export class IdentityIssuer {
  readonly issuer: string;
  readonly #store: Store;
  readonly #now: () => number;
  readonly #rotateAfterMs: number;
  readonly #publishAheadMs: number;
  readonly #keepRetiredMs: number;
  readonly #kms: KmsSigner | undefined;
  readonly #kmsPrevious: KmsSigner[];
  #keys: { at: number; keys: Promise<Key[]> } | undefined;

  constructor(options: IdentityIssuerOptions) {
    this.issuer = options.issuer.replace(/\/$/, "");
    this.#store = options.store;
    this.#now = options.now;
    this.#rotateAfterMs = options.rotateAfterMs ?? IDENTITY_ROTATE_AFTER_MS;
    this.#publishAheadMs = options.publishAheadMs ?? IDENTITY_PUBLISH_AHEAD_MS;
    this.#keepRetiredMs = options.keepRetiredMs ?? IDENTITY_KEEP_RETIRED_MS;
    this.#kms = options.kms;
    this.#kmsPrevious = options.kmsPrevious ?? [];
  }

  /** The algorithm tokens are signed with: RS256 with the store's keys, ES256 with KMS's. */
  get algorithm(): "RS256" | "ES256" {
    return this.#kms ? "ES256" : "RS256";
  }

  get jwksUri(): string {
    return `${this.issuer}${IDENTITY_JWKS_PATH}`;
  }

  discovery(): OpenIdConfiguration {
    return {
      issuer: this.issuer,
      jwks_uri: this.jwksUri,
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: [this.algorithm],
      claims_supported: ["iss", "sub", "aud", "exp", "iat", "nbf", "jti", "env_id", "env_name", "owner", "org", "template", "networks"],
      scopes_supported: ["openid"],
    };
  }

  /** Every key that verifies: the one signing, the next one (published ahead), and retired ones still kept. */
  async jwks(): Promise<{ keys: JWK[] }> {
    if (this.#kms) {
      // A previous key KMS no longer answers for (deleted, or its access removed) drops out; the signing key must answer.
      const previous = await Promise.allSettled(this.#kmsPrevious.map((key) => key.publicJwk()));
      return { keys: [await this.#kms.publicJwk(), ...previous.flatMap((p) => (p.status === "fulfilled" ? [p.value] : []))] };
    }
    return { keys: (await this.#current()).map((key) => key.publicJwk) };
  }

  /** A token for `audience`, signed with the key that has been published long enough. */
  async mint(claims: IssuedClaims, audience: string): Promise<{ token: string; expiresAt: string }> {
    const now = this.#now();
    if (this.#kms) {
      const iat = Math.floor(now / 1000);
      const exp = iat + IDENTITY_TOKEN_TTL_SECONDS;
      const { sub, ...rest } = claims;
      const payload = { ...rest, iss: this.issuer, sub, aud: audience, iat, nbf: iat, exp, jti: randomBytes(12).toString("base64url") };
      return { token: await this.#kms.sign({ alg: "ES256", kid: this.#kms.kid, typ: "JWT" }, payload), expiresAt: new Date(exp * 1000).toISOString() };
    }
    const keys = await this.#current();
    const live = keys.filter((key) => key.retiredAt === undefined || key.retiredAt > now);
    // Newest first: the newest published long enough signs; with none (a fresh issuer), the newest.
    const signer = live.find((key) => now - key.createdAt >= this.#publishAheadMs) ?? keys.find((key) => now - key.createdAt >= this.#publishAheadMs) ?? keys[0]!;
    const iat = Math.floor(now / 1000);
    const exp = iat + IDENTITY_TOKEN_TTL_SECONDS;
    const { sub, ...rest } = claims;
    const token = await new SignJWT({ ...rest })
      .setProtectedHeader({ alg: "RS256", kid: signer.kid, typ: "JWT" })
      .setIssuer(this.issuer)
      .setSubject(sub)
      .setAudience(audience)
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(exp)
      .setJti(randomBytes(12).toString("base64url"))
      .sign(signer.privateKey);
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  }

  /** Makes a key now, whatever the newest one's age (an operator's rotation, or a test's). */
  async rotate(unlessNewerThan?: number): Promise<string> {
    const at = this.#now();
    const { privateKey } = await generateKeyPair("RS256", { extractable: true, modulusLength: 2048 });
    const jwk = await exportJWK(privateKey);
    jwk.kid = await calculateJwkThumbprint(jwk);
    await this.#store.rotateIdentityKey(jwk.kid, JSON.stringify(jwk), new Date(at).toISOString(), new Date(at - this.#keepRetiredMs).toISOString(), unlessNewerThan === undefined ? undefined : new Date(unlessNewerThan).toISOString());
    this.#keys = undefined;
    return jwk.kid;
  }

  async #current(): Promise<Key[]> {
    const now = this.#now();
    if (!this.#keys || now - this.#keys.at >= CACHE_MS) {
      const keys = this.#load();
      this.#keys = { at: now, keys };
      keys.catch(() => (this.#keys = undefined));
    }
    let keys = await this.#keys.keys;
    if (!keys.length || now - keys[0]!.createdAt >= this.#rotateAfterMs) {
      await this.rotate(now - this.#rotateAfterMs);
      this.#keys = { at: now, keys: this.#load() };
      keys = await this.#keys.keys;
    }
    return keys.filter((key) => key.retiredAt === undefined || now - key.retiredAt < this.#keepRetiredMs);
  }

  async #load(): Promise<Key[]> {
    return Promise.all(
      (await this.#store.identityKeys()).map(async (row) => {
        const jwk = JSON.parse(row.privateJwk) as JWK;
        const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, ...publicJwk } = jwk;
        return {
          kid: row.kid,
          publicJwk: { ...publicJwk, kid: row.kid, alg: "RS256", use: "sig" },
          privateKey: (await importJWK(jwk, "RS256")) as CryptoKey,
          createdAt: Date.parse(row.createdAt),
          ...(row.retiredAt ? { retiredAt: Date.parse(row.retiredAt) } : {}),
        };
      }),
    );
  }
}
