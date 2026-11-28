import { BYTES_BUCKETS, createMetrics, SECONDS_BUCKETS, type Metrics } from "@hangar/telemetry/metrics";
import type { Queryable } from "./db.ts";

/** HTTP status as a class (`2xx`): bounded, unlike the status itself across every app behind the gateway. */
export const statusClass = (status: number) => `${Math.floor(status / 100)}xx`;

/**
 * The broker's metrics, served at GET /metrics and pushed over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is
 * set. Labels are bounded values only (route template, method, provider, state, code); never a user, an
 * environment id, an address or a name.
 */
export function brokerMetrics(options: { env?: NodeJS.ProcessEnv; db: Queryable }) {
  const metrics = createMetrics({ service: "hangar-broker", ...(options.env ? { env: options.env } : {}) });
  const m = {
    metrics,
    httpDuration: metrics.histogram("hangar_http_request_duration_seconds", "API request latency by route template, method, status class and error code", { unit: "s", buckets: SECONDS_BUCKETS }),
    providerDuration: metrics.histogram("hangar_provider_request_duration_seconds", "Provider call latency by provider, verb and error code", { unit: "s", buckets: SECONDS_BUCKETS }),
    readyTime: metrics.histogram("hangar_environment_ready_seconds", "Time from a create or start until the environment is first seen ready", { unit: "s", buckets: SECONDS_BUCKETS }),
    recoveryAttempts: metrics.counter("hangar_recovery_attempts", "Recovery restarts by the problem that took the environment down, and the result"),
    reaperActions: metrics.counter("hangar_reaper_actions", "What the reaper did: idle stops, TTL deletes, pruned environments and snapshots, released zones"),
    snapshotBytes: metrics.histogram("hangar_snapshot_size_bytes", "Size of each stored snapshot, by reason", { unit: "By", buckets: BYTES_BUCKETS }),
    snapshotDuration: metrics.histogram("hangar_snapshot_store_duration_seconds", "Time to receive and store a snapshot, by reason and result", { unit: "s", buckets: SECONDS_BUCKETS }),
    approvalWait: metrics.histogram("hangar_zone_approval_wait_seconds", "Time from a zone request needing approval until it is decided or expires", { unit: "s", buckets: SECONDS_BUCKETS }),
  };
  // Gauges read Postgres at each scrape, so every replica reports the same totals (dashboards take max).
  metrics.gauge("hangar_environments", "Environments by state and provider (user-defined providers count as `user`)").onCollect(async (observe) => {
    const { rows } = await options.db.query<{ state: string; provider: string; n: string | number }>(
      "select state, case when provider_scope = 'shared' then provider else 'user' end as provider, count(*) as n from environments where state <> 'deleted' group by 1, 2",
    );
    for (const row of rows) observe(Number(row.n), { state: row.state, provider: row.provider });
  });
  metrics.gauge("hangar_zones", "Zones that hold or wait for capacity, by state and kind").onCollect(async (observe) => {
    const { rows } = await options.db.query<{ state: string; kind: string; n: string | number }>(
      "select state, kind, count(*) as n from zones where state not in ('released', 'denied', 'failed') group by 1, 2",
    );
    for (const row of rows) observe(Number(row.n), { state: row.state, kind: row.kind });
  });
  return m;
}
export type BrokerMetrics = ReturnType<typeof brokerMetrics>;

/** The gateway's metrics: proxied latency, open tunnels and bytes, by bounded labels only. */
export function gatewayMetrics(env?: NodeJS.ProcessEnv) {
  const metrics: Metrics = createMetrics({ service: "hangar-gateway", ...(env ? { env } : {}) });
  return {
    metrics,
    requestDuration: metrics.histogram("hangar_gateway_request_duration_seconds", "Gateway latency until the upstream answers (HTTP) or the tunnel is up (WebSocket), by kind and outcome", { unit: "s", buckets: SECONDS_BUCKETS }),
    websockets: metrics.upDownCounter("hangar_gateway_websockets", "WebSocket tunnels open now"),
    bytes: metrics.counter("hangar_gateway_proxied_bytes", "Bytes proxied, by direction (to the environment, or to the client)", "By"),
  };
}
export type GatewayMetrics = ReturnType<typeof gatewayMetrics>;
