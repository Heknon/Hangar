import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";

/**
 * What may leave the process. Two levels, both decided here and nowhere else:
 *
 * - `redactSecrets`: no secret leaves anywhere (API responses, error bodies, diagnostics, telemetry).
 * - `scrubText` / `scrubFields`: what may leave to telemetry (logs, span attributes, OTLP). On top of
 *   secrets it removes personal data: emails, names, usernames and LDAP DNs, IP addresses (hashed with a
 *   key that rotates daily), repository URLs, home directories, and any value registered as personal.
 *   User and org ids become keyed pseudonyms, so one user's requests still correlate.
 *
 * Later phases add patterns here; nothing should write telemetry around these functions.
 */

export const REDACTED = "[redacted]";
export const REMOVED = "[removed]";

/** A set that forgets its oldest entries past `limit`, so registering values per request cannot grow without bound. */
class Recent {
  readonly #values = new Set<string>();
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  add(value: string): void {
    this.#values.delete(value);
    this.#values.add(value);
    if (this.#values.size > this.limit) this.#values.delete(this.#values.values().next().value!);
  }
  clear(): void {
    this.#values.clear();
  }
  /** Longest first, so a value containing another is replaced whole. */
  sorted(): string[] {
    return [...this.#values].sort((a, b) => b.length - a.length);
  }
  get size(): number {
    return this.#values.size;
  }
}

const secrets = new Recent(10_000);
const personal = new Recent(10_000);

/** A secret value (a resolved secret, a minted token) that must never leave, wherever it turns up. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 4) secrets.add(value);
}

/** A value that identifies a person (a username, a display name, a name they chose); telemetry never carries it. */
export function registerPersonal(value: string | undefined): void {
  if (value && value.length >= 3 && !/^(env|z)-[a-z0-9]+$/.test(value)) personal.add(value);
}

/** Forget every registered value (tests). */
export function forgetRegistered(): void {
  secrets.clear();
  personal.clear();
}

const TOKEN_PATTERNS: RegExp[] = [
  // PEM private keys (service account JSON, SSH keys).
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  // JWTs: gateway tokens, OIDC tokens, assertions.
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
  // Hangar's own tokens: environment credentials, sessions, personal API tokens.
  /\bhg[vsr]_[A-Za-z0-9_-]{6,}/g,
  // Forges.
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gl(?:pat|oas|rt|dt|ptt|cbt|imt|agent|ft)-[A-Za-z0-9_-]{16,})/g,
  // Cloud: AWS access key ids, Google API keys and OAuth access tokens, DigitalOcean, Fly.io, Azure SAS signatures.
  /\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bya29\.[0-9A-Za-z_-]{20,}/g,
  /\bdo[opr]_v1_[a-f0-9]{32,}/g,
  /\bfo1_[A-Za-z0-9_-]{20,}/g,
  /\bFlyV1 [A-Za-z0-9_,=+/-]{20,}/g,
  // Payment providers: Stripe and Paddle keys, webhook secrets.
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bwhsec_[A-Za-z0-9]{10,}/g,
  /\bpdl_(?:live|sdbx)_[A-Za-z0-9_]{10,}/g,
  // LLM and chat keys.
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
];

/** `Authorization: Bearer x`, `Basic x`, `token x`: the scheme stays so the message still reads. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token|Negotiate)(\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
/** `user:password@` in URLs. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@'"]+):([^/\s@'"]+)@/gi;
/** Secret-looking key=value and "key": "value" pairs, in query strings, connection strings, JSON and env dumps. */
const KEY_VALUE =
  /((?:^|[\s?&;,{("'])(?:[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credential|signature|AccountKey|SharedAccessSignature|SharedAccessKey|X-Amz-Credential|X-Amz-Signature|X-Amz-Security-Token)|sig|key)["']?\s*(?:=|:\s*["']))([^\s&;,"'})]+)/gi;

function replaceKnown(text: string, values: readonly string[], replacement: string, wordBoundary: boolean): string {
  let out = text;
  for (const value of values) {
    if (!out.includes(value)) continue;
    if (!wordBoundary) {
      out = out.split(value).join(replacement);
      continue;
    }
    let result = "";
    let from = 0;
    for (let at = out.indexOf(value); at !== -1; at = out.indexOf(value, at + value.length)) {
      const before = out[at - 1];
      const after = out[at + value.length];
      if ((before && /[A-Za-z0-9]/.test(before)) || (after && /[A-Za-z0-9]/.test(after))) continue;
      result += out.slice(from, at) + replacement;
      from = at + value.length;
    }
    out = result + out.slice(from);
  }
  return out;
}

/** Remove secrets: token shapes, credentials in URLs and key=value pairs, registered values and `extra`. */
export function redactSecrets(text: string, extra: readonly string[] = []): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, (match) => (/^hg[vsr]_/.test(match) ? `${match.slice(0, 4)}${REDACTED}` : REDACTED));
  out = out.replace(AUTH_SCHEME, (_, scheme: string, space: string) => `${scheme}${space}${REDACTED}`);
  out = out.replace(URL_USERINFO, (_, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`);
  out = out.replace(KEY_VALUE, (_, key: string) => `${key}${REDACTED}`);
  return replaceKnown(out, [...extra.filter((value) => value.length >= 4), ...secrets.sorted()].sort((a, b) => b.length - a.length), REDACTED, false);
}

// Telemetry keys: one deployment key for pseudonyms, and a daily key derived from it for IP addresses.

let baseKey: Buffer = randomBytes(32);

/** The deployment's telemetry key (`telemetry.hashKey`, or one derived from the encryption key). Never logged. */
export function setTelemetryKey(key: Buffer | string): void {
  baseKey = typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
}

/** The telemetry key a deployment gets from its encryption key when `telemetry.hashKey` is unset. */
export function deriveTelemetryKey(encryptionKey: Buffer): Buffer {
  return createHmac("sha256", encryptionKey).update("hangar telemetry pseudonyms v1").digest();
}

const hmac16 = (key: Buffer, value: string) => createHmac("sha256", key).update(value).digest("hex").slice(0, 16);

/** A user or org id as telemetry carries it: the same id always gives the same value, and the id cannot be read back without the key. */
export function pseudonym(id: string): string {
  return hmac16(baseKey, `id\0${id}`);
}

/** An IP address as telemetry carries it: stable within a UTC day, unlinkable across days. */
export function hashIp(address: string, at: Date = new Date()): string {
  const day = at.toISOString().slice(0, 10);
  const dailyKey = createHmac("sha256", baseKey).update(`ip\0${day}`).digest();
  const normalized = address.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  return hmac16(dailyKey, normalized);
}

const LDAP_DN = /\b(?:uid|cn|ou|dc|o|l|st|c|mail|sn|givenName)=[^,;\s"'()]+(?:\s*,\s*(?:uid|cn|ou|dc|o|l|st|c|mail|sn|givenName)=[^,;\s"'()]+)*/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** URLs keep scheme and host (hashed when it is an address); the path, which names users, orgs and repositories, goes. */
const URL_WITH_PATH = /\b((?:https?|wss?|ssh|git|ftp|s3):\/\/)([^\s/?#'"<>]+)([/?#][^\s'"<>]*)?/gi;
/** scp-style git remotes: `git@host:org/repo.git`. */
const SCP_REMOTE = /\b([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,}|[A-Za-z0-9-]+):(?!\/\/)[^\s'"]+/g;
const HOME_PATH = /(\/(?:home|Users))\/[^/\s'":]+/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_CANDIDATE = /(?<![A-Za-z0-9:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?:%[A-Za-z0-9]+)?(?![A-Za-z0-9:])/g;

const ipToken = (address: string) => `ip:${hashIp(address)}`;

function scrubHost(host: string): string {
  const bare = host.replace(/^\[|\]$/g, "").replace(/:\d+$/, "");
  if (isIP(bare) || isIP(host.replace(/^\[|\]$/g, ""))) return host.replace(bare, ipToken(bare));
  return host;
}

/** Telemetry's view of a text: secrets and personal data removed. Error messages that echo user input go through here too. */
export function scrubText(text: string, extra: readonly string[] = []): string {
  let out = redactSecrets(text, extra);
  out = out.replace(LDAP_DN, "[dn]");
  out = out.replace(URL_WITH_PATH, (_, scheme: string, host: string, path: string | undefined) => {
    const at = host.lastIndexOf("@");
    const hostOnly = at === -1 ? host : host.slice(at + 1);
    return `${scheme}${scrubHost(hostOnly)}${path && path !== "/" ? "/[path]" : (path ?? "")}`;
  });
  out = out.replace(SCP_REMOTE, (_, _user: string, host: string) => `${host}:[path]`);
  out = out.replace(EMAIL, "[email]");
  out = out.replace(HOME_PATH, "$1/~");
  out = out.replace(IPV4, (match) => (isIP(match) ? ipToken(match) : match));
  out = out.replace(IPV6_CANDIDATE, (match) => (isIP(match.replace(/%.*$/, "")) ? ipToken(match.replace(/%.*$/, "")) : match));
  return replaceKnown(out, personal.sorted(), "[name]", true);
}

/** How a field's key decides what happens to its value on the way into telemetry. */
type KeyRule = "pseudonym" | "ip" | "remove" | "secret" | "scrub";

const PSEUDONYM_KEYS = new Set(["userid", "orgid", "user", "owner", "actor", "org", "enduserid", "principal", "deletedby", "approver"]);
const IP_KEYS = new Set(["ip", "clientip", "clientaddress", "remoteaddr", "remoteaddress", "sourceaddress", "peeraddress", "networkpeeraddress", "xforwardedfor", "forwardedfor"]);
const REMOVE_KEYS = new Set([
  "email", "mail", "name", "displayname", "username", "login", "account", "dn", "binddn", "subject", "sub",
  "useragent", "useragentoriginal", "repo", "repourl", "repository", "template", "templatename", "envname",
  "argv", "args", "command", "cmd", "env", "output", "stdout", "stderr", "author", "authorname", "authoremail",
  "committer", "label", "labels", "query", "body", "urlfull", "urlpath", "urlquery", "httptarget", "httpurl",
]);
const SECRET_SUFFIXES = [
  "secret", "secrets", "password", "passwd", "token", "tokens", "apikey", "privatekey", "clientsecret", "authorization",
  "cookie", "setcookie", "credential", "credentials", "accesskey", "accesskeyid", "secretaccesskey", "sessiontoken", "assertion", "bearer",
];

function ruleFor(key: string): KeyRule {
  const normalized = key.toLowerCase().replace(/^hangar[._]/, "").replace(/[^a-z0-9]/g, "");
  if (PSEUDONYM_KEYS.has(normalized)) return "pseudonym";
  if (IP_KEYS.has(normalized)) return "ip";
  if (SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return "secret";
  if (REMOVE_KEYS.has(normalized)) return "remove";
  return "scrub";
}

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return scrubText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return REMOVED;
  if (value instanceof Error) return scrubText(value.message);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrubValue(item, depth + 1));
  return scrubFields(value as Record<string, unknown>, depth + 1);
}

/**
 * Telemetry's view of structured fields (log fields, span attributes): user and org ids become
 * pseudonyms, addresses are hashed, names and command details are removed, secret-named fields are
 * redacted, and every other string is scrubbed.
 */
export function scrubFields(fields: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const plain = typeof value === "boolean" || typeof value === "number";
    switch (ruleFor(key)) {
      case "secret":
        out[key] = typeof value === "boolean" ? value : REDACTED;
        break;
      case "remove":
        out[key] = plain ? value : REMOVED;
        break;
      case "pseudonym":
        out[key] = Array.isArray(value) ? value.map((item) => pseudonym(String(item))) : pseudonym(String(value));
        break;
      case "ip":
        out[key] = String(value).split(",").map((part) => (isIP(part.trim()) ? hashIp(part.trim()) : REMOVED)).join(",");
        break;
      default:
        out[key] = scrubValue(value, depth);
    }
  }
  return out;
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
