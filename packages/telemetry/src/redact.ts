import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { scopedSecrets, scrubPersonal } from "./context.ts";
import { telemetryKey } from "./key.ts";

/**
 * What may leave the process. Two levels, both decided here and nowhere else:
 *
 * - `redactSecrets`: no secret leaves anywhere (API responses, error bodies, diagnostics, telemetry).
 *   Secrets are known by shape (token formats, credentials in URLs and `key=value` pairs), by
 *   configuration (`registerSecret`, permanent: the encryption key, the gateway secret, …) and by
 *   scope (`addSecrets`: a request's or an operation's own values, gone when it ends).
 * - `telemetryFields` and `scrubText`: what may leave to telemetry (logs, span attributes, OTLP).
 *   Personal data is kept out by construction: only allow-listed fields leave, user and org ids as
 *   keyed pseudonyms and client addresses as hashes; the one free-text field, `error`, is truncated and
 *   scrubbed of secrets, emails, LDAP DNs, addresses, URL and repository paths and home directories.
 *
 * Later phases add patterns and fields here; nothing writes telemetry around these functions.
 */

export const REDACTED = "[redacted]";
/**
 * Telemetry text past this many characters is cut before any pattern runs, so no input can make
 * scrubbing slow. Field limits stay well below it: text is redacted first and only then cut to its
 * field's limit, so a cut never leaves part of a secret behind.
 */
export const SCRUB_LIMIT = 4096;
/** The most of an error message telemetry carries. */
export const ERROR_LIMIT = 2048;
/** Configured secret values shorter than this are ignored: a short value would mangle ordinary text. */
export const MIN_SECRET_LENGTH = 8;
/** Secrets passed for one text or one call (an environment's values, a report's inputs) count from this length. */
export const MIN_PASSED_SECRET_LENGTH = 4;

const cap = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text);
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The head of telemetry text that patterns run on: at most SCRUB_LIMIT characters, and when the text
 * was longer, without its last (possibly cut) word, so half a token cannot slip past its pattern.
 */
function scrubWindow(text: string): string {
  return text.length > SCRUB_LIMIT ? `${text.slice(0, SCRUB_LIMIT).replace(/\S{1,4096}$/, "")}…[truncated]` : text;
}

/** A value as it may also appear: URL-encoded, escaped inside a JSON string, base64 or hex encoded. */
function forms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), bytes.toString("hex")])];
}

/** One case-insensitive alternation over every form of the values, longest first; undefined when there are none. */
export function secretMatcher(values: Iterable<string>, minLength = MIN_SECRET_LENGTH): RegExp | undefined {
  const all = [...new Set([...values].filter((value) => value.length >= minLength).flatMap(forms))].sort((a, b) => b.length - a.length);
  return all.length ? new RegExp(all.map(escapeRegExp).join("|"), "gi") : undefined;
}

// Configured secrets: permanent for the process, never evicted. The matcher is compiled once per change.
const configured = new Set<string>();
let configuredMatcher: RegExp | undefined;

/** A secret the deployment's configuration holds (the encryption key, the gateway secret, LDAP, OAuth or S3 credentials). */
export function registerSecret(value: string | undefined): void {
  if (!value || value.length < MIN_SECRET_LENGTH || configured.has(value)) return;
  configured.add(value);
  configuredMatcher = secretMatcher(configured);
}

/** Forget every configured secret (tests only). */
export function forgetSecrets(): void {
  configured.clear();
  configuredMatcher = undefined;
}

/**
 * Islet's token prefixes, one letter per kind: `islv_` environment credentials, `isls_` CLI sessions, `islc_` console
 * sessions, `islr_` personal API tokens, `isli_` invites, `islw_` registered gateways, `isll_` preview share links,
 * `islo_` a local server's own admin token (`islet server start --local`). Redacted with the prefix kept, so a log
 * still says which kind of token was there.
 */
export const ISLET_TOKEN_KINDS = { islv_: "environment credential", isls_: "CLI session", islc_: "console session", islr_: "personal API token", isli_: "invite", islw_: "registered gateway", isll_: "preview share link", islo_: "local server token", isle_: "agent enrollment token", isla_: "agent credential" } as const;
const ISLET_TOKEN = /\bisl[vscriwloea]_[A-Za-z0-9_-]{6,256}/g;

