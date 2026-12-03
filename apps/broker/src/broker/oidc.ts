import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, jwtVerify, type JWTPayload } from "jose";
import { z } from "zod";
import { HangarError } from "@hangar/protocol";
import type { OidcProviderConfig } from "../config.ts";

/** Signature algorithms an ID token may use: asymmetric only, so `none` and HS256-with-the-public-key never pass. */
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
const DISCOVERY_TTL_MS = 60 * 60_000;

const Discovery = z.object({
  issuer: z.string(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});
type Discovery = z.infer<typeof Discovery>;

/** What an ID token says about the person, once verified. */
export interface OidcIdentity {
  providerId: string;
  subject: string;
  /** The value of `userClaim`, a candidate for a new user's id. */
  preferredId: string | undefined;
  name: string | undefined;
  email: string | undefined;
  emailVerified: boolean;
}

/** Base64url SHA-256: PKCE's S256 challenge. */
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
export const randomToken = () => randomBytes(32).toString("base64url");

/**
 * One configured OIDC issuer. The broker is a confidential client for the console (authorization code with
 * PKCE, state and nonce) and a resource server for the CLI's ID tokens. Every ID token is checked for its
 * signature against the issuer's JWKS (asymmetric algorithms only), `iss` exactly equal to the configured
 * issuer (which the discovery document must also state), `aud` naming an accepted client (and `azp` the
 * client when there are several audiences), `exp`/`iat`/`nbf` within `clockSkewSeconds`, and `nonce` for the
 * code flow. Errors say what failed, never echo a token.
 */
export class OidcProvider {
  readonly config: OidcProviderConfig;
  readonly #fetch: typeof fetch;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  #discovery: { at: number; value: Promise<Discovery> } | undefined;
  #jwks: { uri: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

  constructor(config: OidcProviderConfig, options: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; now?: () => number } = {}) {
    this.config = config;
    this.#fetch = options.fetch ?? fetch;
    this.#env = options.env ?? process.env;
    this.#now = options.now ?? Date.now;
  }

  get id(): string {
    return this.config.id;
  }

  /** The client ids whose ID tokens are accepted as bearer tokens. */
  get bearerAudiences(): string[] {
    return [...(this.config.cliClientId ? [this.config.cliClientId] : []), ...this.config.bearerClientIds];
  }

  clientSecret(): string {
    const { clientSecret, clientSecretEnv, clientSecretFile } = this.config;
    const secret = clientSecret ?? (clientSecretEnv ? this.#env[clientSecretEnv] : undefined) ?? (clientSecretFile ? readFileSync(clientSecretFile, "utf8").trim() : undefined);
    if (!secret) throw new HangarError("backend_unavailable", `the client secret of sign-in provider ${this.id} is not set${clientSecretEnv ? ` (${clientSecretEnv})` : ""}`);
    return secret;
  }

  /** The issuer's discovery document, cached for an hour; its `issuer` must be exactly the configured one. */
  discovery(): Promise<Discovery> {
    const cached = this.#discovery;
    if (cached && this.#now() - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const value = (async () => {
      const url = `${this.config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
      const response = await this.#fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      if (!response?.ok) throw new HangarError("backend_unavailable", `cannot read the OIDC discovery document of sign-in provider ${this.id}`);
      const parsed = Discovery.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success) throw new HangarError("backend_unavailable", `sign-in provider ${this.id} has an invalid OIDC discovery document`);
      // OpenID Connect Discovery 1.0 section 4.3: the document's issuer is the one configured, exactly.
      if (parsed.data.issuer !== this.config.issuer) throw new HangarError("backend_unavailable", `sign-in provider ${this.id}: the discovery document names issuer ${parsed.data.issuer}, not ${this.config.issuer}`);
      if (parsed.data.code_challenge_methods_supported && !parsed.data.code_challenge_methods_supported.includes("S256")) {
        throw new HangarError("backend_unavailable", `sign-in provider ${this.id} does not support PKCE with S256`);
      }
      return parsed.data;
    })();
    value.catch(() => (this.#discovery = undefined));
    this.#discovery = { at: this.#now(), value };
    return value;
  }

  async #keys(): Promise<ReturnType<typeof createRemoteJWKSet>> {
    const { jwks_uri } = await this.discovery();
    if (this.#jwks?.uri !== jwks_uri) {
      this.#jwks = { uri: jwks_uri, keys: createRemoteJWKSet(new URL(jwks_uri), { [customFetch]: this.#fetch, timeoutDuration: 10_000 }) };
    }
    return this.#jwks.keys;
  }

  async authorizeUrl(options: { state: string; nonce: string; verifier: string; redirectUri: string }): Promise<string> {
    const { authorization_endpoint } = await this.discovery();
    const url = new URL(authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", options.redirectUri);
    url.searchParams.set("scope", this.config.scopes.includes("openid") ? this.config.scopes.join(" ") : ["openid", ...this.config.scopes].join(" "));
    url.searchParams.set("state", options.state);
    url.searchParams.set("nonce", options.nonce);
    url.searchParams.set("code_challenge", pkceChallenge(options.verifier));
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /** The code for tokens (client_secret_basic), and the ID token verified against the flow's nonce. */
  async exchange(options: { code: string; verifier: string; redirectUri: string; nonce: string }): Promise<OidcIdentity> {
    const { token_endpoint } = await this.discovery();
    const basic = Buffer.from(`${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.clientSecret())}`).toString("base64");
    const response = await this.#fetch(token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: options.code, redirect_uri: options.redirectUri, code_verifier: options.verifier }).toString(),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
    if (!response) throw new HangarError("backend_unavailable", `cannot reach the token endpoint of sign-in provider ${this.id}`);
    const body = (await response.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
    if (!response.ok || typeof body.id_token !== "string") {
      const reason = typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : `HTTP ${response.status}`;
      throw new HangarError("unauthorized", `sign-in provider ${this.id} did not return an ID token (${reason}); try signing in again`);
    }
    return this.verify(body.id_token, { audiences: [this.config.clientId], nonce: options.nonce });
  }

  /** A bearer ID token from the CLI's device flow (or another accepted client). Undefined when it is not this issuer's. */
  async verifyBearer(token: string): Promise<OidcIdentity | undefined> {
    if (!this.bearerAudiences.length) return undefined;
    let iss: unknown;
    try {
      iss = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as JWTPayload).iss;
      decodeProtectedHeader(token);
    } catch {
      return undefined;
    }
    if (iss !== this.config.issuer) return undefined;
    return this.verify(token, { audiences: this.bearerAudiences });
  }

  async verify(token: string, options: { audiences: string[]; nonce?: string }): Promise<OidcIdentity> {
    let payload: JWTPayload;
    try {
      // An access token (RFC 9068, typ at+jwt) is for an API, not proof of who signed in, whatever its audience.
      const typ = String(decodeProtectedHeader(token).typ ?? "").toLowerCase();
      if (typ === "at+jwt" || typ === "application/at+jwt") throw new HangarError("unauthorized", `invalid ID token from sign-in provider ${this.id}: it is an access token (typ ${typ})`);
      ({ payload } = await jwtVerify(token, await this.#keys(), {
        issuer: this.config.issuer,
        audience: options.audiences,
        algorithms: ALGORITHMS,
        clockTolerance: this.config.clockSkewSeconds,
        currentDate: new Date(this.#now()),
        requiredClaims: ["sub", "iat", "exp"],
      }));
    } catch (error) {
      if (error instanceof HangarError) throw error;
      throw new HangarError("unauthorized", `invalid ID token from sign-in provider ${this.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const invalid = (why: string) => new HangarError("unauthorized", `invalid ID token from sign-in provider ${this.id}: ${why}`);
    // An iat in the future beyond the skew is a clock problem or a forgery either way.
    if (typeof payload.iat === "number" && payload.iat * 1000 > this.#now() + this.config.clockSkewSeconds * 1000) throw invalid("issued in the future");
    // Core 1.0 section 3.1.3.7: with several audiences, azp must be present and be the client.
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (audiences.length > 1 && !options.audiences.includes(String(payload.azp))) throw invalid("several audiences and azp is not this client");
    if (payload.azp !== undefined && !options.audiences.includes(String(payload.azp))) throw invalid("azp is another client");
    // A client_id claim is an access token's (RFC 9068): one for another client is never this sign-in's.
    if (payload.client_id !== undefined && !options.audiences.includes(String(payload.client_id))) throw invalid("client_id is another client");
    if (options.nonce !== undefined && payload.nonce !== options.nonce) throw invalid("the nonce does not match this sign-in");
    if (typeof payload.sub !== "string" || !payload.sub) throw invalid("no subject");
    const email = typeof payload.email === "string" ? payload.email : undefined;
    const emailVerified = payload.email_verified === true || payload.email_verified === "true";
    if (this.config.allowedDomains.length) {
      const domain = email?.split("@")[1]?.toLowerCase();
      if (!emailVerified || !domain || !this.config.allowedDomains.map((d) => d.toLowerCase()).includes(domain)) {
        throw new HangarError("forbidden", `sign-in provider ${this.id} only lets in verified addresses at ${this.config.allowedDomains.join(", ")}`);
      }
    }
    // Some issuers leave preferred_username out (Dex's local accounts, Google): a verified address's local part stands in.
    const claimed = payload[this.config.userClaim];
    const preferred = typeof claimed === "string" ? claimed : emailVerified && email ? email.split("@")[0] : undefined;
    return {
      providerId: this.id,
      subject: payload.sub,
      preferredId: preferred,
      name: typeof payload.name === "string" ? payload.name : undefined,
      email,
      emailVerified,
    };
  }
}
