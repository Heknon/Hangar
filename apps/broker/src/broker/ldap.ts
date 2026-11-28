import { readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import { Client, InvalidCredentialsError, SizeLimitExceededError, type Entry } from "ldapts";
import { HangarError } from "@hangar/protocol";
import type { LdapConfig } from "../config.ts";

export interface PasswordIdentity {
  id: string;
  name?: string | undefined;
  email?: string | undefined;
  /** Whether the directory says this user is an admin (adminGroup). */
  admin: boolean;
}

/** Checks a username and password. Throws `unauthorized` for any wrong credential, `backend_unavailable` when the directory cannot answer. */
export interface PasswordBackend {
  verify(username: string, password: string): Promise<PasswordIdentity>;
}

export const INVALID_LOGIN = "invalid username or password";
const invalid = () => new HangarError("unauthorized", INVALID_LOGIN, { retryable: false });

/** RFC 4515 §3: escape a value for use inside a search filter. */
export function escapeFilterValue(value: string): string {
  return value.replace(/[\\*()\0]/g, (ch) => `\\${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Lower-cased, with insignificant spaces around separators removed, so DNs from different sources compare equal. */
export function normalizeDn(dn: string): string {
  return dn.trim().replace(/\s*([,=+])\s*/g, "$1").toLowerCase();
}

const first = (value: Entry[string] | undefined): string | undefined => {
  const v = Array.isArray(value) ? value[0] : value;
  return v === undefined ? undefined : String(v);
};
const all = (value: Entry[string] | undefined): string[] => (value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(String));

function tlsOptions(config: LdapConfig): ConnectionOptions {
  const ca = config.tls.ca;
  return {
    rejectUnauthorized: config.tls.rejectUnauthorized,
    ...(ca ? { ca: ca.includes("-----BEGIN") ? ca : readFileSync(ca, "utf8") } : {}),
  };
}

/**
 * Service bind → find exactly one user → bind as that DN → group checks. Every way the credentials
 * can be wrong (no such user, several, bad password, missing group) fails the same way.
 */
export function ldapBackend(config: LdapConfig, env: NodeJS.ProcessEnv = process.env): PasswordBackend {
  const servicePassword = () => {
    const value = config.bindPassword ?? (config.bindPasswordEnv ? env[config.bindPasswordEnv] : undefined);
    if (!value) throw new HangarError("backend_unavailable", `the LDAP service password is not set${config.bindPasswordEnv ? ` (${config.bindPasswordEnv})` : ""}`);
    return value;
  };
  const unavailable = (step: string, error: unknown) =>
    new HangarError("backend_unavailable", `the directory is unavailable (${step}: ${error instanceof Error ? error.message : String(error)})`);
  const { attributes } = config;

  return {
    async verify(username, password) {
      if (!username || !password) throw invalid();
      const tls = tlsOptions(config);
      const timeout = config.timeoutSeconds * 1000;
      // ldapts speaks TLS from the start whenever tlsOptions is set, so only ldaps:// gets them here.
      const client = new Client({ url: config.url, timeout, connectTimeout: timeout, ...(config.url.startsWith("ldaps:") ? { tlsOptions: tls } : {}) });
      try {
        try {
          if (config.startTLS) await client.startTLS(tls);
          await client.bind(config.bindDN, servicePassword());
        } catch (error) {
          throw error instanceof HangarError ? error : unavailable("service bind", error);
        }

        let entries: Entry[];
        try {
          const filter = config.userFilter.replaceAll("{username}", escapeFilterValue(username));
          ({ searchEntries: entries } = await client.search(config.userSearchBase, {
            scope: "sub",
            filter,
            sizeLimit: 2,
            attributes: [attributes.username, attributes.name, attributes.email, attributes.memberOf],
          }));
        } catch (error) {
          if (error instanceof SizeLimitExceededError) throw invalid();
          throw unavailable("user search", error);
        }
        if (entries.length !== 1) throw invalid();
        const entry = entries[0]!;

        let groups = all(entry[attributes.memberOf]);
        if (config.groupSearchBase && (config.requiredGroup || config.adminGroup)) {
          try {
            const filter = config.groupFilter.replaceAll("{dn}", escapeFilterValue(entry.dn));
            const { searchEntries } = await client.search(config.groupSearchBase, { scope: "sub", filter, attributes: ["dn"] });
            groups = searchEntries.map((g) => g.dn);
          } catch (error) {
            throw unavailable("group search", error);
          }
        }

        try {
          await client.bind(entry.dn, password);
        } catch (error) {
          if (error instanceof InvalidCredentialsError) throw invalid();
          throw unavailable("user bind", error);
        }

        const member = new Set(groups.map(normalizeDn));
        if (config.requiredGroup && !member.has(normalizeDn(config.requiredGroup))) throw invalid();
        return {
          id: first(entry[attributes.username]) ?? username,
          name: first(entry[attributes.name]),
          email: first(entry[attributes.email]),
          admin: config.adminGroup !== undefined && member.has(normalizeDn(config.adminGroup)),
        };
      } finally {
        await client.unbind().catch(() => undefined);
      }
    },
  };
}
