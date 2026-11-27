import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK } from "jose";

export interface ConnectClaims {
  envId: string;
  user: string;
  upstream: string;
  runtime: string;
}

export interface Signer {
  readonly jwks: { keys: JWK[] };
  sign(claims: ConnectClaims, expiresAt: Date): Promise<string>;
}

/** The broker's ES256 key, generated on first start and kept in `dataDir/signing-key.json`. */
export async function loadSigner(dataDir: string, issuer: string): Promise<Signer> {
  const path = join(dataDir, "signing-key.json");
  if (!existsSync(path)) {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const jwk = await exportJWK(privateKey);
    jwk.kid = await calculateJwkThumbprint(jwk);
    writeFileSync(path, JSON.stringify(jwk), { mode: 0o600, flag: "wx" });
  }
  const jwk = JSON.parse(readFileSync(path, "utf8")) as JWK;
  const kid = jwk.kid!;
  const key = (await importJWK(jwk, "ES256")) as CryptoKey;
  const { d: _d, ...publicJwk } = jwk;
  return {
    jwks: { keys: [{ ...publicJwk, alg: "ES256", use: "sig", kid }] },
    sign: ({ envId, user, upstream, runtime }, expiresAt) =>
      new SignJWT({ upstream, runtime })
        .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" })
        .setIssuer(issuer)
        .setAudience(envId)
        .setSubject(user)
        .setIssuedAt()
        .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
        .sign(key),
  };
}
