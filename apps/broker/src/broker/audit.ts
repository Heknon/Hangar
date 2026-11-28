import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { HangarError } from "@hangar/protocol";
import { redactSecrets, type Logger } from "@hangar/telemetry";
import { otlpRecordSink } from "@hangar/telemetry/otlp-logs";
import type { BrokerConfig } from "../config.ts";

export interface AuditEntry {
  ts: string;
  user: string;
  action: string;
  envId: string | null;
  specHash: string | null;
  result: string;
  /** For recovery: the problem code that took the environment down. */
  problem?: string;
  /** For recreate: the deleted environment it was made from. */
  from?: string;
  /** For retention.prune: how many deleted environments were forgotten. */
  count?: number;
}

export type AuditLog = (entry: AuditEntry) => void;

/** One JSON line per call in a file. */
export function fileAuditLog(path: string): AuditLog {
  mkdirSync(dirname(path), { recursive: true });
  return (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/** Secrets never reach the audit trail, whatever an action name or result carries. Real user ids do: it is the operator's record. */
const withoutSecrets = (entry: AuditEntry): AuditEntry =>
  Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, typeof value === "string" ? redactSecrets(value) : value])) as AuditEntry;

export interface AuditSinks {
  log: AuditLog;
  /** Sends what is still queued (HTTP, OTLP). */
  close(): Promise<void>;
}

/**
 * The audit trail: who did what, kept for the operator, and written only to the sinks broker.yaml's
 * `audit.sinks` names (none by default). It is not telemetry: entries carry real user ids, so they never
 * go through the log or trace pipelines, and telemetry never carries them. Secrets are removed either way.
 */
export function auditSinks(config: BrokerConfig, options: { env?: NodeJS.ProcessEnv; logger: Logger; fetch?: typeof fetch }): AuditSinks {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const writers: AuditLog[] = [];
  const closers: (() => Promise<void>)[] = [];
  for (const sink of config.audit.sinks) {
    if (sink.kind === "file") {
      writers.push(fileAuditLog(sink.path ?? join(config.dataDir, "audit.jsonl")));
    } else if (sink.kind === "http") {
      const token = sink.tokenEnv ? env[sink.tokenEnv] : undefined;
      const inFlight = new Set<Promise<void>>();
      writers.push((entry) => {
        const sent = fetchImpl(sink.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(entry),
          signal: AbortSignal.timeout(10_000),
        }).then(
          (response) => {
            if (!response.ok) options.logger.warn("The audit HTTP sink refused an entry; check audit.sinks and the receiver", { status: response.status });
          },
          (error: unknown) => options.logger.warn("The audit HTTP sink is unreachable; the entry is in the other sinks only", { error }),
        );
        const tracked = sent.finally(() => inFlight.delete(tracked));
        inFlight.add(tracked);
      });
      closers.push(async () => void (await Promise.all(inFlight)));
    } else {
      const endpoint = sink.endpoint ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
      if (!endpoint) throw new HangarError("invalid_spec", "audit.sinks has an otlp sink without an endpoint: set its endpoint or OTEL_EXPORTER_OTLP_ENDPOINT", { path: "audit.sinks" });
      const records = otlpRecordSink({ service: "hangar-broker", endpoint });
      writers.push((entry) => records.emit("hangar.audit", Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null && value !== undefined)) as Record<string, string | number>));
      closers.push(() => records.shutdown());
    }
  }
  return {
    log: (entry) => {
      const clean = withoutSecrets(entry);
      for (const write of writers) {
        try {
          write(clean);
        } catch (error) {
          options.logger.error("Writing the audit trail failed; check audit.sinks", { error: HangarError.wrap(error) });
        }
      }
    },
    close: async () => void (await Promise.all(closers.map((close) => close().catch(() => undefined)))),
  };
}

/** Runs `fn` and records `action` with its outcome (`ok` or the error code). Never put secret values in `action`. */
export type Audited = <T>(user: string, action: string, fn: () => Promise<T>) => Promise<T>;

export function auditor(log: AuditLog, now: () => number): Audited {
  return async (user, action, fn) => {
    const entry = (result: string) => log({ ts: new Date(now()).toISOString(), user, action, envId: null, specHash: null, result });
    try {
      const out = await fn();
      entry("ok");
      return out;
    } catch (error) {
      entry(HangarError.wrap(error).code);
      throw error;
    }
  };
}
