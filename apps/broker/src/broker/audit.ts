import { appendFileSync } from "node:fs";

export interface AuditEntry {
  ts: string;
  user: string;
  action: string;
  envId: string | null;
  specHash: string | null;
  result: string;
}

export type AuditLog = (entry: AuditEntry) => void;

/** One JSON line per call in `dataDir/audit.jsonl`. */
export function fileAuditLog(path: string): AuditLog {
  return (entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
}
