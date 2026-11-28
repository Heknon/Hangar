import { trace, type Attributes } from "@opentelemetry/api";
import type { ExportResult } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-base";
import { scrubText, telemetryFields } from "./redact.ts";
import { capped, HANGAR_VERSION, type Tracing, type TracingOptions } from "./tracing.ts";

/**
 * Wraps an exporter so nothing leaves without going through the scrubber: span names and status
 * messages are scrubbed, and only allow-listed attributes leave, on the span, its events and links.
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

const scrubAttributes = (attributes: Attributes): Attributes => telemetryFields(attributes).kept as Attributes;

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
 * Registers a tracer provider exporting to `url`, or to `exporter` (tests: in memory, one span at a
 * time). The sampler and batch settings are explicit, so OTEL_TRACES_SAMPLER and OTEL_BSP_* cannot
 * change what Hangar records.
 */
export function registerTracing(options: TracingOptions, url: string | undefined, exporter?: SpanExporter): Tracing {
  const timeoutMillis = options.exportTimeoutMs ?? 10_000;
  const target = new ScrubbingSpanExporter(exporter ?? new OTLPTraceExporter({ url: url!, timeoutMillis, ...(options.headers ? { headers: options.headers } : {}) }));
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": options.service, "service.version": options.version ?? HANGAR_VERSION }),
    sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
    spanProcessors: [
      exporter
        ? new SimpleSpanProcessor(target)
        : new BatchSpanProcessor(target, { maxQueueSize: 2048, maxExportBatchSize: 512, scheduledDelayMillis: 2000, exportTimeoutMillis: timeoutMillis }),
    ],
  });
  trace.disable();
  trace.setGlobalTracerProvider(provider);
  return {
    enabled: true,
    flush: (timeoutMs = timeoutMillis) => capped(provider.forceFlush(), timeoutMs),
    async shutdown(timeoutMs = timeoutMillis) {
      await capped(provider.shutdown(), timeoutMs);
      trace.disable();
    },
  };
}
