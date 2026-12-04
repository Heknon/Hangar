# Telemetry and privacy

Hangar sends no logs, traces or metrics anywhere unless you configure where they go. It never phones home and never checks for updates. It makes one request of its own by default, for exchange rates, described under [Outbound requests](#outbound-requests) with how to turn it off.

## Outbound requests

Without any configuration, the broker makes one kind of request to the internet: it fetches the European Central Bank's daily reference rates from `www.ecb.europa.eu`, at most once a day, to convert prices in other currencies (Hetzner's euros) to US dollars. The request carries nothing about you, your users or your environments. The broker fetches on its own schedule; `GET /v1/exchange-rates`, which anyone may call, only serves the rates it already has.

To turn it off, set `cost.exchangeRates` in `broker.yaml` to fixed rates (`source: fixed`, with `asOf` and `perUsd`) or to `source: none`. [Pricing and currencies](../pricing.md#currencies) has the settings.

Everything else that leaves the broker goes where you point it: the providers you add (AWS's and Hetzner's APIs, their price lists included), sign-in providers, forges, webhooks, snapshot stores and the telemetry endpoints below.

## Logs

Every Hangar process writes JSON lines to stderr: the time, level, service, version, a fixed message, and the IDs of what it was doing (`request_id`, `env_id`, `provider` and others). Set the level with `HANGAR_LOG_LEVEL` (`info` by default). Each API request is logged once, when it ends, by its route template, never by its raw path.

Collect stderr with whatever you already use: journald, `docker logs`, `kubectl logs` into Loki or Fluentd.

## What logs and traces may carry

One module decides what may leave a process, by allowlist:

- **Only listed fields leave.** Any other field is dropped. A test fails when code logs a field that is not on the list.
- **People are pseudonyms.** User and org IDs are an HMAC with the deployment's telemetry key, so one person's requests correlate but nobody is named. The key is `telemetry.hashKey`, or derived from the encryption key.
- **Client addresses are hashed** with a key each process makes for one UTC day and then discards, so nobody, the operator included, can recompute an earlier day's.
- **Secrets never leave.** Token shapes, keys, credentials in URLs and headers, and the deployment's own configured secrets are removed in every encoding before anything is written.
- **Error text is scrubbed** of emails, LDAP DNs, IP addresses, URL paths, home directories and the names a request carries, then cut to 2 KB.

The test suite pushes known secrets and personal data through every path, the gateway and providers included, and fails if any form of them reaches a log line or a span.

## Traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` and every process exports OpenTelemetry spans over OTLP/HTTP: API requests, Postgres queries (placeholders only, never values), provider calls, bootstrap steps inside environments, gateway requests, snapshots and zone verbs. Without it, the OpenTelemetry SDK is not loaded at all.

Environments send their bootstrap spans to `telemetry.environmentEndpoint`, which must be an address they can reach.

## Metrics

```yaml
# broker.yaml
telemetry:
  metrics:
    listen: { host: 127.0.0.1, port: 9464 }
    tokenEnv: HANGAR_METRICS_TOKEN
```

The broker serves Prometheus metrics at `GET /metrics` on that listener, never on the API's port. With `tokenEnv`, scrapes need that bearer token. Metric labels are bounded: a user, org, environment ID or address never becomes a label.

The repository's `deploy/observability` has a Grafana dashboard and Prometheus alert rules for these metrics.

## Health checks

- `GET /healthz` answers when the process is up.
- `GET /readyz` answers when this broker can serve: Postgres answers and the encryption key matches the database. With snapshots on it also checks the snapshot store; set `readiness.snapshotStore: require` to make a failing store mark the broker unready.

`/readyz` says which checks passed. Times and error messages are shown only with the metrics token.

## The audit trail

The audit trail is not telemetry: it is your record of who did what, with real user IDs. It never passes through the logger or the trace pipeline. By default it goes to `<dataDir>/audit.jsonl`; `audit.sinks` can send it to an HTTP receiver, an OTLP endpoint, or the broker's own database, where each owner's retention choice applies. `sinks: []` turns it off, and the broker warns at startup.
