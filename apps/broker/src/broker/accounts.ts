import { randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AcceptInviteRequest,
  ChangePasswordRequest,
  CreateApiTokenRequest,
  CreateInviteRequest,
  IsletError,
  LoginRequest,
  SessionRequest,
  type ApiToken,
  type AuthProviderInfo,
  type ConsoleSession,
  type Invite,
  type LoginResponse,
  type Me,
  type Policy,
  type TokenScope,
} from "@islet/protocol";
import { parseDuration, parseOrThrow } from "@islet/core";
import { USER_ID, type BrokerConfig } from "../config.ts";
import type { Audited } from "./audit.ts";
import { bearer, chainAuthenticator, staticTokenVerifier, type Authenticator, type Principal, type Verifier } from "./auth.ts";
import { INVALID_LOGIN, ldapBackend, type PasswordBackend } from "./ldap.ts";
import { AUTHJS_CALLBACK_PREFIX, originAllowed, readState, signState, stateKey } from "./authjs.ts";
import { OidcProvider, randomToken } from "./oidc.ts";
import { checkNewPassword, hashPassword, localPasswordBackend } from "./passwords.ts";
import { narrower } from "./scopes.ts";
import { sha256Hex } from "./secretbox.ts";
import type { ApiTokenRow, Store, UserSource } from "./store.ts";

/** A CLI session (`POST /v1/auth/login`): a bearer token. */
export const SESSION_PREFIX = "isls_";
/**
 * A console session: only ever the console's cookie. Presented as a bearer token it is refused, so a copy of the
 * cookie (an app it leaked to, a log) cannot be used from a script to mint tokens.
 */
export const CONSOLE_SESSION_PREFIX = "islc_";
export const API_TOKEN_PREFIX = "islr_";
/** An invite to set a local password (`POST /v1/auth/invites`). */
export const INVITE_PREFIX = "isli_";
const TOUCH_EVERY_MS = 60_000;

const newSecret = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`;

/**
 * Failed sign-ins, counted in Postgres so every broker replica sees the same counts (next.md sections 8
 * and 11). Two counters: per username and client address (`max` in `windowMs`), and per username alone
 * (`accountMax`, higher), which slows a guess spread over many addresses. The account counter lets anyone
 * slow one account's sign-in down for the window; it never locks the account for longer. Keys are hashed:
 * the table holds no usernames or addresses.
 */
/** A sign-in name as a directory compares it: NFKC, trimmed, inner whitespace collapsed, case folded. */
export const canonicalUsername = (username: string) => username.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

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

  /**
   * The counters' keys. The name as a directory compares it (LDAP folds case and width and ignores insignificant
   * spaces): NFKC, trimmed, inner spaces collapsed, case folded, so no spelling of one account gets counters of
   * its own.
   */
  #keys(username: string, address: string): [string, string] {
    const user = canonicalUsername(username);
    return [sha256Hex(`login\0${user}\0${address}`), sha256Hex(`login\0${user}`)];
  }

  /**
   * Counts a try before it is checked, atomically, so a burst cannot all be checked before any is counted.
   * Returns 0 when it may go ahead, else the seconds until this name may try again from this address.
   */
  async reserve(username: string, address: string): Promise<number> {
    const [pair, account] = this.#keys(username, address);
    const at = new Date(this.#now()).toISOString();
    const since = new Date(this.#now() - this.#windowMs).toISOString();
    const counts = [await this.#store.loginAttempt(pair, at, since), await this.#store.loginAttempt(account, at, since)];
    const blockedUntil = (entry: { count: number; since: string }, max: number) => (entry.count > max ? Date.parse(entry.since) + this.#windowMs : 0);
    const until = Math.max(blockedUntil(counts[0]!, this.#max), blockedUntil(counts[1]!, this.#accountMax));
    return until ? Math.max(1, Math.ceil((until - this.#now()) / 1000)) : 0;
  }

  /** A try that was never checked (the directory did not answer) does not count. */
  async release(username: string, address: string): Promise<void> {
    await this.#store.releaseLoginAttempt(this.#keys(username, address));
  }

  /** A successful sign-in clears both counters. */
  async succeeded(username: string, address: string): Promise<void> {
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
  /** Replaces the first LDAP provider's directory (tests); without an LDAP provider, adds one with id `ldap`. */
  passwordBackend?: PasswordBackend | undefined;
  now: () => number;
  /** Every failed sign-in takes at least this long, so timing does not reveal which check failed. */
  failureFloorMs?: number;
  limiter?: LoginLimiter;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Policy as it is now (tokens.maxExpiry). */
  policy: () => Policy;
}

const tokenView = (row: ApiTokenRow): ApiToken => ({
  scopes: row.scopes,
  ...(row.limits ? { limits: row.limits } : {}),
  id: row.id,
  name: row.name,
  createdAt: row.createdAt,
  ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt } : {}),
  ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
});

/** A configured sign-in provider: one that takes passwords (LDAP, local accounts), or an OIDC issuer. */
interface SignInProvider {
  id: string;
  kind: "ldap" | "oidc" | "password";
  label: string;
  /** A directory's: whether its email addresses count as verified (`emailVerified`, default true). */
  emailVerified?: boolean;
  password?: PasswordBackend;
  oidc?: OidcProvider;
}

/** An identity a provider vouched for, before it is mapped to an Islet user. */
interface VerifiedIdentity {
  providerId: string;
  source: UserSource;
  subject: string;
  preferredId: string | undefined;
  name: string | undefined;
  email: string | undefined;
  emailVerified: boolean;
  /** The provider says this person is an admin (LDAP's adminGroup). */
  admin: boolean;
  linkByEmail: boolean;
}

/** A new session's token and expiry, and the user it is for. */
export interface StartedSession {
  token: string;
  expiresAt: string;
  user: Me;
  remember: boolean;
}

/** Where an OIDC sign-in ends: the session, and the console path to go back to. */
export interface FinishedSignIn extends StartedSession {
  returnTo: string;
}

/**
 * The console's session cookie. On https it is `__Host-islet_session`: Secure, Path=/ and host-only by its prefix,
 * so no other host (an environment's preview under a shared parent domain) can set or shadow it. Plain http (a
 * laptop's `http://127.0.0.1`) cannot have a Secure cookie, so there it is `islet_session`, host-only too; cookies
 * ignore ports, so the gateway must then be on another host name (examples/local: `localhost` against
 * `127.0.0.1`), and the broker warns at startup when it is not. The gateway strips both names either way.
 */