const TOKEN_PATTERNS: RegExp[] = [
  // PEM and PGP private keys (service account JSON, SSH keys, signing keys).
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,8192}?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // JWTs: gateway tokens, OIDC tokens, assertions.
  /\beyJ[A-Za-z0-9_-]{5,2048}\.[A-Za-z0-9_-]{5,4096}\.[A-Za-z0-9_-]{0,2048}/g,
  // Islet's own tokens (docs/architecture.md, "Token prefixes"): `isl`, one letter for the kind, `_`.
  ISLET_TOKEN,
  // Forges.
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|gl(?:pat|oas|rt|dt|ptt|cbt|imt|agent|ft)-[A-Za-z0-9_-]{16,255})/g,
  // Cloud: AWS access key ids, Google API keys and OAuth access tokens, DigitalOcean, Fly.io.
  /\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bya29\.[0-9A-Za-z_-]{20,2048}/g,
  /\bdo[opr]_v1_[a-f0-9]{32,128}/g,
  /\bfo1_[A-Za-z0-9_-]{20,256}/g,
  /\bFlyV1 [A-Za-z0-9_,=+/-]{20,4096}/g,
  // Payment providers: Stripe and Paddle keys, webhook secrets.
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,256}/g,
  /\bwhsec_[A-Za-z0-9]{10,256}/g,
  /\bpdl_(?:live|sdbx)_[A-Za-z0-9_]{10,256}/g,
  // LLM and chat keys.
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,512}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,256}/g,
];

