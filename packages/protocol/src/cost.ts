import { z } from "zod";
import { Note, PauseLevel } from "./pause.ts";
import { Capacity } from "./placement.ts";

/**
 * Where a price came from (next.md section 10): `live` from a cloud's pricing API, `bundled` from the prices
 * shipped in the release (sample prices, dated), `ratecard` from policy.yaml's rates for on-prem chargeback.
 * Clients always show which one an amount used.
 */
export const PricingSource = z.enum(["live", "bundled", "ratecard"]);
export type PricingSource = z.infer<typeof PricingSource>;

/** The sources a provider prices with itself; `ratecard` is the broker's. */
export const ProviderPricingSource = z.enum(["live", "bundled"]);
export type ProviderPricingSource = z.infer<typeof ProviderPricingSource>;

/** Three upper-case letters (ISO 4217). Every amount Hangar shows is in one currency per deployment. */
export const Currency = z.string().regex(/^[A-Z]{3}$/);

/** What an estimate priced: the size it assumed (the spec's, or the defaults it says it used), where and how. */
export const PricedSize = z.object({
  cpus: z.number().positive(),
  memoryGb: z.number().positive(),
  diskGb: z.number().nonnegative(),
  region: z.string().max(64).optional(),
  capacity: Capacity.optional(),
  /** The provider's own name for what it would run (`t3.large`), when it has one. */
  sku: z.string().max(64).optional(),
});
export type PricedSize = z.infer<typeof PricedSize>;

/** What one pause level costs for this spec: compute still billed, and the disk it keeps. */
export const LevelCost = z.object({
  level: PauseLevel,
  /** Compute billed while paused at this level: 0 for most levels, the full rate where a provider bills powered-off servers. */
  computeHourly: z.number().nonnegative(),
  /** GB of disk kept (and billed) at this level: the whole disk, or none. */
  diskGb: z.number().nonnegative(),
  /** Everything together, per hour: what clients show ("Park · $0.0011/hr"). */
  costHourly: z.number().nonnegative(),
});
export type LevelCost = z.infer<typeof LevelCost>;

/** Where exchange rates came from: the ECB's daily reference rates, or rates the operator set (an air gap). */
export const RatesSource = z.enum(["ecb", "fixed"]);
export type RatesSource = z.infer<typeof RatesSource>;

/**
 * An estimate's amounts as its source priced them, before they were converted to US dollars (Hangar stores and
 * computes every amount in USD): Hetzner's euros, with the rate used.
 */
export const OriginalAmounts = z.object({
  currency: Currency,
  computeHourly: z.number().nonnegative(),
  storageGbMonthly: z.number().nonnegative(),
  estimatedMonthly: z.number().nonnegative(),
  costHourly: z.number().nonnegative(),
  /** Units of `currency` one US dollar bought, from `ratesSource`, current at `ratesAsOf`. */
  rate: z.number().positive(),
  ratesSource: RatesSource,
  ratesAsOf: z.string(),
});
export type OriginalAmounts = z.infer<typeof OriginalAmounts>;

/**
 * An estimate for one resolved spec on one provider (the `estimate` capability). Amounts are in `currency`;
 * hourly ones are per hour, monthly ones for 730 hours. It is an estimate: clients label it one.
 */
export const Estimate = z.object({
  currency: Currency.default("USD"),
  /** Compute while it runs, per hour, for the capacity the spec asks for. */
  computeHourly: z.number().nonnegative(),
  /** The same size bought as spot, when the provider sells it. */
  spotHourly: z.number().nonnegative().optional(),
  /** The disk's price per GB-month, and the whole disk's per month. */
  storageGbMonthly: z.number().nonnegative(),
  storageMonthly: z.number().nonnegative(),
  /** Snapshot storage per GB-month, where the provider keeps snapshots (its bucket); the archive level is billed at it. */
  snapshotGbMonthly: z.number().nonnegative().optional(),
  /** Running all month: compute for 730 hours (or its monthly cap, where it has one) plus the disk. */
  estimatedMonthly: z.number().nonnegative(),
  /** The most a month of compute costs, where the cloud bills by the hour up to a monthly price (Hetzner). */
  computeMonthlyCap: z.number().nonnegative().optional(),
  /** Running, per hour: compute plus the disk. */
  costHourly: z.number().nonnegative(),
  pricingSource: PricingSource,
  /** How the source names itself to people: `sample prices as of 2026-11-01`, a rate card's name. */
  label: z.string().max(200).optional(),
  /** When the prices it used were current. */
  updatedAt: z.string(),
  size: PricedSize,
  /** Per pause level the provider has (the broker adds `archive`). */
  levels: z.array(LevelCost).default([]),
  /** Caveats in the source's own words, shown verbatim. */
  notes: z.array(Note).default([]),
  /** Priced in another currency and converted to `currency` (US dollars): what the source said, and the rate. */
  original: OriginalAmounts.optional(),
});
export type Estimate = z.infer<typeof Estimate>;
export type EstimateInput = z.input<typeof Estimate>;

