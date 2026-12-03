import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK } from "jose";
import type { Store } from "./store.ts";

export interface ConnectClaims {
  envId: string;
  user: string;
  upstream: string;
  runtime: string;
  /**
   * For the control runtime: what the token may open (`run` only, `context` for the broker's rename push, `snapshot`
   * for a named snapshot taken now, or `port` for a preview's, whose runtime is `p<port>`: a tcp channel to that
   * port), or `peer` for another environment of one of its networks (sub `env:<envId>`): a peer channel only;
   * absent, run, shell and tcp.
   */
  control?: "run" | "context" | "snapshot" | "port" | "peer";
  /** A registered gateway (POST /v1/gateways): only that gateway accepts the token, and the broker's refuses it. */
  gw?: string;
  /** For a gateway check: what the gateway answers with, keyed by its own token. */
  nonce?: string;
}

export interface Signer {
  readonly jwks: { keys: JWK[] };
  sign(claims: ConnectClaims, expiresAt: Date): Promise<string>;
}

/** The broker's ES256 key, generated on first start and stored encrypted in the database so replicas share it. */
export async function loadSigner(store: Store, issuer: string): Promise<Signer> {
  const text = await store.signingKey(async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const jwk = await exportJWK(privateKey);
    jwk.kid = await calculateJwkThumbprint(jwk);
    return JSON.stringify(jwk);
  });
  const jwk = JSON.parse(text) as JWK;
  const kid = jwk.kid!;
  const key = (await importJWK(jwk, "ES256")) as CryptoKey;
  const { d: _d, ...publicJwk } = jwk;
  return {
    jwks: { keys: [{ ...publicJwk, alg: "ES256", use: "sig", kid }] },
    sign: ({ envId, user, upstream, runtime, control, gw, nonce }, expiresAt) =>
      new SignJWT({ upstream, runtime, ...(control ? { control } : {}), ...(gw ? { gw } : {}), ...(nonce ? { nonce } : {}) })
        .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" })
        .setIssuer(issuer)
        .setAudience(envId)
        .setSubject(user)
        .setIssuedAt()
        .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
        .sign(key),
  };
}