/** `Bearer x`, `Basic x`, `Token x`, `Negotiate x`, only when x looks like a token, so "Token refreshed" survives. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token|Negotiate)(\s{1,8})([A-Za-z0-9._~+/=-]{16,4096})/gi;
const looksLikeToken = (value: string) => /[0-9._~+/=-]/.test(value);
/** Cookie headers carry sessions whatever their names. */
const COOKIE = /\b(Set-Cookie|Cookie)(\s{0,8}:\s{0,8})[^\r\n]{1,4096}/gi;
/** Credential headers by name. */
const HEADER = /\b(X-Api-Key|Api-Key|X-Auth-Token|X-Islet-Token|X-Islet-Assertion|Proxy-Authorization)(\s{0,8}:\s{0,8})[^\r\n]{1,4096}/gi;
/** `user:password@` in URLs. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s:@'"]{1,256}):([^/\s@'"]{1,512})@/gi;
/** Credential query parameters, whatever their value looks like (OAuth codes, signatures, tokens). */
const QUERY = /([?&](?:code|state|token|access_token|refresh_token|id_token|client_secret|islet_token|islet_link|password|sig|signature|key|api_key|apikey|X-Amz-[A-Za-z-]{1,40})=)([^&\s#"'<>]{1,4096})/gi;
const SECRET_WORDS = "password|passwd|passphrase|pass|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|signature|accountkey|sharedaccesskey|sharedaccesssignature|session[_-]?token";
/** `password=x`, `"password": "x"`, `{\"password\":\"x\"}`, `aws_secret_access_key = x`, `PASS=x`: a value of 8 or more characters. */
const KEY_VALUE = new RegExp(`((?<![A-Za-z0-9])[A-Za-z0-9_-]{0,40}?(?:${SECRET_WORDS})\\\\?["']?\\s{0,4}[=:]\\s{0,4}\\\\?["']?)([^\\s&;,"'})\\\\]{8,4096})`, "gi");
/** `--password x`, `--token=x`. */
const FLAG = /(--?(?:password|passwd|pass|pwd|passphrase|token|secret|api-key|apikey|client-secret)(?:=|\s{1,4}))([^\s"']{3,4096})/gi;

/**
 * Remove secrets: token shapes, credentials in URLs, headers, flags and key=value pairs, and known
 * values (configured ones, the current call's, and `extra`). Text of any length: every pattern is
 * bounded, and nothing is cut, so reports and error messages stay whole.
 */
export function redactSecrets(text: string, extra: readonly string[] = []): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, (match) => (/^isl[a-z]_/.test(match) ? `${match.slice(0, 5)}${REDACTED}` : REDACTED));
  out = out.replace(AUTH_SCHEME, (match, scheme: string, space: string, value: string) => (looksLikeToken(value) ? `${scheme}${space}${REDACTED}` : match));
  out = out.replace(COOKIE, (_, name: string, sep: string) => `${name}${sep}${REDACTED}`);
  out = out.replace(HEADER, (_, name: string, sep: string) => `${name}${sep}${REDACTED}`);
  out = out.replace(URL_USERINFO, (_, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`);
  out = out.replace(QUERY, (_, key: string) => `${key}${REDACTED}`);
  out = out.replace(KEY_VALUE, (_, key: string) => `${key}${REDACTED}`);
  out = out.replace(FLAG, (_, flag: string) => `${flag}${REDACTED}`);
  for (const matcher of [configuredMatcher, scopedSecrets(), secretMatcher(extra, MIN_PASSED_SECRET_LENGTH)]) if (matcher) out = out.replace(matcher, REDACTED);
  return out;
}

/** `redactSecrets` for text that leaves as telemetry: on at most SCRUB_LIMIT characters, then cut to `limit`. */
export function redactForTelemetry(text: string, limit: number): string {
  return cap(redactSecrets(scrubWindow(text)), limit);
}

// ---- Telemetry keys: one deployment key for pseudonyms; a random key per UTC day for addresses ----

export { setTelemetryKey, telemetryKey, telemetryKeyConfigured } from "./key.ts";

/** The telemetry key a deployment gets from its encryption key when `telemetry.hashKey` is unset. */
export function deriveTelemetryKey(encryptionKey: Buffer): Buffer {
  return createHmac("sha256", encryptionKey).update("islet telemetry pseudonyms v1").digest();
}

const hmac16 = (key: Buffer, value: string) => createHmac("sha256", key).update(value).digest("hex").slice(0, 16);

/** A user or org id as telemetry carries it: the same id always gives the same value, and the id cannot be read back without the key. */
export function pseudonym(id: string): string {
  return hmac16(telemetryKey(), `id\0${id}`);
}

// The address key is random, held in memory for one UTC day and then discarded: nobody, the operator
// included, can recompute an earlier day's hashes. Hashes correlate within one process and one day.
let dailyKey: { day: string; key: Buffer } | undefined;

/** An IP address as telemetry carries it: stable within a UTC day (in this process), unlinkable across days. */
export function hashIp(address: string, at: Date = new Date()): string {
  const day = at.toISOString().slice(0, 10);
  if (dailyKey?.day !== day) dailyKey = { day, key: randomBytes(32) };
  const normalized = address.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  return hmac16(dailyKey.key, normalized);
}

// ---- Personal data in free text ----

const URL_WITH_PATH = /\b((?:https?|wss?|ssh|git|ftp|s3):\/\/)([^\s/?#'"<>]{1,320})([/?#][^\s'"<>]{0,4096})?/gi;
/** scp-style remotes, with or without a user: `git@host:org/repo.git`, `host.tld:org/repo`. */
const SCP_REMOTE = /(?<![\w./:@-])(?:[\w.-]{1,64}@)?([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}):(?!\/\/)(?!\d{1,5}(?![\w.~/-]))(?:[\w.~-]{1,100}\/[\w.~/-]{0,256}|[\w.~-]{1,100}\.git)/g;
/** Go-module style `github.com/ada/engine`: a host with a public suffix, then a path. */
const MODULE_PATH = /(?<![\w./@:-])([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,4}\.(?:com|org|net|io|dev|app|cloud|co|ai|sh|me|xyz|edu|gov|[a-z]{2}))\/[\w.~-]{1,100}(?:\/[\w.~/-]{0,256})?/gi;
/** Emails, also quoted (`"ada"@x`), percent-encoded (`ada%40x.org`) and on a host without a dot (`ada@localhost`); not `image@sha256:`. */
const EMAIL = /(?<![\w.%+-])(?:"[^"\s]{1,64}"|[\w.%+-]{1,64})(?:@|%40)(?!sha(?:256|384|512):)[A-Za-z][A-Za-z0-9-]{0,62}(?:\.[A-Za-z0-9-]{1,63}){0,8}(?![\w-])/gi;
/** An LDAP DN, with spaces around `=` and escaped commas (`cn=Lovelace\, Ada`). */
const DN_PART = "(?:uid|cn|ou|dc|o|l|st|c|mail|sn|givenName)\\s{0,4}=\\s{0,4}(?:\\\\.|[^,;\"'()|<>\\\\\\n]){1,64}";
const LDAP_DN = new RegExp(`\\b${DN_PART}(?:\\s{0,4},\\s{0,4}${DN_PART}){0,16}`, "gi");
/** The values in a Postgres constraint message: `Key (owner, name)=(ada, thesis)`. */
const PG_KEY = /\bKey \(([^()]{1,200})\)=\((?:[^()]|\([^()]{0,100}\)){0,400}\)/g;
/** The row in a Postgres constraint message: `Failing row contains (…)`. */
const PG_ROW = /\bFailing row contains \((?:[^()]|\([^()]{0,100}\)){0,2000}\)/g;
/** A user named in a message: `User "ada"`, `user 'ada'`, `user=ada`, `for user ada`. */
const USER_NAMED = /\b(user(?:name)?|login|owner|account)(\s{0,4}[=:]\s{0,4}|\s{1,4})(?:"[^"\n]{1,64}"|'[^'\n]{1,64}'|(?!(?:is|has|was|does|did|not|the|a|an|and|or|of|to|in|for|with|without|may|must|can|cannot|could|should|would|will|data|id|ids|token|tokens|provider|providers|scoped|defined|session|sessions|account|accounts|name|names|request|requests|interface|agent)\b)[A-Za-z_][\w.@-]{1,63})/gi;
/** User-Agent strings: `Mozilla/5.0 (…) …`, `curl/8.0`, `Name/1.2 (comment)`. */
const USER_AGENT = /\b(?:Mozilla\/\d[^\n"']{0,300}|[A-Za-z][\w.-]{1,40}\/\d+(?:\.\d+){0,4}\s{0,2}\([^()\n]{1,200}\)[^\n"']{0,200})/g;
/** A repository checked out into the workspace: `/workspaces/<repo>`. */
const WORKSPACE = /(\/workspaces)\/[^/\s'":]{1,128}/g;
/** Repositories and data served from /srv: `/srv/git/<org>/<repo>`. */
const SRV_PATH = /(\/srv)\/[^\s'":]{1,512}/g;
const HOME = /(\/(?:home|Users))\/[^/\s'":]{1,64}/g;
const WINDOWS_HOME = /\b([A-Za-z]:\\{1,2}Users)\\{1,2}[^\\\s'":]{1,64}/gi;
const TILDE_HOME = /(?<![\w/~])~[a-z_][\w.-]{0,31}(?=\/|\b)/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6_CANDIDATE = /(?<![\w:])[0-9A-Fa-f:]{2,39}(?:%\w{1,16})?(?![\w:])/g;

const ipToken = (address: string) => `ip:${hashIp(address)}`;

function scrubHost(host: string): string {
  const at = host.lastIndexOf("@");
  const bare = at === -1 ? host : host.slice(at + 1);
  const name = bare.replace(/^\[([^\]]+)\].*$/, "$1").replace(/:\d+$/, "");
  return isIP(name) ? bare.replace(name, ipToken(name)) : bare;
}

/**
 * Free text as telemetry may carry it (the `error` field, span status messages): truncated, secrets
 * redacted, and emails, LDAP DNs, addresses, URL and repository paths and home directories removed.
 */
export function scrubText(text: string, limit = ERROR_LIMIT, options: { personal?: boolean } = {}): string {
  let out = redactSecrets(scrubWindow(text));
  out = out.replace(URL_WITH_PATH, (_, scheme: string, host: string, path: string | undefined) => `${scheme}${scrubHost(host)}${path && path !== "/" ? "/[path]" : (path ?? "")}`);
  out = out.replace(SCP_REMOTE, (_, host: string) => `${host}:[path]`);
  out = out.replace(MODULE_PATH, (_, host: string) => `${host}/[path]`);
  out = out.replace(USER_AGENT, "[user-agent]");
  out = out.replace(HOME, "$1/~");
  out = out.replace(WORKSPACE, "$1/[repo]");
  out = out.replace(SRV_PATH, "$1/[path]");
  out = out.replace(PG_KEY, (_, columns: string) => `Key (${columns})=([values])`);
  out = out.replace(PG_ROW, "Failing row contains ([values])");
  out = out.replace(WINDOWS_HOME, "$1\\~");
  out = out.replace(TILDE_HOME, "~");
  out = out.replace(EMAIL, "[email]");
  out = out.replace(LDAP_DN, "[dn]");
  out = out.replace(USER_NAMED, (_, word: string, sep: string) => `${word}${sep}[name]`);
  out = out.replace(IPV4, (match) => (isIP(match) ? ipToken(match) : match));
  out = out.replace(IPV6_CANDIDATE, (match) => {
    const address = match.replace(/%.*$/, "");
    return (address.match(/:/g)?.length ?? 0) >= 2 && isIP(address) === 6 ? ipToken(address) : match;
  });
  if (options.personal !== false) out = scrubPersonal(out);
  return cap(out, limit);
}

/** Home directories replaced (`/home/~`), for text that is not telemetry but is collected (the bootstrap's stdout). */
export function scrubHomes(text: string): string {
  return text.replace(HOME, "$1/~").replace(WINDOWS_HOME, "$1\\~").replace(TILDE_HOME, "~");
}

// ---- Structured values ----

/** Any value as bounded text: binary data by size only, collections and URLs spelled out, BigInt as digits. */
export function safeString(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return String(value);
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Error) return value.message;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `[binary ${(value as ArrayBufferView).byteLength} bytes]`;
  if (value instanceof ArrayBuffer) return `[binary ${value.byteLength} bytes]`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (value instanceof URL) return value.href;
  if (depth > 3) return "[…]";
  if (value instanceof Map) return `{${[...value].slice(0, 20).map(([k, v]) => `${safeString(k, depth + 1)}: ${safeString(v, depth + 1)}`).join(", ")}}`;
  if (value instanceof Set || Array.isArray(value)) return `[${[...(value as Iterable<unknown>)].slice(0, 20).map((v) => safeString(v, depth + 1)).join(", ")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.address === "string" && typeof record.port === "number") return `${record.address}:${record.port}`;
    return `{${Object.entries(record).slice(0, 20).map(([k, v]) => `${k}: ${safeString(v, depth + 1)}`).join(", ")}}`;
  }
  return typeof value;
}

/** A value of any type as JSON-safe output with secrets redacted: what the secrets-only logger writes. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.map((item) => redactSecrets(item));
  return redactSecrets(safeString(value));
}

/** How an allow-listed field's value leaves. */
type Rule = "id" | "ids" | "pseudonym" | "hash" | "ip" | "label" | "labels" | "route" | "method" | "number" | "boolean" | "operational" | "error" | "sql";

/**
 * The only fields that leave in telemetry. Everything else is dropped: a field nobody listed here
 * cannot carry a name, a path or a command's output by accident.
 */
export const TELEMETRY_FIELDS: Readonly<Record<string, Rule>> = {
  // Opaque ids.
  request_id: "id", env_id: "id", zone_id: "id", gateway_id: "id", trace_id: "id", span_id: "id", zone_ids: "ids", snapshot_ids: "ids", agent_id: "id", call_id: "id",
  // Pseudonyms and hashed addresses.
  user_id: "pseudonym", org_id: "pseudonym", client_ip: "ip",
  // Values from a user's spec or request, as a keyed hash: equal values correlate, nothing can be read back.
  image_hash: "hash",
  // Bounded labels: a word of code-chosen text, no spaces, or `other`.
  provider: "label", route: "route", method: "method", status_class: "label", code: "label", error_code: "label", reason: "label",
  step: "label", job: "label", state: "label", verb: "label", kind: "label", outcome: "label", action: "label", result: "label", signal: "label",
  runtime: "label", decision: "label", check: "label", transport: "label", source: "label", runtimes: "labels", hosts: "labels", failed_checks: "labels",
  // Quantities.
  status: "number", duration_ms: "number", count: "number", bytes: "number", size: "number", timeout_ms: "number", attempt: "number", port: "number",
  artifactory: "boolean", sampled: "boolean",
  // Operational values from the operator's configuration only (listen URLs, configured hosts and forges, setting names): kept as
  // written, secrets redacted. Anything derived from a user's spec or request (an image, a build context, a repository) is not one.
  url: "operational", address: "operational", host: "operational", forge: "operational", setting: "operational",
  // The one free-text field.
  error: "error",
  // OpenTelemetry attribute names.
  "http.request.method": "method", "http.route": "route", "http.response.status_code": "number", "error.type": "label",
  "db.system.name": "label", "db.operation.name": "label", "db.query.text": "sql",
  "islet.verb": "label", "islet.provider": "label", "islet.provider.transport": "label", "islet.gateway.kind": "label", "islet.runtime": "label",
  "islet.step": "label", "islet.snapshot.reason": "label", "islet.snapshot.bytes": "number",
  "islet.env_id": "id", "islet.zone_id": "id", "islet.request_id": "id", "islet.user_id": "pseudonym", "islet.org_id": "pseudonym", "islet.provider_kind": "label",
};

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A label: one word of code-chosen text (`invalid_spec`, `user:kubernetes`, `bootstrap`), never a sentence. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,47}$/;
/** A route template: `/v1/environments/{id}:pause`, or `ui`, `unmatched`. */
const ROUTE = /^(?:ui|unmatched|(?:\/[A-Za-z0-9_.:{}-]{1,48}){1,10})$/;
export const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);

function apply(rule: Rule, value: unknown): unknown {
  switch (rule) {
    case "id":
      return typeof value === "string" && ID.test(value) ? value : "[invalid id]";
    case "ids":
      return (Array.isArray(value) ? value : [value]).slice(0, 50).map((item) => (typeof item === "string" && ID.test(item) ? item : "[invalid id]"));
    case "pseudonym":
      return pseudonym(String(value));
    case "hash":
      return hmac16(telemetryKey(), `value\0${safeString(value)}`);
    case "route":
      return typeof value === "string" && ROUTE.test(value) ? value : "other";
    case "method":
      return typeof value === "string" && HTTP_METHODS.has(value) ? value : "OTHER";
    case "ip":
      return isIP(String(value).trim()) ? hashIp(String(value)) : "[invalid address]";
    case "label":
      return typeof value === "string" && LABEL.test(value) && !isIP(value) ? value : typeof value === "number" ? value : "other";
    case "labels":
      return (Array.isArray(value) ? value : [value]).slice(0, 50).map((item) => apply("label", item));
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : typeof value === "bigint" ? Number(value) : undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "operational":
      return redactForTelemetry(safeString(value), 512);
    case "sql":
      return redactForTelemetry(safeString(value), ERROR_LIMIT);
    case "error":
      return scrubText(safeString(value));
  }
}

/** Telemetry's view of structured fields: the allow-listed ones, each by its rule, and the names of the rest. */
export function telemetryFields(fields: Record<string, unknown>): { kept: Record<string, unknown>; dropped: string[] } {
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const rule = TELEMETRY_FIELDS[key];
    if (!rule) {
      dropped.push(key);
      continue;
    }
    const out = apply(rule, value);
    if (out !== undefined) kept[key] = out;
  }
  return { kept, dropped };
}

/** Metric labels: only these keys, and only short, bounded values. Never ids, names or addresses. */
const METRIC_LABEL_KEYS = new Set([
  "route", "method", "status_class", "code", "provider", "state", "verb", "step", "result", "kind",
  "action", "problem", "direction", "decision", "outcome", "start", "check", "reason", "transport", "service",
]);

export function metricLabels(labels: Record<string, string | number | boolean | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    if (value === undefined || !METRIC_LABEL_KEYS.has(key)) continue;
    const text = String(value);
    out[key] = /^[A-Za-z0-9_.:/{}-]{1,80}$/.test(text) && !isIP(text) && !text.includes("@") ? text : "other";
  }
  return out;
}