/** `capabilities.estimate`: the provider prices specs itself, from these sources in this order of preference. */
export const EstimateCapabilities = z.object({ sources: z.array(ProviderPricingSource).min(1) });
export type EstimateCapabilities = z.infer<typeof EstimateCapabilities>;

/** An environment's cost at a glance, from the ledger (`so far`) and its current rate. Always an estimate. */
export const EnvironmentCost = z.object({
  currency: Currency,
  /** What it costs per hour in its current state (running, a pause level, archived). */
  hourly: z.number().nonnegative(),
  /** Accrued since it was created, from the ledger. */
  soFar: z.number().nonnegative(),
  /** Accrued this calendar month (UTC). */
  month: z.number().nonnegative(),
  /** The minute these were worked out at: amounts change once a minute, not on every look. */
  asOf: z.string(),
  pricingSource: PricingSource,
  label: z.string().max(200).optional(),
});
export type EnvironmentCost = z.infer<typeof EnvironmentCost>;

/** One state interval of the cost ledger: its rates, its disk, and what it came to. */
export const LedgerInterval = z.object({
  state: z.string(),
  /** The pause level, while paused. */
  level: PauseLevel.optional(),
  startedAt: z.string(),
  /** Absent while it is the current interval. */
  endedAt: z.string().optional(),
  /** Per hour. */
  computeRate: z.number().nonnegative(),
  /** Per GB-hour. */
  storageRate: z.number().nonnegative(),
  diskGb: z.number().nonnegative(),
  pricingSource: PricingSource.optional(),
  /** What the interval came to (until now, for the current one). */
  amount: z.number().nonnegative(),
});
export type LedgerInterval = z.infer<typeof LedgerInterval>;

/** GET /v1/environments/{id}/cost: the environment's ledger and its totals. */
export const EnvironmentCostDetail = z.object({
  envId: z.string(),
  currency: Currency,
  hourly: z.number().nonnegative(),
  soFar: z.number().nonnegative(),
  month: z.number().nonnegative(),
  asOf: z.string(),
  /** The estimate its rates come from, when its provider (or a rate card) prices it. */
  estimate: Estimate.optional(),
  /** Newest first. */
  intervals: z.array(LedgerInterval),
  /** What its cloud billed for it (by its labels), when a billing source is synced for its provider, in the cloud's currency. */
  billed: z.object({ amount: z.number().nonnegative(), through: z.string(), source: z.string(), currency: Currency.optional() }).optional(),
  /** Why nothing prices it, when nothing does: `its provider does not price environments`, `priced in USD; policy is EUR`. */
  unpriced: z.string().optional(),
});
export type EnvironmentCostDetail = z.infer<typeof EnvironmentCostDetail>;

/** A month, `2026-11`. */
export const CostMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month like 2026-11");

/** One row of a cost report's breakdown: accrued so far this month, and the month's forecast at today's rates. */
export const CostLine = z.object({
  key: z.string(),
  accrued: z.number().nonnegative(),
  forecast: z.number().nonnegative(),
  /** What the cloud billed, where a billing source is synced. */
  billed: z.number().nonnegative().optional(),
});
export type CostLine = z.infer<typeof CostLine>;

export const CostEnvironmentLine = CostLine.extend({
  envId: z.string(),
  name: z.string(),
  provider: z.string(),
  template: z.string().optional(),
  /** Who made it (an org's member, or the owner). Shown only to who may see the org's cost. */
  createdBy: z.string().optional(),
  state: z.string(),
  hourly: z.number().nonnegative(),
  pricingSource: PricingSource.optional(),
  /** Its prices' own label: `sample prices as of 2026-11-01`, a rate card's name. */
  label: z.string().optional(),
  /** The currency its amounts are in: the report's, except in `otherCurrencies`. */
  currency: Currency.optional(),
});
export type CostEnvironmentLine = z.infer<typeof CostEnvironmentLine>;

