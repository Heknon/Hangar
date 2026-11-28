import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Link, type Span } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { suppressTracing, W3CTraceContextPropagator } from "@opentelemetry/core";
import { withContext } from "./context.ts";
import { redactSecrets } from "./redact.ts";

export { SpanKind, type Span, type Attributes, type Link };

/** Hangar's version, reported as `service.version` and in every log line. */
export const HANGAR_VERSION = "0.1.0";

// Context and W3C propagation are local and cheap, so they are always on: an incoming `traceparent`
// passes through even when this process exports nothing. The SDK (exporters, processors) is only
// loaded once there is somewhere to send spans.
let contextInstalled = false;
function installContext(): void {
  if (contextInstalled) return;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  contextInstalled = true;
}
installContext();

export interface TracingOptions {
  /** `service.name`: `hangar-broker`, `hangar-gateway`, `hangar-provider-<name>`, `hangar-bundle`. */
  service: string;
  version?: string;
  /** The OTLP/HTTP base URL (http or https); defaults to OTEL_EXPORTER_OTLP_ENDPOINT. Unset: tracing does nothing. */
  endpoint?: string | undefined;
  env?: NodeJS.ProcessEnv;
  /** How long one export may take; short for processes that exit soon after (CLI providers, the bundle). */
  exportTimeoutMs?: number;
  /** Headers for the exporter; only these when given (the bundle never sends what the image's env holds). */
  headers?: Record<string, string>;
}

export interface Tracing {
  /** Whether spans are recorded and exported at all. */
  readonly enabled: boolean;
  /** Export what is buffered, giving up after `timeoutMs`. */
  flush(timeoutMs?: number): Promise<void>;
  shutdown(timeoutMs?: number): Promise<void>;
}

export const TRACING_OFF: Tracing = { enabled: false, flush: async () => {}, shutdown: async () => {} };

/** The traces URL these options name, if any; throws on anything but http(s). */
export function tracesUrl(options: Pick<TracingOptions, "endpoint" | "env">): string | undefined {
  const env = options.env ?? process.env;
  const url = options.endpoint
    ? `${options.endpoint.replace(/\/$/, "")}/v1/traces`
    : (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? (env.OTEL_EXPORTER_OTLP_ENDPOINT ? `${env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, "")}/v1/traces` : undefined));
  if (url === undefined) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`the OTLP endpoint must be http or https, not ${parsed.protocol}`);
  return url;
}

/**
 * Registers the process's tracer provider when there is somewhere to send spans. Without an endpoint
 * nothing is loaded or registered: spans are non-recording, nothing is buffered, nothing is sent.
 * Telemetry never fails its caller: a bad endpoint turns tracing off with one line on stderr.
 */
