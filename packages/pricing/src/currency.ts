import { type Estimate, type ExchangeRatesView, HangarError } from "@hangar/protocol";

/**
 * Currencies (next.md section 10): Hangar stores and computes every amount in US dollars. A price sheet in another
 * currency (Hetzner's euros) is converted to dollars when it is read, keeping the original amount and currency
 * beside it; a person's or an org's display currency is converted to only to show amounts. Rates are the ECB's
 * daily reference rates, fetched at most once a day, or rates the operator sets (an air-gapped broker).
 */

/** Hangar's base currency: what the ledger, budgets and reports are in. */
export const BASE_CURRENCY = "USD";

/** The ECB's daily reference rates: euros against some thirty currencies, published each working day around 16:00 CET. */
export const ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

export type ExchangeRates = ExchangeRatesView;

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

/**
 * Reads the ECB's daily file (`<Cube time="2026-12-03"><Cube currency="USD" rate="1.0812"/>…`): rates per euro,
 * turned into rates per US dollar. Refuses a file without a day or without the dollar.
 */
export function parseEcbRates(xml: string): ExchangeRates {
  const day = /<Cube\s+time=["'](\d{4}-\d{2}-\d{2})["']/.exec(xml)?.[1];
  const perEur: Record<string, number> = { EUR: 1 };
  for (const match of xml.matchAll(/<Cube\s+currency=["']([A-Z]{3})["']\s+rate=["']([0-9.]+)["']\s*\/>/g)) {
    const rate = Number(match[2]);
    if (Number.isFinite(rate) && rate > 0) perEur[match[1]!] = rate;
  }
  const usd = perEur.USD;
  if (!day || !usd) throw new HangarError("backend_unavailable", "the ECB's reference rates could not be read", { retryable: true });
  return { source: "ecb", asOf: day, perUsd: Object.fromEntries(Object.entries(perEur).map(([currency, rate]) => [currency, round(rate / usd, 8)])) };
}

/** Rates the operator sets (units of each currency one US dollar buys), for a broker that cannot reach the ECB. */
export function fixedRates(perUsd: Record<string, number>, asOf: string): ExchangeRates {
  return { source: "fixed", asOf, perUsd: { ...perUsd, [BASE_CURRENCY]: 1 } };
}

/** `amount` in `from`, in `to`; undefined when the rates do not know one of them. */
export function convert(amount: number, from: string, to: string, rates: Pick<ExchangeRates, "perUsd">): number | undefined {
  if (from === to) return amount;
  const a = rates.perUsd[from];
  const b = rates.perUsd[to];
  if (!a || !b) return undefined;
  return (amount / a) * b;
}

/**
 * An estimate in US dollars: one priced in another currency is converted, every amount, with the original amounts,
 * currency and rate kept in `original`. One already in dollars is answered as it is. Undefined when the rates do
 * not know its currency.
 */
export function estimateInBase(estimate: Estimate, rates: ExchangeRates | undefined): Estimate | undefined {
  if (estimate.currency === BASE_CURRENCY) return estimate;
  const rate = rates?.perUsd[estimate.currency];
  if (!rates || !rate) return undefined;
  const to = (amount: number) => round(amount / rate, 6);
  const optional = (amount: number | undefined) => (amount === undefined ? undefined : to(amount));
  const converted: Estimate = {
    ...estimate,
    currency: BASE_CURRENCY,
    computeHourly: to(estimate.computeHourly),
    storageGbMonthly: to(estimate.storageGbMonthly),
    storageMonthly: to(estimate.storageMonthly),
    estimatedMonthly: round(estimate.estimatedMonthly / rate, 4),
    costHourly: to(estimate.costHourly),
    levels: estimate.levels.map((level) => ({ ...level, computeHourly: to(level.computeHourly), costHourly: to(level.costHourly) })),
    notes: [...estimate.notes, { severity: "info", text: `Priced in ${estimate.currency} and converted to ${BASE_CURRENCY} at ${rate} ${estimate.currency} to the dollar (${rates.source === "ecb" ? "ECB reference rate" : "the operator's rate"} of ${rates.asOf}).` }],
    original: {
      currency: estimate.currency,
      computeHourly: estimate.computeHourly,
      storageGbMonthly: estimate.storageGbMonthly,
      estimatedMonthly: estimate.estimatedMonthly,
      costHourly: estimate.costHourly,
      rate,
      ratesSource: rates.source,
      ratesAsOf: rates.asOf,
    },
  };
  for (const key of ["spotHourly", "snapshotGbMonthly", "computeMonthlyCap"] as const) {
    const value = optional(estimate[key]);
    if (value === undefined) delete converted[key];
    else converted[key] = value;
  }
  return converted;
}

export interface EcbSourceOptions {
  /** GETs `url` (the broker's: through its outbound guard). */
  get: (url: string) => Promise<{ status: number; body: string }>;
  url?: string;
  now?: () => number;
  /** How long fetched rates are used before asking again: a day. */
  ttlMs?: number;
  /** How long the last rates fetched are still used while the ECB cannot be reached: a week. */
  staleMs?: number;
}

/**
 * The ECB's rates, fetched at most once per `ttlMs` (a failed fetch is not retried for a minute), and the last
 * good ones kept while it cannot be reached, up to `staleMs`. Concurrent callers share one fetch.
 */
export function ecbRates(options: EcbSourceOptions): { rates(): Promise<ExchangeRates | undefined> } {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? 24 * 3600_000;
  const stale = options.staleMs ?? 7 * 24 * 3600_000;
  let held: { rates: ExchangeRates; at: number } | undefined;
  let failedAt = -Infinity;
  let inFlight: Promise<ExchangeRates | undefined> | undefined;
  const fresh = () => held && now() - held.at < ttl;
  const usable = () => (held && now() - held.at < stale ? held.rates : undefined);
  return {
    async rates() {
      if (fresh()) return held!.rates;
      if (now() - failedAt < 60_000) return usable();
      inFlight ??= (async () => {
        try {
          const answer = await options.get(options.url ?? ECB_DAILY_URL);
          if (answer.status !== 200) throw new Error(`the ECB answered ${answer.status}`);
          held = { rates: parseEcbRates(answer.body), at: now() };
          return held.rates;
        } catch {
          failedAt = now();
          return usable();
        } finally {
          inFlight = undefined;
        }
      })();
      return inFlight;
    },
  };
}
