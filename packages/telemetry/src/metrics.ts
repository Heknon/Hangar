import type { IncomingMessage, ServerResponse } from "node:http";
import type { Meter, ObservableResult } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader, type MetricReader } from "@opentelemetry/sdk-metrics";
import { metricLabels } from "./redact.ts";
import { HANGAR_VERSION } from "./tracing.ts";

export type Labels = Record<string, string | number | boolean | undefined>;

/** Buckets for durations in seconds, from a fast API call to a slow cold start. */
export const SECONDS_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];
/** Buckets for sizes in bytes, from 1 KiB to 1 GiB. */
export const BYTES_BUCKETS = [1024, 16_384, 131_072, 1_048_576, 8_388_608, 67_108_864, 268_435_456, 1_073_741_824];

export interface Counter {
  add(value: number, labels?: Labels): void;
}
export interface Histogram {
  record(value: number, labels?: Labels): void;
}
export interface Gauge {
  /** Called on every collection; report each series with `observe`. */
  onCollect(callback: (observe: (value: number, labels?: Labels) => void) => Promise<void> | void): void;
}

export interface MetricsOptions {
  service: string;
  version?: string;
  /** Serve Prometheus text through `handler` (default true). */
  prometheus?: boolean;
  /** OTLP/HTTP base URL to push to; defaults to OTEL_EXPORTER_OTLP_ENDPOINT. Unset: no push. */
  otlpEndpoint?: string | undefined;
  /** Push interval (default 30 s). */
  otlpIntervalMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * A process's metrics. Labels pass through `metricLabels`, which keeps only bounded keys and values:
 * a metric never carries a user, org, environment id, address or name.
 */
export interface Metrics {
  counter(name: string, description: string, unit?: string): Counter;
  upDownCounter(name: string, description: string, unit?: string): Counter;
  histogram(name: string, description: string, options?: { unit?: string; buckets?: number[] }): Histogram;
  gauge(name: string, description: string, unit?: string): Gauge;
  /** `GET /metrics` in the Prometheus text format; 404 when Prometheus is off. */
  handler(req: IncomingMessage, res: ServerResponse): void;
  /** Push now (OTLP), for short-lived processes. */
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createMetrics(options: MetricsOptions): Metrics {
  const env = options.env ?? process.env;
  const readers: MetricReader[] = [];
  const prometheus = options.prometheus === false ? undefined : new PrometheusExporter({ preventServerStart: true, withoutScopeInfo: true });
  if (prometheus) readers.push(prometheus);
  const otlpBase = options.otlpEndpoint ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const otlpUrl = options.otlpEndpoint ? `${options.otlpEndpoint.replace(/\/$/, "")}/v1/metrics` : (env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ?? (otlpBase ? `${otlpBase.replace(/\/$/, "")}/v1/metrics` : undefined));
  if (otlpUrl) readers.push(new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter({ url: otlpUrl }), exportIntervalMillis: options.otlpIntervalMs ?? 30_000 }));
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ "service.name": options.service, "service.version": options.version ?? HANGAR_VERSION }),
    readers,
  });
  const meter: Meter = provider.getMeter("hangar", HANGAR_VERSION);
  const unitOf = (unit: string | undefined) => (unit ? { unit } : {});
  return {
    counter(name, description, unit) {
      const counter = meter.createCounter(name, { description, ...unitOf(unit) });
      return { add: (value, labels = {}) => counter.add(value, metricLabels(labels)) };
    },
    upDownCounter(name, description, unit) {
      const counter = meter.createUpDownCounter(name, { description, ...unitOf(unit) });
      return { add: (value, labels = {}) => counter.add(value, metricLabels(labels)) };
    },
    histogram(name, description, opts = {}) {
      const histogram = meter.createHistogram(name, { description, ...unitOf(opts.unit), ...(opts.buckets ? { advice: { explicitBucketBoundaries: opts.buckets } } : {}) });
      return { record: (value, labels = {}) => histogram.record(value, metricLabels(labels)) };
    },
    gauge(name, description, unit) {
      const gauge = meter.createObservableGauge(name, { description, ...unitOf(unit) });
      return {
        onCollect(callback) {
          gauge.addCallback(async (result: ObservableResult) => {
            try {
              await callback((value, labels = {}) => result.observe(value, metricLabels(labels)));
            } catch {
              // A failed source (the database is down) reports nothing for this scrape; /readyz says why.
            }
          });
        },
      };
    },
    handler(req, res) {
      if (!prometheus) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("metrics are not served by this process\n");
        return;
      }
      prometheus.getMetricsRequestHandler(req, res);
    },
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
