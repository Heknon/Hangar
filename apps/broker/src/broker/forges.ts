import { createHash, randomBytes } from "node:crypto";
import { ForgeTokenRequest, HangarError, type EnvironmentForgeToken, type ForgeKind, type ForgeView, type Policy } from "@hangar/protocol";
import { globAny, parseOrThrow } from "@hangar/core";
import type { BrokerConfig, ForgeConfig } from "../config.ts";
import type { Audited, AuditLog } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { Logger } from "@hangar/telemetry";
import { sha256Hex } from "./secretbox.ts";
import type { EnvRow, ForgeAccountRow, Store } from "./store.ts";

const STATE_TTL_MS = 10 * 60_000;
/** Refresh OAuth tokens this long before they expire. */
export const REFRESH_AHEAD_MS = 10 * 60_000;
const LEASE_MS = 60_000;
const FORGE_TIMEOUT_MS = 15_000;
/**
 * The forge connection's flow cookie: `__Host-` on https (Path=/, Secure, no Domain), so no sibling host (a preview's
 * page, through document.cookie) can set one this browser sends here; on plain http, by path only.
 */
export const OAUTH_COOKIES = ["__Host-hangar_oauth", "hangar_oauth"] as const;
export const oauthCookieName = (publicUrl: string) => (publicUrl.startsWith("https:") ? OAUTH_COOKIES[0] : OAUTH_COOKIES[1]);
/** Where a forge sends the browser back to. */
export const OAUTH_CALLBACK_PATH = "/v1/oauth/callback";

export interface Forge {
  host: string;
  kind: ForgeKind;
  label: string;
  apiUrl: string;
  oauth?: { clientId: string; clientSecret: string; scopes: string[]; authorizeUrl: string; tokenUrl: string };
}

const DEFAULT_SCOPES: Record<ForgeKind, string[]> = { gitlab: ["api", "write_repository"], github: ["repo", "read:org", "workflow"] };
/** What git sends as the username with each forge's tokens. */
export const GIT_USERNAME: Record<ForgeKind, string> = { gitlab: "oauth2", github: "x-access-token" };

export function resolveForge(forge: ForgeConfig, env: NodeJS.ProcessEnv): Forge {
  const { host, kind } = forge;
  const dotCom = kind === "github" && host === "github.com";
  const web = dotCom ? "https://github.com" : `https://${host}`;
  const apiUrl = (forge.apiUrl ?? (kind === "gitlab" ? `${web}/api/v4` : dotCom ? "https://api.github.com" : `${web}/api/v3`)).replace(/\/$/, "");
  const label = forge.label ?? (kind === "gitlab" ? (host === "gitlab.com" ? "GitLab" : `GitLab (${host})`) : dotCom ? "GitHub" : `GitHub Enterprise (${host})`);
  const out: Forge = { host, kind, label, apiUrl };
  const oauth = forge.oauth;
  if (oauth) {
    const clientSecret = oauth.clientSecret ?? (oauth.clientSecretEnv ? env[oauth.clientSecretEnv] : undefined);
    if (clientSecret) {
      const [authorize, token] = kind === "gitlab" ? ["oauth/authorize", "oauth/token"] : ["login/oauth/authorize", "login/oauth/access_token"];
      out.oauth = {
        clientId: oauth.clientId,
        clientSecret,
        scopes: oauth.scopes ?? DEFAULT_SCOPES[kind],
        authorizeUrl: oauth.authorizeUrl ?? `${web}/${authorize}`,
        tokenUrl: oauth.tokenUrl ?? `${web}/${token}`,
      };
    }
  }
  return out;
}

interface TokenSet {
  accessToken: string;
  refreshToken: string | undefined;
  expiresAt: string | undefined;
  scopes: string[];
}

export interface ForgesOptions {
  store: Store;
  config: BrokerConfig;
  policy: Policy;
  audited: Audited;
  audit: AuditLog;
  now: () => number;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  logger: Logger;
}

