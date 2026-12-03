/**
 * The cost ledger's arithmetic (next.md section 10): one row per state interval, each with a compute rate per
 * hour, a storage rate per GB-hour and the GB of disk it kept. What an interval came to is its rates times its
 * hours; `so far` is the sum over an environment's rows. The broker sums in SQL; this is the same sum, for
 * clients and tests to check it against.
 */
export interface LedgerRow {
  startedAt: string;
  endedAt?: string | undefined;
  computeRate: number;
  storageRate: number;
  diskGb: number;
}

const HOUR_MS = 3_600_000;

/** What one interval came to between `from` and `to` (its part inside them; an open one runs to `to`). */
export function intervalAmount(row: LedgerRow, to: number, from = -Infinity): number {
  const start = Math.max(Date.parse(row.startedAt), from);
  const end = Math.min(row.endedAt ? Date.parse(row.endedAt) : to, to);
  if (end <= start) return 0;
  return ((end - start) / HOUR_MS) * (row.computeRate + row.storageRate * row.diskGb);
}

export function accrued(rows: readonly LedgerRow[], to: number, from = -Infinity): number {
  return rows.reduce((sum, row) => sum + intervalAmount(row, to, from), 0);
}

/** The first instant of `month` (`2026-11`), and of the month after, in UTC. */
export function monthBounds(month: string): { from: number; to: number } {
  const [year, m] = month.split("-").map(Number) as [number, number];
  return { from: Date.UTC(year, m - 1, 1), to: Date.UTC(year, m, 1) };
}

export function monthOf(at: number): string {
  return new Date(at).toISOString().slice(0, 7);
}