export const SESSION_COOKIES = ["__Host-islet_session", "islet_session"] as const;
export const sessionCookieName = (publicUrl: string) => (publicUrl.startsWith("https:") ? SESSION_COOKIES[0] : SESSION_COOKIES[1]);
/**
 * The OIDC sign-in flow's cookie, which ties the callback to the browser that started it. On https it is
 * `__Host-islet_oidc` (Secure, Path=/, host-only), which a sibling host cannot set: otherwise one could toss its
 * own flow's cookie into a visitor's browser and sign them in as itself (login CSRF).
 */
export const OIDC_COOKIES = ["__Host-islet_oidc", "islet_oidc"] as const;
export const oidcCookieName = (publicUrl: string) => (publicUrl.startsWith("https:") ? OIDC_COOKIES[0] : OIDC_COOKIES[1]);
export const OIDC_CALLBACK_PATH = "/v1/auth/oidc/callback";
const FLOW_TTL_MS = 10 * 60_000;

/**
 * A console path to go back to after signing in: same origin only, never `//host` or a scheme. No control
 * character at all (browsers drop TAB, CR and LF from a URL, so `/\t/evil` would be `//evil`), and the result must
 * resolve to publicUrl's own origin, whatever else a browser normalizes.
 */
export function safeReturnPath(value: string | null | undefined, publicUrl: string): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\") || /[\u0000-\u001f\u007f]/.test(value) || value.length > 500) return "/";
  try {
    const base = new URL(publicUrl);
    const resolved = new URL(value, base);
    if (resolved.origin !== base.origin) return "/";
    // Checked again once normalized: dot segments can leave `//host` behind (`/.//evil`, `/a/..//evil`,
    // `/%2e//evil`), which a browser takes as another origin.
    const path = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\") || new URL(path, base).href !== resolved.href) return "/";
    return path;
  } catch {
    return "/";
  }
}

/** Sign-in, sessions and personal API tokens. */
export class Accounts {
  readonly authenticate: Authenticator;
  readonly #store: Store;
  readonly #config: BrokerConfig;
  readonly #audited: Audited;
  readonly #providers: SignInProvider[];
  readonly #now: () => number;
  readonly #floorMs: number;
  readonly #limiter: LoginLimiter;
  readonly #touched = new Map<string, number>();
  readonly #policy: () => Policy;
  /** Static tokens' users: rows from startup, so nobody who signs in first takes their ids. */
  readonly #staticUsers = new Map<string, { name: string | undefined; admin: boolean }>();
  /** `auth.admins`: plain user ids, and `provider:subject` bindings for an identity provider's people. */
  readonly #adminIds = new Set<string>();
  readonly #adminBindings = new Set<string>();
  /** auth.authjs: the key its states are signed with, and where callbacks go (authjs.ts). */
  readonly #authjs: { key: Buffer; proxy: string | undefined; origins: readonly string[]; self: readonly string[] } | undefined;

