import { appendFileSync } from "node:fs";
import { HangarError } from "@hangar/protocol";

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

/** One JSON line per call in `dataDir/audit.jsonl`. */
export function fileAuditLog(path: string): AuditLog {
  return (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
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
