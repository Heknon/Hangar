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
  personalMatcher?: RegExp | undefined;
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
      ...(outer?.personal || outer?.names ? { personal: new Set(outer.personal), names: new Set(outer.names), personalMatcher: outer.personalMatcher } : {}),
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

/**
 * Secrets that belong to the current call: redacted from everything it writes, error responses included,
 * and never kept past it. Values shorter than four characters are ignored. Without a context, nothing is kept.
 */
export function addSecrets(values: Iterable<string | undefined>): void {
  const store = storage.getStore();
  if (!store) return;
  store.secrets ??= new Set();
  for (const value of values) if (value) store.secrets.add(value);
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
export function addPersonal(values: Iterable<string | undefined>): void {
  const store = storage.getStore();
  if (!store) return;
  store.personal ??= new Set();
  for (const value of values) if (value && value.length >= 4 && !/^(env|z|snap)-[a-z0-9]+$/.test(value)) store.personal.add(value.slice(0, 256));
  store.personalMatcher = personalMatcher(store.personal, store.names);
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
  for (const value of values) if (value && /^[a-z0-9][a-z0-9-]{0,38}$/.test(value)) store.names.add(value);
  store.personalMatcher = personalMatcher(store.personal ?? new Set(), store.names);
}

function personalMatcher(values: Set<string>, names: Set<string> = new Set()): RegExp | undefined {
  const patterns = [...new Set([...values].flatMap((value) => [namePattern(value), escapeRegExp(encodeURIComponent(value))]).filter(Boolean))].sort((a, b) => b.length - a.length);
  const exact = [...names].map(escapeRegExp).sort((a, b) => b.length - a.length);
  const parts = [
    ...(patterns.length ? [`(?<![A-Za-z0-9])(?:${patterns.join("|")})(?![A-Za-z0-9])`] : []),
    ...(exact.length ? [`(?<![A-Za-z0-9-])(?:${exact.join("|")})(?![A-Za-z0-9-])`] : []),
  ];
  return parts.length ? new RegExp(parts.join("|"), "gi") : undefined;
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
  return storage.run({ ...stores[0], secrets, matcher: secretMatcher(secrets, MIN_PASSED_SECRET_LENGTH), personal, names, personalMatcher: personalMatcher(personal, names) }, fn);
}

export function scopedPersonal(): RegExp | undefined {
  return storage.getStore()?.personalMatcher;
}
