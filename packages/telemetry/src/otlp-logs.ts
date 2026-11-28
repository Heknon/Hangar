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
 * Records sent as OTLP log records, for a sink that is not telemetry (the audit trail): the caller decides
 * what goes in, so nothing here scrubs. Records are batched; `exporter` replaces OTLP/HTTP (tests).
 */
export function otlpRecordSink(options: { service: string; endpoint: string; exporter?: LogRecordExporter }): OtlpRecordSink {
  const exporter = options.exporter ?? new OTLPLogExporter({ url: `${options.endpoint.replace(/\/$/, "")}/v1/logs` });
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
