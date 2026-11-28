import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { HangarError } from "@hangar/protocol";
import type { AuthConfig } from "../config.ts";

export type AuthVia = "session" | "api-token" | "static-token" | "oidc";

export interface Principal {
  id: string;
  name?: string | undefined;
  email?: string | undefined;
  admin: boolean;
  via: AuthVia;
}

export type Authenticator = (authorization: string | undefined) => Promise<Principal>;

/** A verifier recognizes a bearer token it is responsible for (or returns undefined) and throws when that token is invalid. */
export type Verifier = (token: string) => Promise<Principal | undefined>;

const digest = (value: string) => createHash("sha256").update(value).digest();

export function bearer(authorization: string | undefined): string {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!match) throw new HangarError("unauthorized", "missing bearer token");
  return match[1]!;
}

export function staticTokenVerifier(tokens: NonNullable<AuthConfig["tokens"]>): Verifier {
  const entries = Object.entries(tokens).map(([token, principal]) => [digest(token), principal] as const);
  return async (token) => {
    const presented = digest(token);
    const match = entries.find(([d]) => timingSafeEqual(d, presented));
    return match && { id: match[1].user, name: match[1].name, admin: match[1].admin, via: "static-token" };
  };
}

const looksLikeJwt = (token: string) => /^[\w-]+\.[\w-]+\.[\w-]*$/.test(token);

export function oidcVerifier(oidc: NonNullable<AuthConfig["oidc"]>, admins: readonly string[], fetchImpl: typeof fetch = fetch): Verifier {
  const { issuer, clientId, audience, userClaim } = oidc;
  let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
  const getJwks = async () => {
    if (jwks) return jwks;
    const response = await fetchImpl(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`).catch(() => undefined);
    if (!response?.ok) throw new HangarError("backend_unavailable", `cannot read OIDC discovery from ${issuer}`);
    const discovery = (await response.json()) as { jwks_uri?: string };
    if (!discovery.jwks_uri) throw new HangarError("backend_unavailable", `OIDC issuer ${issuer} has no jwks_uri`);
    jwks = createRemoteJWKSet(new URL(discovery.jwks_uri));
    return jwks;
  };
  return async (token) => {
    if (!looksLikeJwt(token)) return undefined;
    const keys = await getJwks();
    try {
      const { payload } = await jwtVerify(token, keys, { issuer, audience: audience ?? clientId });
      const id = payload[userClaim] ?? payload.sub;
      if (typeof id !== "string" || !id) throw new Error(`token has no ${userClaim} claim`);
      const name = typeof payload.name === "string" ? payload.name : undefined;
      const email = typeof payload.email === "string" ? payload.email : undefined;
      return { id, name, email, admin: admins.includes(id), via: "oidc" };
    } catch (error) {
      throw new HangarError("unauthorized", `invalid token: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/** Tries each verifier in order; the first that recognizes the token decides. */
export function chainAuthenticator(verifiers: readonly Verifier[]): Authenticator {
  return async (authorization) => {
    const token = bearer(authorization);
    for (const verify of verifiers) {
      const principal = await verify(token);
      if (principal) return principal;
    }
    throw new HangarError("unauthorized", "invalid token");
  };
}
