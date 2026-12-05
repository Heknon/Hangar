import { z } from "zod";
import { controlPlaneHeaders } from "@islet/core";
import { IsletError, WellKnown } from "@islet/protocol";
import type { InstanceEntry } from "./config.ts";

const trim = (url: string) => url.replace(/\/+$/, "");

async function getJson(url: string, what: string, headers: Record<string, string> = {}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { ...headers, accept: "application/json" } });
  } catch (error) {
    throw new IsletError("backend_unavailable", `cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new IsletError("backend_unavailable", `${what} at ${url} returned HTTP ${response.status}`);
  return response.json().catch(() => {
    throw new IsletError("backend_unavailable", `${what} at ${url} is not JSON`);
  });
}

export interface Discovery {
  wellKnown: WellKnown;
  /** Root the `/v1/...` paths hang off. */
  apiRoot: string;
}

/** GET /.well-known/islet. `apiBase` may be absolute or relative, and may or may not include `/v1`. */
export async function discover(url: string): Promise<Discovery> {
  const base = trim(url);
  // The control plane's own extra headers (ISLET_CONTROL_PLANE_HEADERS), never an identity provider's.
  const parsed = WellKnown.safeParse(await getJson(`${base}/.well-known/islet`, "Islet discovery", controlPlaneHeaders(process.env)));
  if (!parsed.success) throw new IsletError("backend_unavailable", `${base} is not an Islet broker (invalid /.well-known/islet)`);
  const apiRoot = trim(new URL(parsed.data.apiBase || "/", `${base}/`).toString()).replace(/\/v1$/, "");
  return { wellKnown: parsed.data, apiRoot };
}

const OidcDiscovery = z.object({
  device_authorization_endpoint: z.string().optional(),
  token_endpoint: z.string(),
});

export async function oidcDiscovery(issuer: string): Promise<z.infer<typeof OidcDiscovery>> {
  const url = `${trim(issuer)}/.well-known/openid-configuration`;
  const parsed = OidcDiscovery.safeParse(await getJson(url, "OIDC discovery"));
  if (!parsed.success) throw new IsletError("backend_unavailable", `invalid OIDC discovery document at ${url}`);
  return parsed.data;
}

const TokenResponse = z.object({
  access_token: z.string(),
  id_token: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
});
type TokenResponse = z.infer<typeof TokenResponse>;

const OAuthError = z.object({ error: z.string(), error_description: z.string().optional() });

async function postForm(url: string, form: Record<string, string>): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    });
  } catch (error) {
    throw new IsletError("backend_unavailable", `cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function jwtExpiry(token: string): number | undefined {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    const exp = z.object({ exp: z.number() }).safeParse(payload);
    return exp.success ? exp.data.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export type Tokens = Pick<InstanceEntry, "token" | "refreshToken" | "expiresAt">;

/**
 * The bearer sent to the broker is the ID token when the issuer returns one (its audience is the
 * client ID, which is what the broker checks by default), else the access token.
 */
function toTokens(response: TokenResponse, now: number, previousRefresh?: string): Tokens {
  const token = response.id_token ?? response.access_token;
  const expiry = jwtExpiry(token) ?? (response.expires_in === undefined ? undefined : now + response.expires_in * 1000);
  const refreshToken = response.refresh_token ?? previousRefresh;
  return {
    token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiry === undefined ? {} : { expiresAt: new Date(expiry).toISOString() }),
  };
}

function oauthError(body: unknown, fallback: string): IsletError {
  const parsed = OAuthError.safeParse(body);
  const message = parsed.success ? `${parsed.data.error}${parsed.data.error_description ? `: ${parsed.data.error_description}` : ""}` : fallback;
  return new IsletError("unauthorized", message);
}

const DeviceAuthorization = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  verification_uri_complete: z.string().optional(),
  expires_in: z.number(),
  interval: z.number().optional(),
});
export type DeviceAuthorization = z.infer<typeof DeviceAuthorization>;

export interface DeviceLoginOptions {
  onCode(authorization: DeviceAuthorization): void;
  sleep?: (ms: number) => Promise<void>;
  scope?: string;
}

/** OAuth 2.0 device authorization grant (RFC 8628). */
export async function deviceLogin(issuer: string, clientId: string, options: DeviceLoginOptions): Promise<Tokens> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const discovery = await oidcDiscovery(issuer);
  if (!discovery.device_authorization_endpoint) {
    throw new IsletError("backend_unavailable", `OIDC issuer ${issuer} does not support the device authorization grant`);
  }
  const started = await postForm(discovery.device_authorization_endpoint, { client_id: clientId, scope: options.scope ?? "openid profile offline_access" });
  const authorization = DeviceAuthorization.safeParse(started.body);
  if (started.status !== 200 || !authorization.success) throw oauthError(started.body, `device authorization failed with HTTP ${started.status}`);
  options.onCode(authorization.data);

  let interval = (authorization.data.interval ?? 5) * 1000;
  const deadline = Date.now() + authorization.data.expires_in * 1000;
  for (;;) {
    await sleep(interval);
    const polled = await postForm(discovery.token_endpoint, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: authorization.data.device_code,
      client_id: clientId,
    });
    const tokens = TokenResponse.safeParse(polled.body);
    if (polled.status === 200 && tokens.success) return toTokens(tokens.data, Date.now());
    const error = OAuthError.safeParse(polled.body);
    const code = error.success ? error.data.error : undefined;
    if (code === "slow_down") interval += 5000;
    else if (code !== "authorization_pending") throw oauthError(polled.body, `token request failed with HTTP ${polled.status}`);
    if (Date.now() > deadline) throw new IsletError("unauthorized", "the device code expired before it was approved; run islet login again");
  }
}

/** Refresh-token grant. Keeps the old refresh token when the issuer does not rotate it. */
export async function refreshTokens(issuer: string, clientId: string, refreshToken: string): Promise<Tokens> {
  const discovery = await oidcDiscovery(issuer);
  const response = await postForm(discovery.token_endpoint, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
  const tokens = TokenResponse.safeParse(response.body);
  if (response.status !== 200 || !tokens.success) {
    const error = oauthError(response.body, `token refresh failed with HTTP ${response.status}`);
    throw new IsletError("unauthorized", `${error.message}; run islet login again`);
  }
  return toTokens(tokens.data, Date.now(), refreshToken);
}
