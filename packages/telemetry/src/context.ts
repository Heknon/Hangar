import { AsyncLocalStorage } from "node:async_hooks";
import { trace } from "@opentelemetry/api";
// redact.ts and this module import each other; both only use the other inside functions.
import { MIN_PASSED_SECRET_LENGTH, secretMatcher } from "./redact.ts";

/**
 * What every log line and span in the current call carries. Values are raw here (a user id, not its
 * pseudonym): the scrubber decides what leaves, in one place, when a line or span is written.
 */
export interface TelemetryContext {
  request_id?: string;
  env_id?: string;
  user_id?: string;
  org_id?: string;
  /** A shared provider's name, or `user:<kind>` for one a user defined (users choose those names). */
  provider?: string;
  zone_id?: string;
}

interface Store extends TelemetryContext {
  /** Secrets of this call only (a user's own credentials, an environment's resolved values): redacted while it runs, forgotten after. */
  secrets?: Set<string>;
  matcher?: RegExp | undefined;
  /** Names this call knows belong to a person (the caller's, the ones in its request): kept out of its telemetry's free text. */
  personal?: Set<string>;
  /** Names of environments in this call: matched as exact tokens of any length, so `dev` or `web` count too. */
  names?: Set<string>;
  /**
   * The matchers for `personal` and `names`, built when something is first scrubbed after a value was
   * added: a call that adds a name per row (a list of hundreds) builds them once, not once per row.
   */
  matchers?: PersonalMatchers | undefined;
}

interface PersonalMatchers {
  /** People's names, emails and the like: any case, any separator between words. */
  personal?: RegExp | undefined;
  /** Environment names: lowercase as they are, so the name `api` leaves "API error" alone. */
  names?: RegExp | undefined;
}

const storage = new AsyncLocalStorage<Store>();

const IDS = ["request_id", "env_id", "user_id", "org_id", "provider", "zone_id"] as const;

const defined = (fields: TelemetryContext): TelemetryContext =>
  Object.fromEntries(Object.entries(fields).filter(([key, value]) => (IDS as readonly string[]).includes(key) && value !== undefined && value !== "")) as TelemetryContext;

/** Run `fn` with `fields` added to the current context; the outer context is unchanged afterwards. Scoped secrets carry over. */
export function withContext<T>(fields: TelemetryContext, fn: () => T): T {
  const outer = storage.getStore();
  return storage.run(
    {
      ...outer,
      ...defined(fields),
      ...(outer?.secrets ? { secrets: new Set(outer.secrets), matcher: outer.matcher } : {}),
      ...(outer?.personal || outer?.names ? { personal: new Set(outer.personal), names: new Set(outer.names), matchers: outer.matchers } : {}),
    },
    fn,
  );
}

/** Add fields to the current context for the rest of this call (an id learnt partway, such as the user after sign-in). */
export function addContext(fields: TelemetryContext): void {
  const store = storage.getStore();
  const extra = defined(fields);
  if (store) Object.assign(store, extra);
  const span = trace.getActiveSpan();
  if (span) for (const [key, value] of Object.entries(extra)) span.setAttribute(`hangar.${key}`, value as string);
}

export function currentContext(): TelemetryContext {
  const store = storage.getStore();
  if (!store) return {};
  return Object.fromEntries(IDS.filter((key) => store[key] !== undefined).map((key) => [key, store[key]])) as TelemetryContext;
}

/** A passed secret longer than this (none is: a key, a token, a password) is matched in parts. */
export const MAX_PASSED_SECRET_LENGTH = 64 * 1024;
const SECRET_PART = 512;

/**
 * A secret as the values to match: itself, or past MAX_PASSED_SECRET_LENGTH (a request's body, say, before it is
 * refused) the SECRET_PART-long parts of its first MAX_PASSED_SECRET_LENGTH characters, so no value can grow the
 * matcher past what a regular expression holds. Any 1 KiB of those characters holds a whole part, and is redacted;
 * past them, nothing is (no secret is that long).
 */
