import { AsyncLocalStorage } from "node:async_hooks";
import { trace } from "@opentelemetry/api";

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

const storage = new AsyncLocalStorage<TelemetryContext>();

const defined = (fields: TelemetryContext): TelemetryContext =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== "")) as TelemetryContext;

/** Run `fn` with `fields` added to the current context; the outer context is unchanged afterwards. */
export function withContext<T>(fields: TelemetryContext, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...defined(fields) }, fn);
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
  return { ...storage.getStore() };
}
