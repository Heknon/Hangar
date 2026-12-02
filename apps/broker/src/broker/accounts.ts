import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { CreateApiTokenRequest, HangarError, LoginRequest, type ApiToken, type LoginResponse, type Me } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import { bearer, chainAuthenticator, oidcVerifier, staticTokenVerifier, type Authenticator, type Principal, type Verifier } from "./auth.ts";
import { INVALID_LOGIN, type PasswordBackend } from "./ldap.ts";
import { sha256Hex } from "./secretbox.ts";
import type { ApiTokenRow, Store } from "./store.ts";

export const SESSION_PREFIX = "hgs_";
export const API_TOKEN_PREFIX = "hgr_";
const TOUCH_EVERY_MS = 60_000;

const newSecret = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`;

/**
 * Failed sign-ins, counted in Postgres so every broker replica sees the same counts (next.md sections 8
 * and 11). Two counters: per username and client address (`max` in `windowMs`), and per username alone
 * (`accountMax`, higher), which slows a guess spread over many addresses. The account counter lets anyone
 * slow one account's sign-in down for the window; it never locks the account for longer. Keys are hashed:
 * the table holds no usernames or addresses.
 */
export class LoginLimiter {
  readonly #store: Store;
  readonly #max: number;
  readonly #accountMax: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(store: Store, options: { max?: number; accountMax?: number; windowMs?: number; now?: () => number } = {}) {
    this.#store = store;
    this.#max = options.max ?? 5;
    this.#accountMax = options.accountMax ?? 20;
    this.#windowMs = options.windowMs ?? 15 * 60_000;
    this.#now = options.now ?? Date.now;
  }

  #keys(username: string, address: string): [string, string] {
    const user = username.toLowerCase();
    return [sha256Hex(`login\0${user}\0${address}`), sha256Hex(`login\0${user}`)];
  }

  /** Seconds until this username may try again from this address (0 when it is not blocked). */
  async retryAfter(username: string, address: string): Promise<number> {
    const [pair, account] = this.#keys(username, address);
    const since = new Date(this.#now() - this.#windowMs).toISOString();
    const counts = await this.#store.loginFailures([pair, account], since);
    const blockedUntil = (key: string, max: number) => {
      const entry = counts.get(key);
      return entry && entry.count >= max ? Date.parse(entry.since) + this.#windowMs : 0;
    };
    const until = Math.max(blockedUntil(pair, this.#max), blockedUntil(account, this.#accountMax));
    return until ? Math.max(1, Math.ceil((until - this.#now()) / 1000)) : 0;
  }

  async fail(username: string, address: string): Promise<void> {
    const at = new Date(this.#now()).toISOString();
    const since = new Date(this.#now() - this.#windowMs).toISOString();
    for (const key of this.#keys(username, address)) await this.#store.loginFailed(key, at, since);
  }

  /** A successful sign-in clears both counters. */
  async reset(username: string, address: string): Promise<void> {
    await this.#store.clearLoginFailures(this.#keys(username, address));
  }

  /** Forget windows that have ended (the retention job). */
  async prune(): Promise<void> {
    await this.#store.pruneLoginFailures(new Date(this.#now() - this.#windowMs).toISOString());
  }
}

export interface AccountsOptions {
  store: Store;
  config: BrokerConfig;
  audited: Audited;
  passwordBackend?: PasswordBackend | undefined;
  now: () => number;
  /** Every failed sign-in takes at least this long, so timing does not reveal which check failed. */
  failureFloorMs?: number;
  limiter?: LoginLimiter;
  fetch?: typeof fetch;
}

const tokenView = (row: ApiTokenRow): ApiToken => ({
  scopes: ["admin"],
  id: row.id,
  name: row.name,
  createdAt: row.createdAt,
  ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt } : {}),
  ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
});

/** Sign-in, sessions and personal API tokens. */
export class Accounts {
  readonly authenticate: Authenticator;
  readonly #store: Store;
  readonly #config: BrokerConfig;
  readonly #audited: Audited;
  readonly #password: PasswordBackend | undefined;
  readonly #now: () => number;
  readonly #floorMs: number;
  readonly #limiter: LoginLimiter;
  readonly #touched = new Map<string, number>();

  constructor(options: AccountsOptions) {
    this.#store = options.store;
    this.#config = options.config;
    this.#audited = options.audited;
    this.#password = options.passwordBackend;
    this.#now = options.now;
    this.#floorMs = options.failureFloorMs ?? 500;
    this.#limiter = options.limiter ?? new LoginLimiter(options.store, { now: options.now });
    const { auth } = options.config;
    const verifiers: Verifier[] = [(token) => this.#session(token), (token) => this.#apiToken(token)];
    if (auth.tokens) verifiers.push(staticTokenVerifier(auth.tokens));
    if (auth.oidc) verifiers.push(oidcVerifier(auth.oidc, auth.admins, options.fetch));
    this.authenticate = chainAuthenticator(verifiers);
  }

  get passwordLogin(): boolean {
    return this.#password !== undefined;
  }

  #iso(offsetMs = 0): string {
    return new Date(this.#now() + offsetMs).toISOString();
  }

  async #session(token: string): Promise<Principal | undefined> {
    if (!token.startsWith(SESSION_PREFIX)) return undefined;
    const user = await this.#store.sessionUser(sha256Hex(token), this.#iso());
    if (!user) throw new HangarError("unauthorized", "the session has expired or was signed out; sign in again");
    return { id: user.id, name: user.name, email: user.email, admin: user.admin, via: "session" };
  }

  async #apiToken(token: string): Promise<Principal | undefined> {
    if (!token.startsWith(API_TOKEN_PREFIX)) return undefined;
    const found = await this.#store.apiTokenUser(sha256Hex(token), this.#iso());
    if (!found) throw new HangarError("unauthorized", "invalid or expired API token");
    const now = this.#now();
    if (now - (this.#touched.get(found.token.id) ?? 0) > TOUCH_EVERY_MS) {
      this.#touched.set(found.token.id, now);
      await this.#store.touchApiToken(found.token.id, this.#iso());
    }
    const { user } = found;
    return { id: user.id, name: user.name, email: user.email, admin: user.admin, via: "api-token" };
  }

  async login(body: unknown, clientAddress: string): Promise<LoginResponse> {
    const raw = (body ?? {}) as { username?: unknown };
    const attempted = typeof raw.username === "string" ? raw.username.slice(0, 200) : "";
    return this.#audited(attempted || "(none)", "auth.login", async () => {
      const backend = this.#password;
      if (!backend) throw new HangarError("not_found", "password sign-in is not enabled on this broker");
      const { username, password } = parseOrThrow(LoginRequest, body, "login");
      const retryAfterSeconds = await this.#limiter.retryAfter(username, clientAddress);
      if (retryAfterSeconds > 0) {
        // The HTTP layer turns retryAfterSeconds into a Retry-After header.
        throw Object.assign(new HangarError("quota_exceeded", `too many failed sign-ins; try again in ${retryAfterSeconds}s`, { retryable: true }), { retryAfterSeconds });
      }

      const started = this.#now();
      let identity;
      try {
        identity = await backend.verify(username, password);
      } catch (error) {
        const wrong = error instanceof HangarError && error.code === "unauthorized";
        if (wrong) await this.#limiter.fail(username, clientAddress);
        const wait = this.#floorMs - (this.#now() - started);
        if (wait > 0) await sleep(wait);
        throw wrong ? new HangarError("unauthorized", INVALID_LOGIN, { retryable: false }) : error;
      }
      await this.#limiter.reset(username, clientAddress);

      const admin = identity.admin || this.#config.auth.admins.includes(identity.id);
      await this.#store.upsertUser({ id: identity.id, name: identity.name, email: identity.email, admin, source: "ldap" }, true);
      const token = newSecret(SESSION_PREFIX);
      const expiresAt = this.#iso(this.#config.auth.sessionTtlHours * 3_600_000);
      await this.#store.createSession(sha256Hex(token), identity.id, expiresAt);
      const user: Me = { id: identity.id, ...(identity.name ? { name: identity.name } : {}), ...(identity.email ? { email: identity.email } : {}), admin, via: "session" };
      return { token, expiresAt, user };
    });
  }

  /** Ends the presented session; other credentials have nothing to end. */
  async logout(user: Principal, authorization: string | undefined): Promise<void> {
    await this.#audited(user.id, "auth.logout", async () => {
      const token = bearer(authorization);
      if (token.startsWith(SESSION_PREFIX)) await this.#store.deleteSession(sha256Hex(token));
    });
  }

  me(user: Principal): Me {
    return { id: user.id, ...(user.name ? { name: user.name } : {}), ...(user.email ? { email: user.email } : {}), admin: user.admin, via: user.via };
  }

  async listTokens(user: Principal): Promise<ApiToken[]> {
    return (await this.#store.listApiTokens(user.id)).map(tokenView);
  }

  async createToken(user: Principal, body: unknown): Promise<ApiToken & { token: string }> {
    const request = parseOrThrow(CreateApiTokenRequest, body, "token");
    const id = `tok_${randomBytes(8).toString("hex")}`;
    return this.#audited(user.id, `tokens.create:${id}`, async () => {
      // Session and API-token users already have a row; static-token and OIDC users get one now.
      if (user.via === "static-token" || user.via === "oidc") {
        await this.#store.upsertUser({ id: user.id, name: user.name, email: user.email, admin: user.admin, source: user.via === "oidc" ? "oidc" : "static" }, false);
      }
      const token = newSecret(API_TOKEN_PREFIX);
      const expiresAt = request.expiresInDays === undefined ? undefined : this.#iso(request.expiresInDays * 86_400_000);
      const row = await this.#store.insertApiToken({ id, userId: user.id, name: request.name, expiresAt }, sha256Hex(token));
      return { ...tokenView(row), token };
    });
  }

  async deleteToken(user: Principal, id: string): Promise<void> {
    await this.#audited(user.id, `tokens.delete:${id}`, async () => {
      if (!(await this.#store.deleteApiToken(user.id, id))) throw new HangarError("not_found", `token ${id} not found`);
    });
  }

  async cleanup(): Promise<void> {
    await this.#store.deleteExpiredSessions(this.#iso());
    await this.#limiter.prune();
  }
}
