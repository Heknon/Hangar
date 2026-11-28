import {
  ArtifactoryTokenRequest,
  Ecosystem,
  HangarError,
  PACKAGE_TYPE,
  type ArtifactoryRepository,
  type ArtifactoryView,
  type EnvironmentArtifactory,
  type Policy,
} from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { EnvRow, Store } from "./store.ts";

const TIMEOUT_MS = 15_000;

export interface ArtifactoryOptions {
  store: Store;
  policy: Policy;
  audited: Audited;
  now: () => number;
  fetch?: typeof fetch;
}

/** `jfrt@01h…/users/alice` → `alice`. */
const userOfSubject = (subject: string | undefined) => subject?.split("/users/")[1]?.split("/")[0] || undefined;

/** An access token is a JWT; identity (reference) tokens are opaque. Only read for display: Artifactory checks it. */
function jwtClaims(token: string): { sub?: string; exp?: number } {
  const payload = token.split(".")[1];
  if (!payload || token.split(".").length !== 3) return {};
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: string; exp?: number };
  } catch {
    return {};
  }
}

/** Each user's Artifactory token: connected in the console, checked against Artifactory, handed to their environments. */
export class Artifactory {
  readonly #store: Store;
  readonly #policy: Policy;
  readonly #audited: Audited;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;

  constructor(options: ArtifactoryOptions) {
    this.#store = options.store;
    this.#policy = options.policy;
    this.#audited = options.audited;
    this.#now = options.now;
    this.#fetch = options.fetch ?? fetch;
  }

  get url(): string | undefined {
    return this.#policy.artifactory?.url.replace(/\/+$/, "");
  }

  #configured(): string {
    const url = this.url;
    if (!url) throw new HangarError("not_found", "this Hangar has no Artifactory configured");
    return url;
  }

  async view(user: Principal): Promise<ArtifactoryView> {
    const url = this.url;
    if (!url) return { configured: false, connected: false };
    const row = await this.#store.getArtifactoryAccount(user.id);
    if (!row) return { configured: true, url, connected: false };
    return {
      configured: true,
      url,
      connected: row.expiresAt === undefined || Date.parse(row.expiresAt) > this.#now(),
      ...(row.username ? { username: row.username } : {}),
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
      connectedAt: row.updatedAt,
    };
  }

  async #get(url: string, token: string | undefined, accept = "application/json"): Promise<Response> {
    try {
      return await this.#fetch(url, { headers: { accept, ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new HangarError("backend_unavailable", `cannot reach Artifactory: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Ping, then who the token belongs to: Access's tokens/me, else the JWT's claims plus a call that needs the token to be valid. */
  async #check(token: string): Promise<{ username: string | undefined; expiresAt: string | undefined }> {
    const url = this.#configured();
    // Real Artifactory answers 406 to a ping that only accepts JSON: it returns text/plain "OK".
    const ping = await this.#get(`${url}/api/system/ping`, token, "text/plain");
    const rejected = (status: number) => new HangarError("invalid_spec", `Artifactory rejected the token (HTTP ${status})`, { path: "token" });
    if (ping.status === 401 || ping.status === 403) throw rejected(ping.status);
    if (!ping.ok) throw new HangarError("backend_unavailable", `Artifactory answered HTTP ${ping.status} to a ping`);
    const access = `${new URL(url).origin}/access/api/v1/tokens/me`;
    const me = await this.#get(access, token);
    if (me.status === 401 || me.status === 403) throw rejected(me.status);
    let subject: string | undefined;
    let expiry: number | undefined;
    if (me.ok) {
      const body = (await me.json().catch(() => ({}))) as { subject?: string; expiry?: number; username?: string };
      subject = body.username ?? body.subject;
      expiry = body.expiry;
    } else {
      const claims = jwtClaims(token);
      subject = claims.sub;
      expiry = claims.exp;
      const probe = await this.#get(`${url}/api/repositories`, token);
      if (probe.status === 401 || probe.status === 403) throw rejected(probe.status);
    }
    const username = subject?.includes("/users/") ? userOfSubject(subject) : subject;
    return { username, expiresAt: expiry && expiry > 0 ? new Date(expiry * 1000).toISOString() : undefined };
  }

  async putToken(user: Principal, body: unknown): Promise<ArtifactoryView> {
    await this.#audited(user.id, "artifactory.token", async () => {
      const request = parseOrThrow(ArtifactoryTokenRequest, body, "token");
      const token = request.token.trim();
      if (/\s/.test(token)) throw new HangarError("invalid_spec", "the token has whitespace in it", { path: "token" });
      const checked = await this.#check(token);
      const username = checked.username ?? request.username?.trim();
      await this.#store.putArtifactoryAccount({ owner: user.id, token, username, expiresAt: checked.expiresAt }, new Date(this.#now()).toISOString());
    });
    return this.view(user);
  }

  async disconnect(user: Principal): Promise<void> {
    await this.#audited(user.id, "artifactory.disconnect", async () => {
      if (!(await this.#store.deleteArtifactoryAccount(user.id))) throw new HangarError("not_found", "no Artifactory account is connected");
    });
  }

  /** GET /v1/artifactory/repositories?type=: Artifactory's list, read as the caller (anonymously when they have no token). */
  async repositories(user: Principal, type: string | undefined): Promise<ArtifactoryRepository[]> {
    const url = this.#configured();
    const ecosystem = type ? parseOrThrow(Ecosystem, type, "type") : undefined;
    const token = (await this.#store.getArtifactoryAccount(user.id))?.token;
    const response = await this.#get(`${url}/api/repositories${ecosystem ? `?packageType=${PACKAGE_TYPE[ecosystem]}` : ""}`, token);
    if (response.status === 401 || response.status === 403) {
      throw new HangarError("forbidden", token ? "Artifactory refused your token; connect it again under Connected accounts" : "Artifactory needs a token to list repositories; connect it under Connected accounts");
    }
    if (!response.ok) throw new HangarError("backend_unavailable", `Artifactory answered HTTP ${response.status}`);
    const items = (await response.json().catch(() => [])) as { key?: string; type?: string; packageType?: string; description?: string }[];
    const seen = new Set<string>();
    return (Array.isArray(items) ? items : [])
      .filter((repo): repo is { key: string } & typeof repo => typeof repo.key === "string" && !seen.has(repo.key) && !!seen.add(repo.key))
      .map((repo) => ({ key: repo.key, type: (repo.type ?? "").toUpperCase(), packageType: (repo.packageType ?? "").toLowerCase(), ...(repo.description ? { description: repo.description } : {}) }));
  }

  /** The owner's token for an environment created with Artifactory, when it is connected and unexpired. */
  async forEnvironment(row: EnvRow): Promise<EnvironmentArtifactory | undefined> {
    const url = this.url;
    if (!url || !row.spec.customizations.hangar.operator?.artifactory) return undefined;
    const account = await this.#store.getArtifactoryAccount(row.owner);
    if (!account || (account.expiresAt && Date.parse(account.expiresAt) <= this.#now())) return undefined;
    return { url, token: account.token, ...(account.username ? { username: account.username } : {}), ...(account.expiresAt ? { expiresAt: account.expiresAt } : {}) };
  }
}
