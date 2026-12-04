export function relativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const diff = Math.round((t - now) / 1000);
  const abs = Math.abs(diff);
  const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  // Small positive diffs are clock skew or a stale `now`, not the future.
  if (abs < 45 || (diff > 0 && diff < 120)) return "just now";
  if (abs < 3600) return fmt.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return fmt.format(Math.round(diff / 3600), "hour");
  if (abs < 86400 * 30) return fmt.format(Math.round(diff / 86400), "day");
  return new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function absoluteTime(iso: string | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : new Date(t).toLocaleString();
}

export function shortHash(hash: string | undefined): string {
  if (!hash) return "";
  const [algo, value = algo] = hash.includes(":") ? hash.split(":") : ["", hash];
  return `${algo ? `${algo}:` : ""}${value!.slice(0, 12)}`;
}

/** Turn a free-form string into a valid template/provider name. */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What failed, said once: the step (`postCreateCommand`, `t3-server`) and the useful part of the
 * message, plus any further log lines that don't just repeat it. Problem messages are often
 * "<step> failed: <step> exited …", and the status message starts with the same line again.
 */
export function failureSummary(env: { phase?: string | undefined; message?: string | undefined; problem?: { message: string; phase?: string | undefined } | undefined }): {
  step?: string;
  text: string;
  log?: string;
} {
  const fromProblem = env.problem?.phase?.replace(/^(bootstrap|runtime):/, "");
  const step = fromProblem && fromProblem !== "running" ? fromProblem : env.phase && env.phase !== "degraded" ? env.phase : undefined;
  const strip = (line: string) => {
    let out = line.trim();
    if (!step) return out;
    const lead = new RegExp(`^${escapeRe(step)}(\\s+failed)?\\s*:?\\s+`, "i");
    for (let i = 0; i < 2 && lead.test(out); i++) out = out.replace(lead, "");
    return out;
  };
  const lines = (env.message ?? "").split("\n");
  const text = strip(env.problem?.message ?? lines[0] ?? "");
  const rest = lines.slice(strip(lines[0] ?? "") === text || !env.problem ? 1 : 0);
  const indent = Math.min(...rest.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length));
  const log = rest
    .map((l) => l.slice(Number.isFinite(indent) ? indent : 0))
    .join("\n")
    .trim();
  return { ...(step ? { step } : {}), text, ...(log ? { log } : {}) };
}

/**
 * An amount in the deployment's currency: `$1.23`, `€1.23`. Hourly rates take 4 decimals (a small machine is
 * a few cents an hour), monthly amounts 2. Every amount the console shows is an estimate, and says so nearby.
 */
export function money(amount: number, currency = "USD", digits = 2): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(digits)}`;
  }
}

/** `$0.0416/hr`. */
export const hourly = (amount: number, currency = "USD") => `${money(amount, currency, 4)}/hr`;

/** The currency a person or an org sees amounts in, and the rates (units per US dollar) to convert with (GET /v1/currency). */
export interface DisplayCurrency {
  display: string;
  rates?: { perUsd: Record<string, number> } | undefined;
}

/**
 * `amount` in `currency` as `display` shows it: converted when the rates know both currencies, else as it is.
 * Amounts are kept in US dollars; this is for showing them only.
 */
export function inDisplay(amount: number, currency: string, display: DisplayCurrency | undefined): { amount: number; currency: string; converted: boolean } {
  const from = display?.rates?.perUsd[currency];
  const to = display ? display.rates?.perUsd[display.display] : undefined;
  if (!display || display.display === currency || !from || !to) return { amount, currency, converted: false };
  return { amount: (amount / from) * to, currency: display.display, converted: true };
}

/** `money` and `hourly` in a display currency: a converted amount says so (`≈€9.20`). */
export function moneyIn(display: DisplayCurrency | undefined) {
  const shown = (amount: number, currency = "USD", digits = 2) => {
    const at = inDisplay(amount, currency, display);
    return `${at.converted ? "≈" : ""}${money(at.amount, at.currency, digits)}`;
  };
  return { money: shown, hourly: (amount: number, currency = "USD") => `${shown(amount, currency, 4)}/hr` };
}

/** `December 2026` for `2026-12`. */
export function monthName(month: string): string {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, m! - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** The current month and the `count - 1` before it, newest first, as `2026-12` (UTC, as the ledger counts). */
export function recentMonths(now = Date.now(), count = 12): string[] {
  const d = new Date(now);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
}
