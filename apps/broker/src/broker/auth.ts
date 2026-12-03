import { createHash, timingSafeEqual } from "node:crypto";
import { HangarError, type TokenLimits, type TokenScope } from "@hangar/protocol";
import type { AuthConfig } from "../config.ts";

export type AuthVia = "session" | "api-token" | "static-token" | "oidc";

export interface Principal {
  id: string;
  name?: string | undefined;
  email?: string | undefined;
  admin: boolean;
  via: AuthVia;
  /** A session's expiry (the console shows it). */
  sessionExpiresAt?: string | undefined;
  /** An API token's id, what it may do and touch; unset for sessions and static tokens, which may do everything their user can. */
  tokenId?: string | undefined;
  scopes?: TokenScope[] | undefined;
  limits?: TokenLimits | undefined;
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
