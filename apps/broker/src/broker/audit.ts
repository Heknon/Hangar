import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { HangarError } from "@hangar/protocol";
import { redactSecrets, type Logger } from "@hangar/telemetry";
import { otlpRecordSink } from "@hangar/telemetry/otlp-logs";
import type { BrokerConfig } from "../config.ts";
import type { Store } from "./store.ts";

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
  /** For retention.prune: how many audit entries were forgotten (from the broker's own table). */
  auditCount?: number;
  /** The API token that acted, when one did (next.md section 17: every entry records which token acted). */
  token?: string;
  /**
   * Whose entry it is, when not the environment's owner's or the actor's: `org:<slug>` for what was done to an
   * org (kept, and forgotten, as the org says), once the actor was found to act for it.
   */
  owner?: string;
}

const acting = new AsyncLocalStorage<{ token: string }>();

/** Runs `fn` as the work of API token `token`: every audit entry it causes names the token. */
export function actingAs<T>(token: string | undefined, fn: () => T): T {
  return token ? acting.run({ token }, fn) : fn();
}

export type AuditLog = (entry: AuditEntry) => void;

/** One JSON line per call in a file. */
export function fileAuditLog(path: string): AuditLog {
  mkdirSync(dirname(path), { recursive: true });
  return (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/**
 * Secrets never reach the audit trail, whatever an action name or result carries. The ids (user,
 * environment, spec hash) are the operator's record and pass as they are.
 */
const withoutSecrets = (entry: AuditEntry): AuditEntry => ({ ...entry, action: redactSecrets(entry.action), result: redactSecrets(entry.result) });

/** Entries the HTTP sink holds while its receiver is slow or down; past this the oldest go first. */
const HTTP_QUEUE_LIMIT = 1000;
const HTTP_RETRY_DELAYS_MS = [1000, 5000, 30_000];

/**
 * POSTs entries one by one, in order, retrying each with backoff. The queue is bounded: when it is
 * full the oldest entry is dropped and counted (`onDrop`), so a dead receiver cannot grow the broker.
 */
function httpAuditSink(url: string, token: string | undefined, options: { logger: Logger; fetch: typeof fetch; onDrop: () => void; retryDelaysMs?: number[] }) {
  const queue: AuditEntry[] = [];
  let draining: Promise<void> | undefined;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());
  const send = async (entry: AuditEntry) => {
    const delays = options.retryDelaysMs ?? HTTP_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await options.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(entry),
          signal: AbortSignal.timeout(10_000),
        });
        await response.arrayBuffer().catch(() => undefined);
        if (response.ok) return;
        if (response.status < 500 && response.status !== 429) {
          options.logger.warn("The audit HTTP sink refused an entry, so it is not sent again; check the receiver", { status: response.status });
          return;
        }
      } catch (error) {
        if (attempt >= delays.length) options.logger.warn("The audit HTTP sink is unreachable; the entry is only in the other sinks", { error });
      }
      if (attempt >= delays.length) return;
      await sleep(delays[attempt]!);
    }
  };
  const drain = async () => {
    while (queue.length) await send(queue.shift()!);
    draining = undefined;
  };
  return {
    write(entry: AuditEntry) {
      if (queue.length >= HTTP_QUEUE_LIMIT) {
        queue.shift();
        options.onDrop();
      }
      queue.push(entry);
      draining ??= drain();
    },
    /** Sends what is queued, for at most five seconds; whatever is left then is dropped, and counted. */
    async close() {
      await Promise.race([draining, sleep(5000)]);
      const left = queue.splice(0).length;
      for (let i = 0; i < left; i++) options.onDrop();
      if (left) options.logger.warn("The audit HTTP sink did not send every entry before shutdown; the rest are only in the other sinks", { count: left });
    },
  };
}

export interface AuditSinks {
  log: AuditLog;
  /** Sends what is still queued (HTTP, OTLP). */
  close(): Promise<void>;
}

/**
 * The audit trail: who did what, kept for the operator, and written only to the sinks broker.yaml's
 * `audit.sinks` names (the file `<dataDir>/audit.jsonl` by default; `sinks: []` for none). It is not
 * telemetry: entries carry real user ids, so they never go through the log or trace pipelines, and
 * telemetry never carries them. Secrets are removed either way.
 */
export function auditSinks(
  config: BrokerConfig,
  options: { env?: NodeJS.ProcessEnv; logger: Logger; fetch?: typeof fetch; onDrop?: () => void; retryDelaysMs?: number[]; store?: Pick<Store, "insertAudit"> },
): AuditSinks {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const writers: AuditLog[] = [];
  const closers: (() => Promise<void>)[] = [];
  for (const sink of config.audit.sinks) {
    if (sink.kind === "file") {
      writers.push(fileAuditLog(sink.path ?? join(config.dataDir, "audit.jsonl")));
    } else if (sink.kind === "http") {
      const token = sink.tokenEnv ? env[sink.tokenEnv] : undefined;
      const http = httpAuditSink(sink.url, token, { logger: options.logger, fetch: fetchImpl, onDrop: options.onDrop ?? (() => {}), ...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}) });
      writers.push((entry) => http.write(entry));
      closers.push(() => http.close());
    } else if (sink.kind === "otlp") {
      // Its own endpoint only: the audit trail never goes to the telemetry collector by default.
      const records = otlpRecordSink({ service: "hangar-broker", endpoint: sink.endpoint });
      writers.push((entry) => records.emit("hangar.audit", Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null && value !== undefined)) as Record<string, string | number>));
      closers.push(() => records.shutdown());
    } else if (sink.kind === "postgres") {
      // The broker's own table, kept per owner for as long as each owner chooses (auditDays). Written in order,
      // after the call it records; a failed write is logged and counted, never the caller's failure.
      if (!options.store) throw new Error("the postgres audit sink needs the broker's database");
      const store = options.store;
      let chain: Promise<void> = Promise.resolve();
      writers.push((entry) => {
        chain = chain.then(() =>
          store.insertAudit(entry, entry).catch((error: unknown) => {
            options.onDrop?.();
            options.logger.warn("Writing an audit entry to Postgres failed; it is only in the other sinks", { error });
          }),
        );
      });
      closers.push(() => chain);
    }
  }
  return {
    log: (entry) => {
      const token = acting.getStore()?.token;
      const clean = withoutSecrets(token && !entry.token ? { ...entry, token } : entry);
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

/**
 * Runs `fn` and records `action` with its outcome (`ok` or the error code). Never put secret values in `action`.
 * `owner`, read once `fn` is done, says whose entry it is when not the actor's (an org's, once `fn` found the
 * actor acts for it: a refused try by an outsider stays the outsider's).
 */
export type Audited = <T>(user: string, action: string, fn: () => Promise<T>, owner?: () => string | undefined) => Promise<T>;

export function auditor(log: AuditLog, now: () => number): Audited {
  return async (user, action, fn, owner) => {
    const entry = (result: string) => {
      const whose = owner?.();
      log({ ts: new Date(now()).toISOString(), user, action, envId: null, specHash: null, result, ...(whose && whose !== user ? { owner: whose } : {}) });
    };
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