/** GET /v1/costs: an owner's month, by environment, provider, template and (for an org) person. */
export const CostReport = z.object({
  /** A user id, or `org:<slug>`. */
  owner: z.string(),
  month: CostMonth,
  currency: Currency,
  accrued: z.number().nonnegative(),
  /** The month's total if what runs now keeps running at today's rates; the past month's accrued for a past month. */
  forecast: z.number().nonnegative(),
  /** The sources the amounts used. */
  sources: z.array(PricingSource),
  byEnvironment: z.array(CostEnvironmentLine),
  byProvider: z.array(CostLine),
  byTemplate: z.array(CostLine),
  /** An org's report only. */
  byUser: z.array(CostLine).default([]),
  /**
   * What the clouds billed (Cost Explorer) in the report's currency, next to the estimate, where synced (billed
   * in another currency is in `otherCurrencies`). `forecast` is what was billed so far, plus the ledger's amounts
   * since the last billed day, plus the current rate to the month's end, of the environments a cloud bills: the
   * owner's own, never the cloud account's forecast (which covers everyone's).
   */
  billed: z.object({ amount: z.number().nonnegative(), forecast: z.number().nonnegative().optional(), through: z.string(), sources: z.array(z.string()) }).optional(),
  /** The owner's budget, when it has one (the current month only). */
  budget: z.lazy(() => BudgetStatus).optional(),
  /**
   * Amounts the ledger holds in another currency than the report's (priced before policy changed currency),
   * and what a cloud billed in another currency: totals per currency, never added to the report's.
   */
  otherCurrencies: z.array(z.object({ currency: Currency, accrued: z.number().nonnegative(), forecast: z.number().nonnegative(), billed: z.number().nonnegative().optional() })).optional(),
});
export type CostReport = z.infer<typeof CostReport>;

/** What a budget covers: a person's own environments, an org's, or those made from one template. */
export const BudgetKind = z.enum(["user", "org", "template"]);
export type BudgetKind = z.infer<typeof BudgetKind>;

/** PUT /v1/budgets/{kind}/{id}. */
export const BudgetRequest = z.object({
  /** Per calendar month, in the deployment's currency. */
  amount: z.number().positive().max(1e9),
  /** Percentages of `amount` that warn (a console banner and an alert), each once a month. */
  thresholds: z.array(z.number().int().min(1).max(1000)).max(10).default([50, 80, 100]),
  /** Past 100%, new creates and resumes in its scope are refused. Running environments keep running unless policy says otherwise. */
  hardCap: z.boolean().default(false),
});
export type BudgetRequest = z.input<typeof BudgetRequest>;

export const Budget = z.object({
  kind: BudgetKind,
  /** The user id, the org's slug, or the template's name. */
  subject: z.string(),
  amount: z.number().positive(),
  currency: Currency,
  thresholds: z.array(z.number().int()),
  hardCap: z.boolean(),
  updatedBy: z.string(),
  updatedAt: z.string(),
});
export type Budget = z.infer<typeof Budget>;

/** A budget and how this month stands against it. */
export const BudgetStatus = Budget.extend({
  month: CostMonth,
  spent: z.number().nonnegative(),
  forecast: z.number().nonnegative(),
  /** spent / amount, in percent. */
  percent: z.number().nonnegative(),
  /** The thresholds passed this month. */
  reached: z.array(z.number().int()),
  /** A hard cap that is reached: creates and resumes in its scope are refused. */
  capped: z.boolean(),
});
export type BudgetStatus = z.infer<typeof BudgetStatus>;

/** The exchange rates the broker converts with: units of each currency one US dollar buys. */
export const ExchangeRatesView = z.object({
  source: RatesSource,
  /** The day the rates are for (the ECB's reference day, or when the operator set them). */
  asOf: z.string(),
  perUsd: z.record(Currency, z.number().positive()),
});
export type ExchangeRatesView = z.infer<typeof ExchangeRatesView>;

/**
 * GET /v1/currency: what amounts are shown in for the caller. Amounts are stored, budgeted and reported in `base`
 * (US dollars); clients convert them to `display` only to show them, with `rates`, and say they are converted.
 */
export const CurrencyView = z.object({
  base: Currency,
  display: Currency,
  /** Whose choice `display` is: the caller's own, the org's (`?org=`), or none (the base currency). */
  displayFrom: z.enum(["user", "org", "default"]),
  /** Absent when no rates are at hand (the ECB unreachable and none set): amounts are then shown in `base`. */
  rates: ExchangeRatesView.optional(),
});
export type CurrencyView = z.infer<typeof CurrencyView>;

/** PUT /v1/me/currency and PUT /v1/orgs/{slug}/currency: a display currency, or null for none. */
export const DisplayCurrencyRequest = z.object({ currency: Currency.nullable() });
export type DisplayCurrencyRequest = z.infer<typeof DisplayCurrencyRequest>;
