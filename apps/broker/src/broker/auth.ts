import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { HangarError } from "@hangar/protocol";
import type { AuthConfig } from "../config.ts";

export interface Principal {
  id: string;
  name?: string | undefined;
  admin: boolean;
}

export type Authenticator = (authorization: string | undefined) => Promise<Principal>;

const digest = (value: string) => createHash("sha256").update(value).digest();

function bearer(authorization: string | undefined): string {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!match) throw new HangarError("unauthorized", "missing bearer token");
  return match[1]!;
}

export function createAuthenticator(config: AuthConfig, fetchImpl: typeof fetch = fetch): Authenticator {
  if (config.kind === "token") {
    const entries = Object.entries(config.tokens).map(([token, principal]) => [digest(token), principal] as const);
    return async (authorization) => {
      const presented = digest(bearer(authorization));
      const match = entries.find(([d]) => timingSafeEqual(d, presented));
      if (!match) throw new HangarError("unauthorized", "invalid token");
      return { id: match[1].user, name: match[1].name, admin: match[1].admin };
    };
  }
  const { issuer, clientId, audience, userClaim } = config.oidc;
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
  return async (authorization) => {
    const token = bearer(authorization);
    const keys = await getJwks();
    try {
      const { payload } = await jwtVerify(token, keys, { issuer, audience: audience ?? clientId });
      const id = payload[userClaim] ?? payload.sub;
      if (typeof id !== "string" || !id) throw new Error(`token has no ${userClaim} claim`);
      const name = typeof payload.name === "string" ? payload.name : undefined;
      return { id, name, admin: config.admins.includes(id) };
    } catch (error) {
      throw new HangarError("unauthorized", `invalid token: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}
