import { trace, type Attributes, type Context } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BasicTracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  type ReadableSpan,
  type Span,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { currentScope, withScopes, type Scope } from "./context.ts";
import { scrubText, telemetryFields } from "./redact.ts";
import { capped, HANGAR_VERSION, type Tracing, type TracingOptions } from "./tracing.ts";

const scrubAttributes = (attributes: Attributes): Attributes => telemetryFields(attributes).kept as Attributes;

/** A finished span as it may leave: name, status, attributes, events and links scrubbed, on a copy. */
function scrubSpan(span: ReadableSpan): ReadableSpan {
  const scrubbed = Object.create(span) as ReadableSpan & Record<string, unknown>;
  Object.defineProperties(scrubbed, {
    name: { value: scrubText(span.name, 256) },
    attributes: { value: scrubAttributes(span.attributes) },
    events: { value: span.events.map((event) => ({ ...event, name: scrubText(event.name, 256), ...(event.attributes ? { attributes: scrubAttributes(event.attributes) } : {}) })) },
    status: { value: { ...span.status, ...(span.status.message ? { message: scrubText(span.status.message) } : {}) } },
    links: { value: span.links.map((link) => ({ ...link, ...(link.attributes ? { attributes: scrubAttributes(link.attributes) } : {}) })) },
  });
  return scrubbed;
}

/**
 * Scrubs each span when it ends, before the batch processor queues it. Scrubbing needs the secrets
 * and names of the call the span belongs to, and those live in the call's context: by the time a batch
 * is exported, on a timer, that context is gone. The scope at the span's start is kept too, for a
 * span that ends somewhere else (a socket's close).
 */
export class ScrubbingSpanProcessor implements SpanProcessor {
  readonly #inner: SpanProcessor;
  readonly #scopes = new WeakMap<object, Scope>();
  constructor(inner: SpanProcessor) {
    this.#inner = inner;
  }

  onStart(span: Span, parentContext: Context): void {
    const scope = currentScope();
    if (scope) this.#scopes.set(span, scope);
    this.#inner.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    const started = this.#scopes.get(span);
    this.#scopes.delete(span);
    let scrubbed: ReadableSpan;
    try {
      scrubbed = withScopes([started, currentScope()], () => scrubSpan(span));
    } catch {
      return; // A span that cannot be scrubbed does not leave.
    }
    this.#inner.onEnd(scrubbed);
  }

  forceFlush(): Promise<void> {
    return this.#inner.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.#inner.shutdown();
  }
}

/**
 * Registers a tracer provider exporting to `url`, or to `exporter` (tests: in memory). Both go through
 * the same path: scrubbed when a span ends, then batched. The sampler and batch settings are explicit,
 * so OTEL_TRACES_SAMPLER and OTEL_BSP_* cannot change what Hangar records. With `rootSampled: false`
 * (providers) a call that arrives without trace context records nothing; one with a context follows
 * its sampled flag.
 */
export function registerTracing(options: TracingOptions, url: string | undefined, exporter?: SpanExporter, batch: { scheduledDelayMillis?: number } = {}): Tracing {
  const timeoutMillis = options.exportTimeoutMs ?? 10_000;
  const target = exporter ?? new OTLPTraceExporter({ url: url!, timeoutMillis, ...(options.headers ? { headers: options.headers } : {}) });
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": options.service, "service.version": options.version ?? HANGAR_VERSION }),
    sampler: new ParentBasedSampler({ root: options.rootSampled === false ? new AlwaysOffSampler() : new AlwaysOnSampler() }),
    spanProcessors: [
      new ScrubbingSpanProcessor(
        new BatchSpanProcessor(target, { maxQueueSize: 2048, maxExportBatchSize: 512, scheduledDelayMillis: batch.scheduledDelayMillis ?? 2000, exportTimeoutMillis: timeoutMillis }),
      ),
    ],
  });
  trace.disable();
  trace.setGlobalTracerProvider(provider);
  return {
    enabled: true,
    flush: (timeoutMs = timeoutMillis) => capped(provider.forceFlush(), timeoutMs),
    async shutdown(timeoutMs = timeoutMillis) {
      await capped(provider.shutdown(), timeoutMs);
      if (trace.getTracerProvider() === provider || (trace.getTracerProvider() as { getDelegate?: () => unknown }).getDelegate?.() === provider) trace.disable();
    },
  };
}
