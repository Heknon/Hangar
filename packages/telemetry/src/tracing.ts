import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator, type ExportResult } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BasicTracerProvider, BatchSpanProcessor, SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace-base";
import { scrubFields, scrubText } from "./redact.ts";

export { SpanKind, type Span, type Attributes };

/** Hangar's version, reported as `service.version` and in every log line. */
export const HANGAR_VERSION = "0.1.0";

// Context and W3C propagation are local and cheap, so they are always on: an incoming `traceparent`
// passes through even when this process exports nothing.
let contextInstalled = false;
function installContext(): void {
  if (contextInstalled) return;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  contextInstalled = true;
}
installContext();

/**
 * Wraps an exporter so nothing leaves without going through the scrubber: span names, attributes,
 * event attributes, status messages and resource attributes alike.
 */
export class ScrubbingSpanExporter implements SpanExporter {
  readonly inner: SpanExporter;
  constructor(inner: SpanExporter) {
    this.inner = inner;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(spans.map(scrubSpan), resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}

const scrubAttributes = (attributes: Attributes): Attributes => scrubFields(attributes) as Attributes;

function scrubSpan(span: ReadableSpan): ReadableSpan {
  const scrubbed = Object.create(span) as ReadableSpan & Record<string, unknown>;
  Object.defineProperties(scrubbed, {
    name: { value: scrubText(span.name) },
    attributes: { value: scrubAttributes(span.attributes) },
    events: { value: span.events.map((event) => ({ ...event, name: scrubText(event.name), ...(event.attributes ? { attributes: scrubAttributes(event.attributes) } : {}) })) },
    status: { value: { ...span.status, ...(span.status.message ? { message: scrubText(span.status.message) } : {}) } },
    links: { value: span.links.map((link) => ({ ...link, ...(link.attributes ? { attributes: scrubAttributes(link.attributes) } : {}) })) },
  });
  return scrubbed;
}

export interface TracingOptions {
  /** `service.name`: `hangar-broker`, `hangar-gateway`, `hangar-provider-<name>`, `hangar-bundle`. */
  service: string;
  version?: string;
  /** The OTLP/HTTP base URL; defaults to OTEL_EXPORTER_OTLP_ENDPOINT. Unset: tracing does nothing. */
  endpoint?: string | undefined;
  /** Export here instead (tests: an in-memory exporter). Spans go out one by one. */
  exporter?: SpanExporter;
  env?: NodeJS.ProcessEnv;
}

export interface Tracing {
  /** Whether spans are recorded and exported at all. */
  readonly enabled: boolean;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

const DISABLED: Tracing = { enabled: false, flush: async () => {}, shutdown: async () => {} };

/**
 * Registers the process's tracer provider when there is somewhere to send spans. Without an endpoint
 * (or an exporter) nothing is registered: spans are non-recording, nothing is buffered, nothing is sent.
 */
export function initTracing(options: TracingOptions): Tracing {
  const env = options.env ?? process.env;
  const endpoint = options.endpoint ?? (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ? undefined : env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const tracesUrl = options.endpoint ? `${options.endpoint.replace(/\/$/, "")}/v1/traces` : (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? (endpoint ? `${endpoint.replace(/\/$/, "")}/v1/traces` : undefined));
  if (!options.exporter && !tracesUrl) return DISABLED;
  const exporter = new ScrubbingSpanExporter(options.exporter ?? new OTLPTraceExporter({ url: tracesUrl! }));
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": options.service, "service.version": options.version ?? HANGAR_VERSION }),
    spanProcessors: [options.exporter ? new SimpleSpanProcessor(exporter) : new BatchSpanProcessor(exporter)],
  });
  trace.disable();
  trace.setGlobalTracerProvider(provider);
  return {
    enabled: true,
    flush: () => provider.forceFlush(),
    async shutdown() {
      await provider.shutdown().catch(() => undefined);
      trace.disable();
    },
  };
}

const tracer = () => trace.getTracer("hangar", HANGAR_VERSION);

export interface SpanOptions {
  kind?: SpanKind;
  attributes?: Attributes;
  /** Start under this context instead of the active one (a remote parent). */
  parent?: Context;
}

/**
 * Runs `fn` in a new active span, ended when `fn` settles. A thrown error marks the span failed with
 * its (scrubbed on export) message; the error itself is rethrown unchanged.
 */
export function withSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => Promise<T> | T): Promise<T> {
  const parent = options.parent ?? context.active();
  return tracer().startActiveSpan(name, { kind: options.kind ?? SpanKind.INTERNAL, ...(options.attributes ? { attributes: options.attributes } : {}) }, parent, async (span) => {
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
  const parent = options.parent ?? context.active();
  return tracer().startActiveSpan(name, { kind: options.kind ?? SpanKind.INTERNAL, ...(options.attributes ? { attributes: options.attributes } : {}) }, parent, (span) => {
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

/**
 * Replaces each named async method of `target` with one that runs in a `<prefix> <method>` span,
 * attributes from `attributes(method, args)`. For services whose every entry point should be a span
 * (snapshots, zones, background passes) without wrapping each body by hand.
 */
export function traceMethods<T extends object>(target: T, prefix: string, methods: readonly (keyof T & string)[], attributes?: (method: string, args: unknown[]) => Attributes): T {
  const record = target as Record<string, unknown>;
  for (const method of methods) {
    const original = record[method];
    if (typeof original !== "function") throw new Error(`${prefix}.${method} is not a method`);
    record[method] = (...args: unknown[]) => withSpan(`${prefix} ${method}`, { attributes: attributes?.(method, args) ?? {} }, () => (original as (...a: unknown[]) => unknown).apply(target, args));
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
  if (!carrier?.traceparent) return base;
  return propagation.extract(base, { traceparent: carrier.traceparent, ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}) });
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