function secretParts(value: string): string[] {
  if (value.length <= MAX_PASSED_SECRET_LENGTH) return [value];
  const parts: string[] = [];
  for (let at = 0; at < MAX_PASSED_SECRET_LENGTH; at += SECRET_PART) parts.push(value.slice(at, at + SECRET_PART));
  return parts;
}

/**
 * Secrets that belong to the current call: redacted from everything it writes, error responses included,
 * and never kept past it. Values shorter than four characters are ignored. Without a context, nothing is kept.
 */
export function addSecrets(values: Iterable<string | undefined>): void {
  const store = storage.getStore();
  if (!store) return;
  store.secrets ??= new Set();
  for (const value of values) if (value) for (const part of secretParts(value)) store.secrets.add(part);
  store.matcher = secretMatcher(store.secrets, MIN_PASSED_SECRET_LENGTH);
}

/** The matcher for the current call's secrets, if it has any. */
export function scopedSecrets(): RegExp | undefined {
  return storage.getStore()?.matcher;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Separators a name may be written with: `Ada Lovelace`, `Ada  Lovelace`, `ada-lovelace`, `Ada+Lovelace`, `ada.lovelace`, `Ada%20Lovelace`. */
const SEPARATOR = "(?:[\\s_+.-]|%20){1,3}";
/** A name as a pattern that matches it whatever separates its words. */
const namePattern = (value: string) =>
  value
    .split(/[\s_+.-]+/)
    .filter(Boolean)
    .map(escapeRegExp)
    .join(SEPARATOR);

/**
 * Names that belong to a person in the current call: the caller's id, name and email, the names in
 * its request, an environment's owner. They are scrubbed from the free text this call's telemetry
 * carries (an error that echoes them), as whole words in any case, and forgotten when the call ends.
 */
export function addPersonal(values: Iterable<string | undefined>, options: { idShaped?: boolean } = {}): void {
  const store = storage.getStore();
  if (!store) return;
  store.personal ??= new Set();
  for (const value of values) {
    // Hangar's own ids stay readable, unless the caller knows these are names that only look like one (a
    // provider or template named before such names were refused).
    if (!value || value.length < 4 || (!options.idShaped && /^(env|z|snap)-[a-z0-9]+$/.test(value))) continue;
    const kept = value.slice(0, 256);
    if (store.personal.has(kept)) continue;
    store.personal.add(kept);
    store.matchers = undefined;
  }
}

/** Public registries and the parts every public image shares: naming them is not naming anyone's image. */
const PUBLIC_IMAGE_PARTS = new Set(["docker.io", "index.docker.io", "registry-1.docker.io", "mirror.gcr.io", "ghcr.io", "quay.io", "gcr.io", "registry.k8s.io", "mcr.microsoft.com", "public.ecr.aws", "library", "latest"]);

/**
 * The image references a call carries (a spec's image), as personal data: the reference, the reference without
 * its tag or digest, the repository without its registry, its registry (with and without a port), each path
 * segment and the digest, so each is scrubbed exactly wherever it appears (a daemon's "pull access denied for
 * <repo>", a provider's echo of the request), and nothing is guessed from the shape of other text.
 */
export function addImageReferences(refs: Iterable<string | undefined>): void {
  const parts: string[] = [];
  for (const ref of refs) {
    if (!ref || ref.length > 512) continue;
    const at = ref.indexOf("@");
    const digest = at === -1 ? undefined : ref.slice(at + 1);
    const named = at === -1 ? ref : ref.slice(0, at);
    const lastSlash = named.lastIndexOf("/");
    const tagAt = named.lastIndexOf(":");
    const repo = tagAt > lastSlash ? named.slice(0, tagAt) : named;
    const segments = repo.split("/");
    // The first segment is a registry when it has a dot or a port, or is localhost (Docker's own rule).
    const registry = segments.length > 1 && /[.:]|^localhost$/.test(segments[0]!) ? segments[0]! : undefined;
    // An image at a public registry is the world's, not anyone's own.
    if (registry && PUBLIC_IMAGE_PARTS.has(registry.toLowerCase())) continue;
    const path = registry ? segments.slice(1) : segments;
    parts.push(ref, named, repo, path.join("/"), ...path, ...(digest ? [digest, digest.replace(/^sha256:/, "")] : []));
    if (registry) parts.push(registry, registry.replace(/:\d+$/, ""));
  }
  addPersonal(parts.filter((part) => part && !PUBLIC_IMAGE_PARTS.has(part.toLowerCase())));
}

/**
 * Environment names in the current call (next.md section 1). A name is a token users chose, and a valid one
 * can be as short as `ml`, so each is scrubbed wherever it stands alone, at any length: bounded by anything
 * that cannot be part of a name, so `dev` goes from "dev failed" but not from "dev-server" or "devices".
 */
export function addEnvironmentNames(values: Iterable<string | undefined>): void {
  const store = storage.getStore();
  if (!store) return;
  store.names ??= new Set();
  for (const value of values) {
    if (!value || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(value) || /^(env|snap|z)-/.test(value) || store.names.has(value)) continue;
    store.names.add(value);
    store.matchers = undefined;
  }
}

function buildMatchers(values: Set<string>, names: Set<string> = new Set()): PersonalMatchers {
  const patterns = [...new Set([...values].flatMap((value) => [namePattern(value), escapeRegExp(encodeURIComponent(value))]).filter(Boolean))].sort((a, b) => b.length - a.length);
  const exact = [...names].map(escapeRegExp).sort((a, b) => b.length - a.length);
  return {
    ...(patterns.length ? { personal: new RegExp(`(?<![A-Za-z0-9])(?:${patterns.join("|")})(?![A-Za-z0-9])`, "gi") } : {}),
    // A whole token: not part of a longer name (`dev` in `dev-server`), but `alice%2Fml` (owner/name, encoded)
    // still ends in the name `ml`.
    ...(exact.length ? { names: new RegExp(`(?:(?<=%2[Ff])|(?<![A-Za-z0-9-]))(?:${exact.join("|")})(?![A-Za-z0-9-])`, "g") } : {}),
  };
}

/** The current call's matchers, built now if a value was added since they last were. */
function matchers(store: Store | undefined): PersonalMatchers | undefined {
  if (!store || (!store.personal?.size && !store.names?.size)) return undefined;
  store.matchers ??= buildMatchers(store.personal ?? new Set(), store.names);
  return store.matchers;
}

/** The current call's scope (its secrets and names), to scrub later what it started: a span ends after its call. */
export type Scope = Readonly<object>;
export function currentScope(): Scope | undefined {
  return storage.getStore();
}

/** Run `fn` with the secrets and names of every given scope in effect (a span's start and end). */
export function withScopes<T>(scopes: readonly (Scope | undefined)[], fn: () => T): T {
  const stores = [...new Set(scopes.filter((scope) => scope !== undefined))] as Store[];
  if (stores.length <= 1) return stores[0] ? storage.run(stores[0], fn) : fn();
  const secrets = new Set(stores.flatMap((store) => [...(store.secrets ?? [])]));
  const personal = new Set(stores.flatMap((store) => [...(store.personal ?? [])]));
  const names = new Set(stores.flatMap((store) => [...(store.names ?? [])]));
  return storage.run({ ...stores[0], secrets, matcher: secretMatcher(secrets, MIN_PASSED_SECRET_LENGTH), personal, names, matchers: undefined }, fn);
}

const PLACEHOLDER = "\u0000";

/** `text` with the current call's personal values and environment names replaced by `[name]`. */
export function scrubPersonal(text: string): string {
  const found = matchers(storage.getStore());
  if (!found) return text;
  // A placeholder no pattern can match while both passes run: a value that is itself `name` must not find
  // the first pass's `[name]`.
  let out = text;
  if (found.personal) out = out.replace(found.personal, PLACEHOLDER);
  if (found.names) out = out.replace(found.names, PLACEHOLDER);
  return out.replaceAll(PLACEHOLDER, "[name]");
}