const b64url = (bytes: number) => randomBytes(bytes).toString("base64url");
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** Forge accounts users connect (OAuth or a personal token), their refresh, and handing tokens to environments. */
export class Forges {
  readonly #forges: Map<string, Forge>;
  readonly #store: Store;
  readonly #config: BrokerConfig;
  readonly #policy: Policy;
  readonly #audited: Audited;
  readonly #audit: AuditLog;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  readonly #refreshing = new Map<string, Promise<void>>();

  constructor(options: ForgesOptions) {
    this.#forges = new Map(options.config.forges.map((forge) => [forge.host, resolveForge(forge, options.env)]));
    this.#store = options.store;
    this.#config = options.config;
    this.#policy = options.policy;
    this.#audited = options.audited;
    this.#audit = options.audit;
    this.#now = options.now;
    this.#fetch = options.fetch ?? fetch;
    this.#logger = options.logger;
  }

  get callbackUrl(): string {
    return `${this.#config.publicUrl.replace(/\/$/, "")}${OAUTH_CALLBACK_PATH}`;
  }

  #iso(offsetMs = 0): string {
    return new Date(this.#now() + offsetMs).toISOString();
  }

  #forge(host: string): Forge {
    const forge = this.#forges.get(host);
    if (!forge) throw new HangarError("not_found", `forge ${host} is not configured on this broker`);
    return forge;
  }

  forge(host: string): Forge | undefined {
    return this.#forges.get(host);
  }

  #connected(row: ForgeAccountRow): boolean {
    return row.expiresAt === undefined || Date.parse(row.expiresAt) > this.#now();
  }

  async list(user: Principal): Promise<ForgeView[]> {
    const accounts = new Map((await this.#store.listForgeAccounts(user.id)).map((row) => [row.host, row]));
    return [...this.#forges.values()].map((forge) => {
      const row = accounts.get(forge.host);
      const base: ForgeView = { host: forge.host, kind: forge.kind, label: forge.label, oauth: !!forge.oauth, connected: false };
      if (!row) return base;
      return {
        ...base,
        connected: this.#connected(row),
        via: row.via,
        ...(row.account ? { account: row.account } : {}),
        ...(row.scopes.length ? { scopes: row.scopes } : {}),
        ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
        ...(row.lastRefreshedAt ? { lastRefreshedAt: row.lastRefreshedAt } : {}),
        ...(row.lastError ? { error: row.lastError } : {}),
      };
    });
  }

  /** The authorize URL, and the browser nonce the caller sets as a cookie so only this browser can finish the flow. */
  async startOAuth(user: Principal, host: string): Promise<{ authorizeUrl: string; browserNonce: string }> {
    return this.#audited(user.id, `forges.oauth-start:${host}`, async () => {
      const forge = this.#forge(host);
      if (!forge.oauth) throw new HangarError("invalid_spec", `forge ${host} has no OAuth app configured; use a personal access token`);
      const state = b64url(32);
      const verifier = b64url(48);
      const browserNonce = b64url(32);
      await this.#store.deleteExpiredOAuthStates(this.#iso());
      await this.#store.insertOAuthState(sha256Hex(state), { owner: user.id, host, verifier, browserHash: sha256Hex(browserNonce), expiresAt: this.#iso(STATE_TTL_MS) });
      const url = new URL(forge.oauth.authorizeUrl);
      for (const [key, value] of Object.entries({
        client_id: forge.oauth.clientId,
        redirect_uri: this.callbackUrl,
        response_type: "code",
        scope: forge.oauth.scopes.join(" "),
        state,
        code_challenge: challengeOf(verifier),
        code_challenge_method: "S256",
      })) {
        url.searchParams.set(key, value);
      }
      return { authorizeUrl: url.toString(), browserNonce };
    });
  }

  /** Finishes an OAuth flow and returns where to send the browser: the console's account page with the outcome. */
  async callback(query: URLSearchParams, browserNonces: readonly string[]): Promise<string> {
    const back = (params: Record<string, string>) => `${this.#config.publicUrl.replace(/\/$/, "")}/account?${new URLSearchParams(params)}`;
    // Two flow cookies: one was set by someone else, and which is this browser's own cannot be told. Refused before
    // the state is looked at, so the flow it names stays for the browser that holds it.
    if (browserNonces.length > 1) return back({ error: "This browser sent more than one connection cookie, so which is its own cannot be told. Connect again from your account page." });
    const state = query.get("state") ?? "";
    const pending = state ? await this.#store.takeOAuthState(sha256Hex(state)) : undefined;
    if (!pending || Date.parse(pending.expiresAt) <= this.#now()) {
      return back({ error: "This sign-in link expired or was already used. Connect again from your account page." });
    }
    const { owner, host } = pending;
    try {
      return await this.#audited(owner, `forges.connect:${host}`, async () => {
        const browserNonce = browserNonces[0];
        if (!browserNonce || sha256Hex(browserNonce) !== pending.browserHash) {
          throw new HangarError("forbidden", "Finish connecting in the same browser you started from.");
        }
        const denied = query.get("error");
        if (denied) throw new HangarError("forbidden", query.get("error_description") ?? denied);
        const code = query.get("code");
        if (!code) throw new HangarError("invalid_spec", "the forge sent no authorization code");
        const forge = this.#forge(host);
        const tokens = await this.#token(forge, { grant_type: "authorization_code", code, redirect_uri: this.callbackUrl, code_verifier: pending.verifier });
        const { account } = await this.#user(forge, tokens.accessToken);
        await this.#store.putForgeAccount({ owner, host, kind: forge.kind, via: "oauth", ...tokens, account }, this.#iso());
        return back({ forge: host, connected: "1" });
      });
    } catch (error) {
      return back({ forge: host, error: HangarError.wrap(error).message });
    }
  }

  async putToken(user: Principal, host: string, body: unknown): Promise<ForgeView> {
    await this.#audited(user.id, `forges.token:${host}`, async () => {
      const forge = this.#forge(host);
      const { token } = parseOrThrow(ForgeTokenRequest, body, "token");
      const { account, scopes, expiresAt } = await this.#user(forge, token.trim(), "token");
      await this.#store.putForgeAccount({ owner: user.id, host, kind: forge.kind, via: "token", accessToken: token.trim(), refreshToken: undefined, expiresAt, scopes, account }, this.#iso());
    });
    return (await this.list(user)).find((view) => view.host === host)!;
  }

  async disconnect(user: Principal, host: string): Promise<void> {
    await this.#audited(user.id, `forges.disconnect:${host}`, async () => {
      const row = await this.#store.getForgeAccount(user.id, host);
      if (!row) throw new HangarError("not_found", `no ${host} account is connected`);
      const forge = this.#forges.get(host);
      if (forge?.oauth && row.via === "oauth") await this.#revoke(forge, row).catch((error: unknown) => this.#logger.warn("Revoking a forge grant failed; the user can revoke it at the forge", { forge: host, user_id: user.id, error }));
      await this.#store.deleteForgeAccount(user.id, host);
    });
  }

  /** The refresh loop: every OAuth token expiring within REFRESH_AHEAD_MS. */
  async refreshDue(): Promise<void> {
    await this.#store.deleteExpiredOAuthStates(this.#iso());
    for (const { owner, host } of await this.#store.forgeAccountsExpiringBefore(this.#iso(REFRESH_AHEAD_MS))) {
      await this.refresh(owner, host);
    }
  }

  /** Single-flight per account here, and a short lease in the database across replicas. Failures are recorded, never thrown. */
  refresh(owner: string, host: string): Promise<void> {
    const key = `${owner}\0${host}`;
    const inFlight = this.#refreshing.get(key);
    if (inFlight) return inFlight;
    const run = this.#refresh(owner, host).finally(() => this.#refreshing.delete(key));
    this.#refreshing.set(key, run);
    return run;
  }

  async #refresh(owner: string, host: string): Promise<void> {
    const forge = this.#forges.get(host);
    const row = await this.#store.getForgeAccount(owner, host);
    if (!forge?.oauth || !row?.refreshToken) return;
    if (!(await this.#store.claimForgeRefresh(owner, host, this.#iso(), this.#iso(LEASE_MS)))) return;
    try {
      const tokens = await this.#token(forge, { grant_type: "refresh_token", refresh_token: row.refreshToken, redirect_uri: this.callbackUrl });
      await this.#store.setForgeTokens(owner, host, { ...tokens, refreshToken: tokens.refreshToken ?? row.refreshToken, scopes: tokens.scopes.length ? tokens.scopes : row.scopes }, this.#iso());
    } catch (error) {
      const message = HangarError.wrap(error).message;
      await this.#store.setForgeError(owner, host, message);
      this.#logger.warn("Refreshing a forge token failed; the account shows the error until it reconnects or a refresh works", { forge: host, user_id: owner, error: message });
      if (row.lastError !== message) {
        this.#audit({ ts: this.#iso(), user: owner, action: `forges.refresh:${host}`, envId: null, specHash: null, result: HangarError.wrap(error).code });
      }
    }
  }

  /** Hosts this environment may receive tokens for: configured, allowed by policy, and named by the spec when it names any. */
  allowedHosts(row: Pick<EnvRow, "spec">): string[] {
    const named = row.spec.customizations.hangar.forges;
    return [...this.#forges.keys()].filter((host) => globAny(this.#policy.forges.allow, host) && (!named || named.includes(host)));
  }

  /** The owner's connected, unexpired tokens for an environment; one about to expire is refreshed first. */
  async tokensFor(row: EnvRow): Promise<EnvironmentForgeToken[]> {
    const allowed = new Set(this.allowedHosts(row));
    let accounts = (await this.#store.listForgeAccounts(row.owner)).filter((account) => allowed.has(account.host));
    const stale = accounts.filter((account) => account.refreshToken && account.expiresAt && Date.parse(account.expiresAt) - this.#now() < REFRESH_AHEAD_MS);
    if (stale.length) {
      await Promise.all(stale.map((account) => this.refresh(account.owner, account.host)));
      accounts = (await this.#store.listForgeAccounts(row.owner)).filter((account) => allowed.has(account.host));
    }
    return accounts.filter((account) => this.#connected(account)).map((account) => this.#envToken(account));
  }

  #envToken(account: ForgeAccountRow): EnvironmentForgeToken {
    const forge = this.#forge(account.host);
    return {
      host: account.host,
      kind: forge.kind,
      token: account.accessToken,
      username: GIT_USERNAME[forge.kind],
      ...(account.account ? { account: account.account } : {}),
      apiHost: new URL(forge.apiUrl).host,
      ...(account.expiresAt ? { expiresAt: account.expiresAt } : {}),
    };
  }

  /** The owner's token for cloning from `host`, when an account there is connected and unexpired. */
  async cloneToken(owner: string, host: string): Promise<{ token: string; username: string } | undefined> {
    const forge = this.#forges.get(host);
    const account = forge ? await this.#store.getForgeAccount(owner, host) : undefined;
    if (!forge || !account || !this.#connected(account)) return undefined;
    return { token: account.accessToken, username: GIT_USERNAME[forge.kind] };
  }

  async #call(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await this.#fetch(url, { ...init, signal: AbortSignal.timeout(FORGE_TIMEOUT_MS) });
    } catch (error) {
      throw new HangarError("backend_unavailable", `${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #token(forge: Forge, params: Record<string, string>): Promise<TokenSet> {
    const oauth = forge.oauth!;
    const response = await this.#call(
      oauth.tokenUrl,
      {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...params, client_id: oauth.clientId, client_secret: oauth.clientSecret }).toString(),
      },
      `cannot reach ${forge.host} to exchange the token`,
    );
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };
    if (!response.ok || !body.access_token) {
      const detail = body.error_description ?? body.error ?? `HTTP ${response.status}`;
      throw new HangarError(response.status >= 500 ? "backend_unavailable" : "forbidden", `${forge.host} refused the token request: ${detail}`);
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token || undefined,
      expiresAt: typeof body.expires_in === "number" && body.expires_in > 0 ? this.#iso(body.expires_in * 1000) : undefined,
      scopes: (body.scope ?? "").split(/[\s,]+/).filter(Boolean),
    };
  }

  /** The forge's own name for the token's user; for personal tokens also their scopes and expiry when the forge says. */
  async #user(forge: Forge, token: string, via: "oauth" | "token" = "oauth"): Promise<{ account: string; scopes: string[]; expiresAt: string | undefined }> {
    const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
    const response = await this.#call(`${forge.apiUrl}/user`, { headers }, `cannot reach ${forge.host}`);
    if (response.status === 401 || response.status === 403) throw new HangarError("invalid_spec", `${forge.host} rejected the token (HTTP ${response.status})`, { path: "token" });
    if (!response.ok) throw new HangarError("backend_unavailable", `${forge.host} answered HTTP ${response.status} for the current user`);
    const user = (await response.json().catch(() => ({}))) as { username?: string; login?: string };
    const account = forge.kind === "gitlab" ? user.username : user.login;
    if (!account) throw new HangarError("backend_unavailable", `${forge.host} did not say who the token belongs to`);
    if (via === "oauth") return { account, scopes: [], expiresAt: undefined };
    if (forge.kind === "github") {
      const scopes = (response.headers.get("x-oauth-scopes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const expiry = Date.parse(response.headers.get("github-authentication-token-expiration") ?? "");
      return { account, scopes, expiresAt: Number.isNaN(expiry) ? undefined : new Date(expiry).toISOString() };
    }
    const self = await this.#call(`${forge.apiUrl}/personal_access_tokens/self`, { headers }, `cannot reach ${forge.host}`).catch(() => undefined);
    const info = self?.ok ? ((await self.json().catch(() => ({}))) as { scopes?: string[]; expires_at?: string | null }) : {};
    // GitLab's expires_at is a date; the token works through that day (UTC).
    const expiresAt = info.expires_at ? new Date(`${info.expires_at.slice(0, 10)}T23:59:59Z`).toISOString() : undefined;
    return { account, scopes: info.scopes ?? [], expiresAt };
  }

  async #revoke(forge: Forge, row: ForgeAccountRow): Promise<void> {
    const oauth = forge.oauth!;
    if (forge.kind === "gitlab") {
      const response = await this.#call(
        oauth.tokenUrl.replace(/\/token$/, "/revoke"),
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: row.accessToken, client_id: oauth.clientId, client_secret: oauth.clientSecret }).toString(),
        },
        `cannot reach ${forge.host} to revoke`,
      );
      if (!response.ok) throw new HangarError("backend_unavailable", `${forge.host} answered HTTP ${response.status} to the revoke`);
      return;
    }
    const basic = Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`).toString("base64");
    const response = await this.#call(
      `${forge.apiUrl}/applications/${encodeURIComponent(oauth.clientId)}/grant`,
      { method: "DELETE", headers: { authorization: `Basic ${basic}`, accept: "application/vnd.github+json", "content-type": "application/json" }, body: JSON.stringify({ access_token: row.accessToken }) },
      `cannot reach ${forge.host} to revoke`,
    );
    if (!response.ok && response.status !== 404) throw new HangarError("backend_unavailable", `${forge.host} answered HTTP ${response.status} to the revoke`);
  }
}

/** Per-environment rate limit on token fetches; per broker replica. */
export class EnvRateLimiter {
  readonly #windows = new Map<string, { start: number; count: number }>();
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(max: number, windowMs: number, now: () => number) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Seconds to wait, or 0 when the call may go ahead. */
  take(key: string): number {
    const now = this.#now();
    const window = this.#windows.get(key);
    if (!window || now - window.start >= this.#windowMs) {
      if (this.#windows.size > 10_000) this.#windows.clear();
      this.#windows.set(key, { start: now, count: 1 });
      return 0;
    }
    if (window.count >= this.#max) return Math.max(1, Math.ceil((window.start + this.#windowMs - now) / 1000));
    window.count++;
    return 0;
  }
}
