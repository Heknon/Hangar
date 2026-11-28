import type { AnyValueMap } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider, SimpleLogRecordProcessor, type LogRecordExporter } from "@opentelemetry/sdk-logs";
import { HANGAR_VERSION } from "./tracing.ts";

export interface OtlpRecordSink {
  emit(eventName: string, attributes: AnyValueMap): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Runs `fn` with no OTEL_EXPORTER_OTLP_* variable in the environment. The OTLP exporters read headers,
 * certificates and endpoints from those when they are built, and merge them under whatever they are
 * given, so an exporter that must not inherit the telemetry collector's settings is built in here.
 */
function withoutOtlpEnv<T>(fn: () => T): T {
  const saved = Object.entries(process.env).filter(([key]) => key.startsWith("OTEL_EXPORTER_OTLP_"));
  for (const [key] of saved) delete process.env[key];
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) process.env[key] = value;
  }
}

/**
 * Records sent as OTLP log records, for a sink that is not telemetry (the audit trail): the caller decides
 * what goes in, so nothing here scrubs. It sends only to `endpoint`, with only `headers`: nothing from the
 * OTEL_* environment (the collector's vendor key must not reach the audit receiver). Records are batched;
 * `exporter` replaces OTLP/HTTP (tests).
 */
export function otlpRecordSink(options: { service: string; endpoint: string; headers?: Record<string, string>; exporter?: LogRecordExporter }): OtlpRecordSink {
  const exporter = options.exporter ?? withoutOtlpEnv(() => new OTLPLogExporter({ url: `${options.endpoint.replace(/\/$/, "")}/v1/logs`, headers: options.headers ?? {} }));
  const provider = new LoggerProvider({
    resource: resourceFromAttributes({ "service.name": options.service, "service.version": HANGAR_VERSION }),
    processors: [options.exporter ? new SimpleLogRecordProcessor({ exporter }) : new BatchLogRecordProcessor({ exporter })],
  });
  const logger = provider.getLogger("hangar.audit", HANGAR_VERSION);
  return {
    emit(eventName, attributes) {
      logger.emit({ eventName, body: eventName, attributes });
    },
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