export async function initTracing(options: TracingOptions): Promise<Tracing> {
  try {
    const url = tracesUrl(options);
    if (!url) return TRACING_OFF;
    const { registerTracing } = await import("./tracing-sdk.ts");
    return registerTracing(options, url);
  } catch (error) {
    process.stderr.write(`hangar: tracing is off: ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    return TRACING_OFF;
  }
}

/** `promise`, or nothing after `ms`: a slow collector never holds up a caller for longer. */
export function capped(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

const tracer = () => trace.getTracer("hangar", HANGAR_VERSION);

export interface SpanOptions {
  kind?: SpanKind;
  attributes?: Attributes;
  /** Start under this context instead of the active one (a remote parent). */
  parent?: Context;
  links?: Link[];
}

const startOptions = (options: SpanOptions) => ({
  kind: options.kind ?? SpanKind.INTERNAL,
  ...(options.attributes ? { attributes: options.attributes } : {}),
  ...(options.links?.length ? { links: options.links } : {}),
});

/**
 * Runs `fn` in a new active span, ended when `fn` settles. A thrown error marks the span failed with
 * its (scrubbed on export) message; the error itself is rethrown unchanged.
 */
export function withSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => Promise<T> | T): Promise<T> {
  return tracer().startActiveSpan(name, startOptions(options), options.parent ?? context.active(), async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      failSpan(span, error);
      throw error;
    } finally {
      span.end();
    }
  });
}

/** `withSpan` for synchronous work (resolving a spec, checking policy): the span ends when `fn` returns or throws. */
export function withSpanSync<T>(name: string, options: SpanOptions, fn: (span: Span) => T): T {
  return tracer().startActiveSpan(name, startOptions(options), options.parent ?? context.active(), (span) => {
    try {
      return fn(span);
    } catch (error) {
      failSpan(span, error);
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Runs `fn` with no spans recorded under it: long-lived loops (event streams, polls) and metric refreshes. */
export function withoutTracing<T>(fn: () => T): T {
  return context.with(suppressTracing(context.active()), fn);
}

/**
 * Replaces each named async method of `target` with one that runs in its own context and a
 * `<prefix> <method>` span, attributes from `attributes(method, args)`. For services whose every entry
 * point should be a span (snapshots, zones, background passes) without wrapping each body by hand.
 */
export function traceMethods<T extends object>(target: T, prefix: string, methods: readonly (keyof T & string)[], attributes?: (method: string, args: unknown[]) => Attributes): T {
  const record = target as Record<string, unknown>;
  for (const method of methods) {
    const original = record[method];
    if (typeof original !== "function") throw new Error(`${prefix}.${method} is not a method`);
    record[method] = (...args: unknown[]) =>
      withContext({}, () => withSpan(`${prefix} ${method}`, { attributes: attributes?.(method, args) ?? {} }, () => (original as (...a: unknown[]) => unknown).apply(target, args)));
  }
  return target;
}

/** Marks a span failed, with the error's code when it has one. */
export function failSpan(span: Span, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | undefined)?.code;
  span.setStatus({ code: SpanStatusCode.ERROR, message });
  span.setAttribute("error.type", typeof code === "string" ? code : error instanceof Error ? error.name : "error");
}

export interface TraceCarrier {
  traceparent?: string;
  tracestate?: string;
}

/** The active trace context as W3C headers; empty when there is no valid span (tracing off, no incoming parent). */
export function currentCarrier(ctx: Context = context.active()): TraceCarrier {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return {
    ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
    ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
  };
}

/** `headers` plus the active trace context's `traceparent` and `tracestate`, for an outgoing HTTP request. */
export function injectHeaders(headers: Record<string, string>): Record<string, string> {
  return { ...headers, ...currentCarrier() };
}

/** The context a W3C carrier describes (HTTP headers, the TRACEPARENT env var, inputs.json). Invalid values are ignored. */
export function contextFromCarrier(carrier: TraceCarrier | undefined, base: Context = ROOT_CONTEXT): Context {
  if (typeof carrier?.traceparent !== "string" || carrier.traceparent.length > 128) return base;
  return propagation.extract(base, { traceparent: carrier.traceparent, ...(typeof carrier.tracestate === "string" && carrier.tracestate.length <= 512 ? { tracestate: carrier.tracestate } : {}) });
}

/** A link to the span a carrier names (a previous boot's trace), or none. */
export function linkTo(carrier: TraceCarrier | undefined): Link[] {
  const span = trace.getSpanContext(contextFromCarrier(carrier));
  return span && trace.isSpanContextValid(span) ? [{ context: span }] : [];
}

/** The W3C env vars (`TRACEPARENT`, `TRACESTATE`) a child process reads its parent from. */
export function carrierEnv(carrier: TraceCarrier = currentCarrier()): Record<string, string> {
  return {
    ...(carrier.traceparent ? { TRACEPARENT: carrier.traceparent } : {}),
    ...(carrier.tracestate ? { TRACESTATE: carrier.tracestate } : {}),
  };
}

export function carrierFromEnv(env: NodeJS.ProcessEnv = process.env): TraceCarrier {
  return { ...(env.TRACEPARENT ? { traceparent: env.TRACEPARENT } : {}), ...(env.TRACESTATE ? { tracestate: env.TRACESTATE } : {}) };
}

/** The ids of the active span, for log lines. */
export function activeIds(): { trace_id?: string; span_id?: string } {
  const span = trace.getActiveSpan()?.spanContext();
  if (!span || !trace.isSpanContextValid(span)) return {};
  return { trace_id: span.traceId, span_id: span.spanId };
}

export { context, trace };