  constructor(options: AccountsOptions) {
    this.#policy = options.policy;
    this.#store = options.store;
    this.#config = options.config;
    this.#audited = options.audited;
    this.#now = options.now;
    this.#floorMs = options.failureFloorMs ?? 500;
    this.#limiter = options.limiter ?? new LoginLimiter(options.store, { now: options.now });
    const env = options.env ?? process.env;
    const { auth } = options.config;
    if (auth.authjs) {
      const secret = env[auth.authjs.secretEnv];
      if (!secret || secret.length < 16) throw new Error(`auth.authjs signs sign-in states with ${auth.authjs.secretEnv}, which is ${secret ? "shorter than 16 characters" : "not set"}`);
      this.#authjs = { key: stateKey(secret), proxy: auth.authjs.redirectProxyUrl?.replace(/\/$/, ""), origins: auth.authjs.returnOrigins, self: auth.authjs.selfOrigins.map((o) => new URL(o).origin) };
    }
    this.#providers = auth.providers.map((p): SignInProvider => {
      if (p.kind === "ldap") return { id: p.id, kind: "ldap", label: p.label ?? "Directory (LDAP)", password: ldapBackend(p, env), emailVerified: p.emailVerified };
      if (p.kind === "password") return { id: p.id, kind: "password", label: p.label ?? "Islet account", password: localPasswordBackend(options.store) };
      return { id: p.id, kind: "oidc", label: p.label ?? p.id, oidc: new OidcProvider(p, { ...(options.fetch ? { fetch: options.fetch } : {}), env, now: options.now }) };
    });
    if (options.passwordBackend) {
      const ldap = this.#providers.find((p) => p.kind === "ldap");
      if (ldap) ldap.password = options.passwordBackend;
      else this.#providers.unshift({ id: "ldap", kind: "ldap", label: "Directory (LDAP)", password: options.passwordBackend });
    }
    for (const entry of auth.admins) (entry.includes(":") ? this.#adminBindings : this.#adminIds).add(entry);
    for (const principal of Object.values(auth.tokens ?? {})) this.#staticUsers.set(principal.user, { name: principal.name, admin: principal.admin ?? false });
    const verifiers: Verifier[] = [(token) => this.#session(token, false), (token) => this.#apiToken(token)];
    if (auth.tokens) {
      const verifyStatic = staticTokenVerifier(auth.tokens);
      // A static token's user gets a row the first time it is seen, so it can be shared with and added to orgs.
      const seen = new Set<string>();
      verifiers.push(async (token) => {
        const principal = await verifyStatic(token);
        if (principal && !seen.has(principal.id)) {
          await this.#store.ensureUser({ id: principal.id, name: principal.name, email: undefined, admin: principal.admin, source: "static" });
          seen.add(principal.id);
        }
        return principal;
      });
    }
    for (const provider of this.#providers) if (provider.oidc?.bearerAudiences.length) verifiers.push((token) => this.#oidcBearer(provider.oidc!, token));
    this.authenticate = chainAuthenticator(verifiers);
  }

  /** Makes the static tokens' users, so their ids are taken before anyone signs in. */
  async init(): Promise<void> {
    // One namespace: `acme/app` must mean one thing, so a static user cannot be an org that already has the name.
    for (const id of this.#staticUsers.keys()) {
      if (await this.#store.orgBySlug(id)) throw new Error(`auth.tokens gives user id ${id}, which is an org's slug: give that token another user`);
    }
    for (const [id, user] of this.#staticUsers) await this.#store.ensureUser({ id, name: user.name, email: undefined, admin: user.admin, source: "static" });
  }

  /**
   * Whether `id` is spoken for: a user's, an org's slug (one namespace, so `slug/name` means one thing), a
   * static token's user, or an `auth.admins` id. An org cannot take it, and a new identity is given another.
   */
  async reserved(id: string): Promise<boolean> {
    return this.#staticUsers.has(id) || this.#adminIds.has(id) || !!(await this.#store.getUser(id)) || !!(await this.#store.orgBySlug(id)) || (await this.#store.invitePending(id, this.#iso()));
  }

  /**
   * An identity provider's person is an admin when `auth.admins` binds them (`provider:subject`); a plain id
   * there names a local, directory or static user, whose ids the operator controls, never whoever claims it
   * at an identity provider first.
   */
  #configuredAdmin(userId: string, identity: Pick<VerifiedIdentity, "providerId" | "subject" | "source">): boolean {
    if (this.#adminBindings.has(`${identity.providerId}:${identity.subject}`)) return true;
    return identity.source !== "oidc" && this.#adminIds.has(userId);
  }

  /**
   * An identity provider vouches for an email by `email_verified`; for a local account, the operator (an invite
   * names it); for a directory, the operator too unless its `emailVerified` is false (people edit their own mail).
   */
  #emailVerified(identity: VerifiedIdentity): boolean {
    if (!identity.email) return false;
    if (identity.source === "password") return true;
    if (identity.source === "ldap") return this.#providers.find((p) => p.id === identity.providerId)?.emailVerified ?? true;
    return identity.emailVerified;
  }

  /** Whether `candidate` cannot be a new user's id for `identity`. */
  async #taken(candidate: string, identity: VerifiedIdentity): Promise<boolean> {
    if (this.#staticUsers.has(candidate) || (await this.#store.getUser(candidate)) || (await this.#store.orgBySlug(candidate))) return true;
    // An invite's id is spoken for until it is used or expires: whoever accepts it becomes that user.
    if (await this.#store.invitePending(candidate, this.#iso())) return true;
    return identity.source === "oidc" && this.#adminIds.has(candidate);
  }

  /** Whether any provider takes a username and password. */
  get passwordLogin(): boolean {
    return this.#providers.some((p) => p.password);
  }

  /** The OIDC provider the CLI signs in with (device flow), for /.well-known/islet. */
  get cliOidc(): { issuer: string; clientId: string } | undefined {
    const provider = this.#providers.find((p) => p.oidc?.config.cliClientId);
    return provider ? { issuer: provider.oidc!.config.issuer, clientId: provider.oidc!.config.cliClientId! } : undefined;
  }

  providers(): AuthProviderInfo[] {
    return this.#providers.map((p) => ({ id: p.id, kind: p.kind, label: p.label }));
  }

  #iso(offsetMs = 0): string {
    return new Date(this.#now() + offsetMs).toISOString();
  }

  /** The console's cookie: a console session, and nothing else. */
  async cookieSession(token: string): Promise<Principal> {
    const principal = await this.#session(token, true);
    if (!principal) throw new IsletError("unauthorized", "the session cookie is not a console session; sign in again");
    return principal;
  }

  async #session(token: string, fromCookie: boolean): Promise<Principal | undefined> {
    const console = token.startsWith(CONSOLE_SESSION_PREFIX);
    if (!console && !(token.startsWith(SESSION_PREFIX) && !fromCookie)) return undefined;
    if (console && !fromCookie) throw new IsletError("unauthorized", "a console session works only as the console's cookie; for scripts, make an API token (islet token create)");
    const user = await this.#store.sessionUser(sha256Hex(token), this.#iso());
    if (!user) throw new IsletError("unauthorized", "the session has expired or was signed out; sign in again");
    return { id: user.id, name: user.name, email: user.email, admin: user.admin, via: "session", sessionExpiresAt: user.sessionExpiresAt };
  }

  async #apiToken(token: string): Promise<Principal | undefined> {
    if (!token.startsWith(API_TOKEN_PREFIX)) return undefined;
    const found = await this.#store.apiTokenUser(sha256Hex(token), this.#iso());
    if (!found) throw new IsletError("unauthorized", "invalid or expired API token");
    const now = this.#now();
    if (now - (this.#touched.get(found.token.id) ?? 0) > TOUCH_EVERY_MS) {
      this.#touched.set(found.token.id, now);
      await this.#store.touchApiToken(found.token.id, this.#iso());
    }
    const { user, token: row } = found;
    const full = row.scopes.includes("admin");
    // A token without `admin` cannot use its user's operator powers either: an admin's CI token is a CI token.
    return { id: user.id, name: user.name, email: user.email, admin: user.admin && full, via: "api-token", tokenId: row.id, ...(full ? {} : { scopes: row.scopes }), ...(row.limits ? { limits: row.limits } : {}) };
  }

  /** An ID token from the CLI's device flow: the identity it names, mapped to its Islet user like any sign-in. */
  async #oidcBearer(oidc: OidcProvider, token: string): Promise<Principal | undefined> {
    if (!/^[\w-]+\.[\w-]+\.[\w-]*$/.test(token)) return undefined;
    const identity = await oidc.verifyBearer(token);
    if (!identity) return undefined;
    if (oidc.config.requireVerifiedEmail && !(identity.email && identity.emailVerified)) throw new IsletError("unauthorized", "the identity provider has not verified this account's email address");
    const user = await this.#userFor({ ...identity, source: "oidc", admin: false, linkByEmail: oidc.config.linkByEmail });
    return { ...user, via: "oidc" };
  }

  /**
   * The Islet user an identity belongs to. Seen before: that user, its name and email refreshed. New: the
   * user with the same verified email when the provider links by email and exactly one has it; otherwise a
   * new user, whose id is the provider's preferred one when it is free and usable, else that with a
   * number, so an identity at one provider never becomes another provider's user of the same name.
   */
  async #userFor(identity: VerifiedIdentity): Promise<Principal> {
    let userId = await this.#store.identityUser(identity.providerId, identity.subject);
    if (!userId) {
      if (identity.linkByEmail && identity.emailVerified && identity.email) {
        const matches = await this.#store.usersByEmail(identity.email);
        if (matches.length === 1) userId = matches[0]!.id;
      }
      const claimed = userId ? undefined : await this.#claimUserId(identity);
      userId ??= claimed!;
      if (!(await this.#store.insertIdentity(identity.providerId, identity.subject, userId))) {
        // Another broker (or tab) signed this identity in first: use the user it made, and give back the id claimed.
        if (claimed) await this.#store.deleteUnusedUser(claimed);
        userId = (await this.#store.identityUser(identity.providerId, identity.subject))!;
      }
    }
    const existing = await this.#store.getUser(userId);
    const admin = identity.admin || this.#configuredAdmin(userId, identity) || (identity.source === "password" && (existing?.admin ?? false));
    const name = identity.name ?? existing?.name;
    const email = identity.email ?? existing?.email;
    // An email the identity does not vouch for keeps what was known of the stored one only if it is the same address.
    await this.#store.upsertUser({ id: userId, name, email, admin, source: identity.source, ...(identity.email ? { emailVerified: this.#emailVerified(identity) } : {}) }, true);
    return { id: userId, name, email, admin, via: "session" };
  }

  /**
   * A new user for `identity`: the first free candidate that this sign-in itself inserts. Two first sign-ins
   * racing for one id (on two replicas) cannot both get it: the insert does nothing for the second, which tries
   * the next candidate.
   */
  async #claimUserId(identity: VerifiedIdentity): Promise<string> {
    const preferred = identity.preferredId?.toLowerCase();
    const base = preferred && USER_ID.test(preferred) && !preferred.startsWith("org:") ? preferred : `user-${sha256Hex(`${identity.providerId}\0${identity.subject}`).slice(0, 12)}`;
    const candidates = Array.from({ length: 49 }, (_, i) => (i === 0 ? base : `${base.slice(0, 58)}-${i + 1}`));
    for (let i = 0; i < 5; i++) candidates.push(`user-${randomBytes(6).toString("hex")}`);
    for (const candidate of candidates) {
      if (await this.#taken(candidate, identity)) continue;
      const admin = identity.admin || this.#configuredAdmin(candidate, identity);
      if (await this.#store.insertUser({ id: candidate, name: identity.name, email: identity.email, emailVerified: this.#emailVerified(identity), admin, source: identity.source })) return candidate;
    }
    throw new IsletError("conflict", "could not find a free user id for this sign-in; try again");
  }

  #passwordProvider(id: string | undefined): SignInProvider {
    const provider = id ? this.#providers.find((p) => p.id === id) : this.#providers.find((p) => p.password);
    if (!provider) {
      if (!this.passwordLogin) throw new IsletError("not_found", "password sign-in is not enabled on this broker");
      throw new IsletError("not_found", `no sign-in provider ${id}; GET /v1/auth/providers lists them`);
    }
    if (!provider.password) throw new IsletError("invalid_spec", `sign-in provider ${provider.id} signs in through the browser, not with a password`, { path: "provider" });
    return provider;
  }

  /** A username and password, checked by `provider` (or the first that takes passwords), rate-limited, then a session. */
  async #passwordSignIn(input: { username: string; password: string; provider?: string | undefined }, clientAddress: string, remember: boolean, console: boolean): Promise<StartedSession> {
    const provider = this.#passwordProvider(input.provider);
    const { username, password } = input;
    const retryAfterSeconds = await this.#limiter.reserve(username, clientAddress);
    if (retryAfterSeconds > 0) {
      // The HTTP layer turns retryAfterSeconds into a Retry-After header.
      throw Object.assign(new IsletError("quota_exceeded", `too many failed sign-ins; try again in ${retryAfterSeconds}s`, { retryable: true }), { retryAfterSeconds });
    }
    const started = this.#now();
    let identity;
    try {
      identity = await provider.password!.verify(username, password);
    } catch (error) {
      const wrong = error instanceof IsletError && error.code === "unauthorized";
      if (!wrong) await this.#limiter.release(username, clientAddress);
      const wait = this.#floorMs - (this.#now() - started);
      if (wait > 0) await sleep(wait);
      throw wrong ? new IsletError("unauthorized", INVALID_LOGIN, { retryable: false }) : error;
    }
    await this.#limiter.succeeded(username, clientAddress);
    const source: UserSource = provider.kind === "password" ? "password" : "ldap";
    const user = await this.#userFor({ providerId: provider.id, source, subject: identity.id, preferredId: identity.id, name: identity.name, email: identity.email, emailVerified: false, admin: identity.admin, linkByEmail: false });
    return this.#start(user, remember, console);
  }

  async #start(user: Principal, remember: boolean, console = true): Promise<StartedSession> {
    const token = newSecret(console ? CONSOLE_SESSION_PREFIX : SESSION_PREFIX);
    const expiresAt = this.#iso(this.#config.auth.sessionTtlHours * 3_600_000);
    await this.#store.createSession(sha256Hex(token), user.id, expiresAt);
    return { token, expiresAt, user: this.me({ ...user, via: "session" }), remember };
  }

  /** POST /v1/auth/login: the CLI's password sign-in; the token comes back in the body. */
  async login(body: unknown, clientAddress: string): Promise<LoginResponse> {
    const raw = (body ?? {}) as { username?: unknown };
    const attempted = typeof raw.username === "string" ? raw.username.slice(0, 200) : "";
    return this.#audited(attempted || "(none)", "auth.login", async () => {
      if (!this.passwordLogin) throw new IsletError("not_found", "password sign-in is not enabled on this broker");
      const request = parseOrThrow(LoginRequest, body, "login");
      const { token, expiresAt, user } = await this.#passwordSignIn(request, clientAddress, false, false);
      return { token, expiresAt, user };
    });
  }

  /** POST /v1/auth/session: the console's password sign-in; the HTTP layer puts the token in an HttpOnly cookie. */
  async consoleLogin(body: unknown, clientAddress: string): Promise<StartedSession> {
    const raw = (body ?? {}) as { username?: unknown };
    const attempted = typeof raw.username === "string" ? raw.username.slice(0, 200) : "";
    return this.#audited(attempted || "(none)", "auth.login", async () => {
      if (!this.passwordLogin) throw new IsletError("not_found", "password sign-in is not enabled on this broker");
      const request = parseOrThrow(SessionRequest, body, "session");
      return this.#passwordSignIn(request, clientAddress, request.remember, true);
    });
  }

  /** The CSRF token for a console session: an HMAC of its token, the same on every replica. */
  csrf(sessionToken: string): string {
    return this.#store.mac(`csrf\0${sessionToken}`);
  }

  /** A request authenticated by the session cookie that changes something must carry the session's CSRF token. */
  checkCsrf(sessionToken: string, header: string | undefined): void {
    const expected = Buffer.from(this.csrf(sessionToken));
    const presented = Buffer.from(header ?? "");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      throw new IsletError("forbidden", "this request needs the X-Islet-CSRF header from GET /v1/auth/session; reload the console");
    }
  }

  /** GET /v1/auth/session: the console's view of its own session. */
  consoleSession(user: Principal, sessionToken: string): ConsoleSession {
    if (user.via !== "session" || !user.sessionExpiresAt) throw new IsletError("unauthorized", "no console session; sign in");
    return { user: this.me(user), expiresAt: user.sessionExpiresAt, csrf: this.csrf(sessionToken) };
  }

  /** GET /v1/auth/oidc/{id}/start: where to send the browser, and the nonce for its flow cookie. */
  async oidcStart(providerId: string, returnTo: string | null, remember: boolean, requestOrigin?: string): Promise<{ location: string; browserNonce: string }> {
    const provider = this.#providers.find((p) => p.id === providerId && p.oidc);
    if (!provider) throw new IsletError("not_found", `no browser sign-in provider ${providerId}; GET /v1/auth/providers lists them`);
    const [state, nonce, verifier, browserNonce] = [randomToken(), randomToken(), randomToken(), randomToken()];
    await this.#store.insertOidcFlow(sha256Hex(state), {
      providerId,
      nonce,
      verifier,
      browserHash: sha256Hex(browserNonce),
      returnTo: safeReturnPath(returnTo, this.#config.publicUrl),
      remember,
      expiresAt: this.#iso(FLOW_TTL_MS),
    });
    // With auth.authjs the provider gets the state signed with this deployment's origin, for a proxy to check.
    const origin = this.signInOrigin(requestOrigin);
    const sent = this.#authjs ? signState(this.#authjs.key, { origin, inner: state }, this.#now()) : state;
    const location = await provider.oidc!.authorizeUrl({ state: sent, nonce, verifier, redirectUri: this.#redirectUri(providerId, origin) });
    return { location, browserNonce };
  }

  #origin(): string {
    return new URL(this.#config.publicUrl).origin;
  }

  /**
   * The origin a sign-in on this request belongs to: the request's own origin when it is one of
   * auth.authjs.selfOrigins (a preview's deployment or branch URL) and, with a redirect proxy, one the proxy
   * returns sign-ins to (the same returnOrigins); else publicUrl's.
   */
  signInOrigin(requestOrigin: string | undefined): string {
    const a = this.#authjs;
    if (!a || !requestOrigin || !a.self.includes(requestOrigin)) return this.#origin();
    return !a.proxy || originAllowed(requestOrigin, a.origins) ? requestOrigin : this.#origin();
  }

  /** The origins this deployment signs in on: publicUrl's and auth.authjs.selfOrigins. */
  get ownOrigins(): readonly string[] {
    return [this.#origin(), ...(this.#authjs?.self ?? [])];
  }

  /** Where the provider sends the browser back: the same URI at the start and in the code exchange. */
  #redirectUri(providerId: string, origin = this.#origin()): string {
    if (!this.#authjs) return `${this.#config.publicUrl.replace(/\/$/, "")}${OIDC_CALLBACK_PATH}`;
    return this.#authjs.proxy ? `${this.#authjs.proxy}/callback/${providerId}` : `${origin}${AUTHJS_CALLBACK_PREFIX}${providerId}`;
  }

  /**
   * GET /api/auth/callback/<provider> (auth.authjs) on the deployment that is the redirect proxy, for a sign-in
   * another deployment started: where to send the browser (that origin's callback, query unchanged). Undefined
   * when the sign-in is this deployment's own. A state that is altered, too old, or for an origin this
   * deployment does not serve is refused.
   */
  authjsForward(providerId: string, params: URLSearchParams, rawQuery: string, requestOrigin?: string): string | undefined {
    if (!this.#authjs) throw new IsletError("not_found", `no route GET ${AUTHJS_CALLBACK_PREFIX}${providerId}`);
    const state = readState(this.#authjs.key, params.get("state"), this.#now());
    if (state.origin === this.signInOrigin(requestOrigin)) return undefined;
    const proxy = this.#authjs.proxy;
    const isProxy = proxy !== undefined && new URL(proxy).origin === this.#origin();
    if (!isProxy || !originAllowed(state.origin, this.#authjs.origins)) {
      throw new IsletError("unauthorized", "the sign-in did not complete: it was started on a deployment this one does not return sign-ins to; start again from the sign-in page");
    }
    return `${state.origin}${AUTHJS_CALLBACK_PREFIX}${providerId}${rawQuery}`;
  }

  /**
   * GET /v1/auth/oidc/callback: the state must be one this broker issued, unused, unexpired, and started in
   * this browser (its cookie); then the code is exchanged with the PKCE verifier and the ID token checked
   * against the flow's nonce. Any failure says so without saying which secret was wrong.
   */
  async oidcCallback(params: URLSearchParams, browserNonce: string | undefined, pathProvider?: string, requestOrigin?: string): Promise<FinishedSignIn> {
    let state = params.get("state") ?? "";
    const origin = this.signInOrigin(requestOrigin);
    if (this.#authjs) {
      const signed = readState(this.#authjs.key, state, this.#now());
      if (signed.origin !== origin) throw new IsletError("unauthorized", "the sign-in did not complete: it was started on another deployment; start again from the sign-in page");
      state = signed.inner;
    }
    const flow = state ? await this.#store.takeOidcFlow(sha256Hex(state), this.#iso()) : undefined;
    return this.#audited(flow ? `oidc:${flow.providerId}` : "(none)", "auth.oidc", async () => {
      const failed = (why: string) => new IsletError("unauthorized", `the sign-in did not complete: ${why}; start again from the sign-in page`);
      if (!flow) throw failed("it is unknown, already used or expired");
      if (!browserNonce || sha256Hex(browserNonce) !== flow.browserHash) throw failed("it was started in another browser");
      const error = params.get("error");
      if (error) throw failed(/^[a-z_]{1,40}$/.test(error) ? `the provider answered ${error}` : "the provider refused");
      const code = params.get("code");
      if (!code) throw failed("the provider sent no code");
      const provider = this.#providers.find((p) => p.id === flow.providerId && p.oidc);
      if (!provider) throw failed(`sign-in provider ${flow.providerId} is no longer configured`);
      if (pathProvider !== undefined && pathProvider !== flow.providerId) throw failed("it came back to another provider's callback");
      const identity = await provider.oidc!.exchange({ code, verifier: flow.verifier, redirectUri: this.#redirectUri(flow.providerId, origin), nonce: flow.nonce });
      if (provider.oidc!.config.requireVerifiedEmail && !(identity.email && identity.emailVerified)) throw failed("the identity provider has not verified this account's email address");
      const user = await this.#userFor({ ...identity, source: "oidc", admin: false, linkByEmail: provider.oidc!.config.linkByEmail });
      return { ...(await this.#start(user, flow.remember)), returnTo: flow.returnTo };
    });
  }

  /** POST /v1/auth/invites (admins): a one-time link to set a local account's password. */
  async createInvite(user: Principal, body: unknown): Promise<Invite> {
    const request = parseOrThrow(CreateInviteRequest, body, "invite");
    return this.#audited(user.id, `auth.invite:${request.user}`, async () => {
      if (!user.admin) throw new IsletError("forbidden", "only admins invite people");
      const provider = this.#providers.find((p) => p.kind === "password");
      if (!provider) throw new IsletError("not_found", "local accounts are not enabled: add a password sign-in provider to auth.providers");
      // An existing user (from LDAP or OIDC) gets a local password only by an admin's choice: this invite is that choice.
      // An org's slug is never a user's id, nor a static token's user anyone's but that token's.
      if (this.#staticUsers.has(request.user) || (await this.#store.orgBySlug(request.user))) throw new IsletError("conflict", `${request.user} is taken; choose another id`, { path: "user" });
      const token = newSecret(INVITE_PREFIX);
      const expiresAt = this.#iso(request.expiresInHours * 3_600_000);
      // An existing account's invite is a reset: always for a local one; for one that signs in elsewhere only when the
      // admin says so, since whoever signs in there keeps the account too.
      const existing = await this.#store.getUser(request.user);
      if (!existing && request.reset) throw new IsletError("not_found", `there is no account ${request.user} to reset; leave out reset to invite someone new`, { path: "reset" });
      const elsewhere = existing ? (await this.#store.identityProvidersOf(request.user)).filter((id) => id !== provider.id) : [];
      if (elsewhere.length && !request.reset) {
        const labels = [...new Set(elsewhere.map((id) => this.#providers.find((p) => p.id === id)?.label ?? id))].join(" and ");
        throw new IsletError("conflict", `${request.user} is an existing account that signs in with ${labels}: an invite for it resets its password, and whoever signs in there keeps the account; send reset: true if that is meant, or invite another id`, { path: "reset" });
      }
      const reset = !!existing;
      await this.#store.insertInvite(sha256Hex(token), { userId: request.user, name: request.name, email: request.email, admin: request.admin, createdBy: user.id, expiresAt, keepTokens: request.keepTokens, reset });
      return { user: request.user, url: `${this.#config.publicUrl.replace(/\/$/, "")}/invite#${token}`, expiresAt, reset };
    });
  }

  /** POST /v1/auth/invites:accept: sets the password the invite is for, ends the account's other sessions, and signs in. */
  async acceptInvite(body: unknown): Promise<StartedSession> {
    const request = parseOrThrow(AcceptInviteRequest, body, "invite");
    const peeked = await this.#store.peekInvite(sha256Hex(request.token), this.#iso());
    return this.#audited(peeked?.userId ?? "(none)", "auth.invite.accept", async () => {
      const unknown = () => new IsletError("unauthorized", "this invite link is unknown, already used or expired; ask for a new one");
      if (!peeked) throw unknown();
      const provider = this.#providers.find((p) => p.kind === "password");
      if (!provider) throw new IsletError("not_found", "local accounts are not enabled on this broker");
      // A password that will be refused leaves the invite to try again with; only one that is set uses it up.
      checkNewPassword(peeked.userId, request.password);
      // An org may have taken the id since the invite was made.
      if (await this.#store.orgBySlug(peeked.userId)) throw new IsletError("conflict", `${peeked.userId} has since been taken; ask for an invite with another id`);
      // An invite for a new account never hands over one that someone signs in to elsewhere (an identity provider,
      // the directory) and that came to hold the id since; an admin's invite made for that account is a reset of it.
      if (!peeked.reset && (await this.#store.identityProvidersOf(peeked.userId)).some((id) => id !== provider.id)) {
        throw new IsletError("conflict", `${peeked.userId} has since become an account that signs in elsewhere; ask an admin for a new invite (made now, it resets that account's password) or for one with another id`);
      }
      const invite = await this.#store.takeInvite(sha256Hex(request.token), this.#iso());
      if (!invite) throw unknown();
      const existing = await this.#store.getUser(invite.userId);
      // An admin's invite names the email: the operator vouches for it.
      await this.#store.upsertUser({ id: invite.userId, name: invite.name ?? existing?.name, email: invite.email ?? existing?.email, ...(invite.email ? { emailVerified: true } : {}), admin: invite.admin || (existing?.admin ?? false), source: "password" }, false);
      await this.#store.setPasswordHash(invite.userId, await hashPassword(request.password));
      await this.#store.insertIdentity(provider.id, invite.userId, invite.userId);
      await this.#store.deleteSessionsOf(invite.userId);
      // An admin's reset of an existing account: its API tokens go too, unless the admin chose to keep them.
      if (existing && !invite.keepTokens) await this.#store.deleteApiTokensOf(invite.userId);
      const user = await this.#userFor({ providerId: provider.id, source: "password", subject: invite.userId, preferredId: invite.userId, name: invite.name, email: invite.email, emailVerified: false, admin: false, linkByEmail: false });
      return this.#start(user, request.remember);
    });
  }

  /** PUT /v1/me/password: a local account changes its password; its other sessions end. */
  async changePassword(user: Principal, body: unknown, currentSession: string | undefined, clientAddress: string): Promise<void> {
    const request = parseOrThrow(ChangePasswordRequest, body, "password");
    await this.#audited(user.id, "auth.password", async () => {
      const provider = this.#providers.find((p) => p.kind === "password");
      const hash = await this.#store.passwordHash(user.id);
      if (!provider || !hash) throw new IsletError("not_found", "this account has no Islet password: it signs in through its directory or identity provider");
      // The current password is a password check like a sign-in's, and counts against the same limits.
      const retryAfterSeconds = await this.#limiter.reserve(user.id, clientAddress);
      if (retryAfterSeconds > 0) {
        throw Object.assign(new IsletError("quota_exceeded", `too many wrong passwords; try again in ${retryAfterSeconds}s`, { retryable: true }), { retryAfterSeconds });
      }
      if (!(await Bun.password.verify(request.current, hash).catch(() => false))) throw new IsletError("unauthorized", "the current password is wrong");
      await this.#limiter.succeeded(user.id, clientAddress);
      checkNewPassword(user.id, request.password);
      await this.#store.setPasswordHash(user.id, await hashPassword(request.password));
      await this.#store.deleteSessionsOf(user.id, currentSession ? sha256Hex(currentSession) : undefined);
      if (request.revokeTokens) await this.#store.deleteApiTokensOf(user.id);
    });
  }

  /** Ends the presented session; other credentials have nothing to end. */
  async logout(user: Principal, authorization: string | undefined): Promise<void> {
    await this.#audited(user.id, "auth.logout", async () => {
      const token = bearer(authorization);
      if (token.startsWith(SESSION_PREFIX) || token.startsWith(CONSOLE_SESSION_PREFIX)) await this.#store.deleteSession(sha256Hex(token));
    });
  }

  me(user: Principal): Me {
    return {
      id: user.id,
      ...(user.name ? { name: user.name } : {}),
      ...(user.email ? { email: user.email } : {}),
      admin: user.admin,
      via: user.via,
      ...(user.tokenId ? { tokenId: user.tokenId, scopes: user.scopes ?? ["admin"] } : {}),
      ...(user.limits ? { limits: user.limits } : {}),
    };
  }

  async listTokens(user: Principal): Promise<ApiToken[]> {
    return (await this.#store.listApiTokens(user.id)).map(tokenView);
  }

  async createToken(user: Principal, body: unknown): Promise<ApiToken & { token: string }> {
    const request = parseOrThrow(CreateApiTokenRequest, body, "token");
    const id = `tok_${randomBytes(8).toString("hex")}`;
    return this.#audited(user.id, `tokens.create:${id}`, async () => {
      narrower(user, request.scopes, request.limits);
      // Every token expires: policy's longest when none is asked for, and never later.
      const maxDays = Math.floor(parseDuration(this.#policy().tokens.maxExpiry) / 86_400_000);
      if (request.expiresInDays !== undefined && request.expiresInDays > maxDays) {
        throw new IsletError("policy_denied", `tokens expire within ${maxDays} days here (policy tokens.maxExpiry)`, { path: "expiresInDays" });
      }
      const days = request.expiresInDays ?? maxDays;
      // Session and API-token users already have a row; static-token and OIDC users get one now.
      if (user.via === "static-token" || user.via === "oidc") {
        await this.#store.upsertUser({ id: user.id, name: user.name, email: user.email, admin: user.admin, source: user.via === "oidc" ? "oidc" : "static" }, false);
      }
      const token = newSecret(API_TOKEN_PREFIX);
      const expiresAt = this.#iso(days * 86_400_000);
      const scopes = request.scopes.includes("admin") ? (["admin"] as TokenScope[]) : [...new Set(request.scopes)];
      const row = await this.#store.insertApiToken({ id, userId: user.id, name: request.name, expiresAt, scopes, limits: request.limits }, sha256Hex(token));
      return { ...tokenView(row), token };
    });
  }

  async deleteToken(user: Principal, id: string): Promise<void> {
    await this.#audited(user.id, `tokens.delete:${id}`, async () => {
      if (!(await this.#store.deleteApiToken(user.id, id))) throw new IsletError("not_found", `token ${id} not found`);
    });
  }

  async cleanup(): Promise<void> {
    await this.#store.deleteExpiredSessions(this.#iso());
    await this.#store.deleteExpiredSignIns(this.#iso());
    await this.#limiter.prune();
  }
}
