import {
  BudgetKind,
  BudgetRequest,
  CostMonth,
  HangarError,
  type Budget,
  type BudgetStatus,
  type Capabilities,
  type CostEnvironmentLine,
  type CostLine,
  type CostReport,
  type Environment,
  type EnvironmentCost,
  type EnvironmentCostDetail,
  type Estimate,
  type LedgerInterval,
  type PauseDescriptor,
  type PauseLevel,
  type Policy,
  type PricingSource,
  type ResolvedSpec,
} from "@hangar/protocol";
import { createHash } from "node:crypto";
import { globAny, parseOrThrow, specHash } from "@hangar/core";
import { BASE_CURRENCY, BUNDLED_AS_OF, estimateInBase, type ExchangeRates, HOURS_PER_MONTH, rateCardEstimate } from "@hangar/pricing";
import type { ProviderClient } from "@hangar/provider-kit";
import { addPersonal, withContext, type Logger } from "@hangar/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { BilledSource } from "./billed.ts";
import type { Db } from "./db.ts";
import type { RetentionRule } from "./retention.ts";
import { withinLimits } from "./scopes.ts";
import { keptFor, type EnvRow, type StoredCost, type Unpriced } from "./store.ts";

/** A budget's threshold passed, for whatever delivers alerts (track 5's webhooks: `budget.warning`, `budget.exceeded`). */
export interface BudgetAlert {
  event: "budget.warning" | "budget.exceeded";
  threshold: number;
  budget: BudgetStatus;
}

export type BudgetNotifier = (alert: BudgetAlert) => Promise<void>;

/**
 * A digest of broker.yaml's providers as far as they decide prices: which providers, run how and where, and
 * the names of their credentials, never the values (a token, an `env` value).
 */
export function providerSettingsDigest(providers: Record<string, unknown>): string {
  const shape = Object.keys(providers)
    .sort()
    .map((name) => {
      const each = providers[name] as { cli?: string[]; env?: Record<string, string>; inheritEnv?: boolean; http?: string; token?: string };
      return each.http !== undefined ? [name, { http: each.http, token: each.token !== undefined }] : [name, { cli: each.cli, env: Object.keys(each.env ?? {}).sort(), inheritEnv: each.inheritEnv }];
    });
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}

export interface CostsOptions {
  db: Db;
  policy: () => Policy;
  logger: Logger;
  audited: Audited;
  /** Throws unless the caller has at least `role` in org `slug` (not found when not in it). */
  requireOrg: (user: Principal, slug: string, role: "member" | "admin") => Promise<void>;
  /** Whether archiving is on: the `archive` level is priced at snapshot storage. */
  archive: () => boolean;
  notify?: BudgetNotifier | undefined;
  billed?: BilledSource[] | undefined;
  onAlert?: (kind: string, level: "warning" | "exceeded") => void;
  onEstimate?: (source: PricingSource | "none") => void;
  onSync?: (kind: string, result: string) => void;
  /** What else decides what providers price, the same for every broker of a deployment: `providerSettingsDigest` of broker.yaml's providers. */
  pricingSettings?: string;
  /** Exchange rates (broker.yaml `cost.exchangeRates`): a price in another currency is converted to US dollars with them. */
  rates?: () => Promise<ExchangeRates | undefined>;
  /** Which rates those are (broker.yaml's setting, as JSON): part of `pricingKey`, so "not priced" is asked again when they change. */
  ratesKey?: string;
}

/** The rate of an interval, per hour: compute, plus storage per GB-hour times the GB it kept. */
const RATE = "(compute_rate + storage_rate * disk_gb)";
/** Hours of an interval between `from` and `to` (SQL timestamps), none when it lies outside them. */
const HOURS = (from: string, to: string) => `greatest(0, extract(epoch from (least(coalesce(ended_at, now()), ${to}) - greatest(started_at, ${from})))::double precision) / 3600`;
/** The first instant of this month in UTC, by the database's clock. */
const MONTH_START = "(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')";
const round = (value: number, places = 6) => Math.round(value * 10 ** places) / 10 ** places;
const iso = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();
/** `$10.00`, `€1.23`: as the console and the CLI write amounts. */
function money(currency: string, amount: number): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

/** The first day of the month after `month` (`2026-11` gives `2026-12-01`). */
function nextMonth(month: string): string {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, m!, 1)).toISOString().slice(0, 10);
}

/** Why an environment has no prices when its provider has no source for it and no rate card covers it. */
export const NO_SOURCE = "its provider does not price environments";

/** What billing sources charged, in one currency: in all, per environment, and through which day (in all, and per environment). */
type Billed = { total: number; byEnv: Map<string, number>; through: string; throughByEnv: Map<string, string>; sources: string[] };

/** An estimate, or why there is none: `unpriced` when asking again would answer the same (until the pricing settings change). */
export type Priced = { estimate: Estimate; unpriced?: undefined } | { estimate?: undefined; unpriced?: Unpriced | undefined };

/** Every way an amount may be written out. */
const amountForms = (amount: number) => [...new Set([String(amount), amount.toFixed(2), amount.toFixed(4), String(round(amount, 4)), String(round(amount, 2))])];

/** Every way an amount may be written out, as personal data of the call: amounts tied to a person never reach telemetry. */
export function personalAmounts(...amounts: number[]): void {
  addPersonal(amounts.flatMap(amountForms));
}

/**
 * `text` with each of the amounts, in each way it may be written, replaced: for text that reaches a log line
 * (a webhook's error repeating the alert). The scrubber leaves values under four characters alone (they would
 * match too much), so a budget of 250 would get through it; here a number is matched whole, never inside another.
 */
export function withoutAmounts(text: string, amounts: number[]): string {
  const forms = amounts.flatMap(amountForms).sort((a, b) => b.length - a.length);
  if (!forms.length) return text;
  const escaped = forms.map((form) => form.replace(/[.]/g, "\\."));
  return text.replace(new RegExp(`(?<![\\d.])(?:${escaped.join("|")})(?![\\d]|\\.\\d)`, "g"), "[amount]");
}

type BudgetRow = {
  kind: BudgetKind;
  subject: string;
  amount: number;
  currency: string;
  thresholds: number[];
  hard_cap: boolean;
  updated_by: string;
  updated_at: unknown;
};

const budgetFrom = (row: BudgetRow): Budget => ({
  kind: row.kind,
  subject: row.subject,
  amount: Number(row.amount),
  currency: row.currency,
  thresholds: row.thresholds.map(Number),
  hardCap: row.hard_cap,
  updatedBy: row.updated_by,
  updatedAt: iso(row.updated_at),
});

/** What a budget covers, as a condition on the ledger. */
function budgetScope(kind: BudgetKind, subject: string, p: (value: unknown) => string): string {
  if (kind === "user") return `owner = ${p(subject)}`;
  if (kind === "org") return `owner = ${p(`org:${subject}`)}`;
  return `template = ${p(subject)}`;
}

/**
 * Cost (next.md section 10): estimates from the pricing sources in policy's order, each environment's prices
 * for the ledger (kept by a trigger, migration 37), what it has cost so far, reports per owner and month,
 * budgets with their alerts and hard caps, and what the clouds billed. Amounts are always estimates, and
 * amounts tied to a person or an org are personal data: never in a log line, a span or a metric.
 */
export class Costs {
  readonly #db: Db;
  readonly #policy: () => Policy;
  readonly #logger: Logger;
  readonly #audited: Audited;
  readonly #options: CostsOptions;
  /** What was warned about under the policy in force: each source in another currency once, not per environment. */
  #warned: { policy?: Policy; keys: Set<string> } = { keys: new Set() };

  constructor(options: CostsOptions) {
    this.#db = options.db;
    this.#policy = options.policy;
    this.#logger = options.logger;
    this.#audited = options.audited;
    this.#options = options;
  }

  get billedSources(): BilledSource[] {
    return this.#options.billed ?? [];
  }

  /**
   * An estimate for `spec` on a provider, from the first of policy's sources that answers: `live` and
   * `bundled` from the provider's `estimate` verb (live prices cached a day in Postgres), `ratecard` from the
   * first of policy's rate cards that names the provider. Undefined when none can price it (a provider with no
   * estimate and no rate card): environments there show no cost, rather than a made-up one.
   */
  async estimate(target: { key: string; name: string; client: ProviderClient }, capabilities: Capabilities, spec: ResolvedSpec, levels: PauseDescriptor[]): Promise<Estimate | undefined> {
    return (await this.price(target, capabilities, spec, levels)).estimate;
  }

  /**
   * The pricing settings an environment's "not priced" was decided under, on a provider: policy's cost section
   * (with its `repriceEpoch`), broker.yaml's providers, the bundled price sheet, and what the provider says of
   * itself (its version, and which sources it prices from). Every broker of a deployment computes the same, so
   * none asks again what another decided; an environment is asked again once any of them changes, or its own
   * provider's config does (a user's provider: `Store.forgetUnpriced`). Hangar's version is not in it: it is
   * not a build id (the same in every build), so an upgrade that changes prices otherwise needs the epoch.
   */
  pricingKey(capabilities: Pick<Capabilities, "provider" | "estimate">): string {
    const provider = { provider: capabilities.provider, estimate: capabilities.estimate ?? null };
    return createHash("sha256")
      .update(`${JSON.stringify(this.#policy().cost)}\0${this.#options.pricingSettings ?? ""}${this.#options.ratesKey ? `\0${this.#options.ratesKey}` : ""}\0${BUNDLED_AS_OF}\0${JSON.stringify(provider)}`)
      .digest("hex")
      .slice(0, 24);
  }

  /** As `estimate`, with why there is none: a source in another currency (`priced in USD; policy is EUR`), or none at all. */
  async price(target: { key: string; name: string; client: ProviderClient }, capabilities: Capabilities, spec: ResolvedSpec, levels: PauseDescriptor[]): Promise<Priced> {
    const cost = this.#policy().cost;
    const own = levels.filter((level) => level.level !== "archive");
    const hash = specHash(spec);
    let reason: string | undefined;
    let failed = false;
    for (const source of cost.sources) {
      if (source === "ratecard") {
        const card = cost.ratecards.find((each) => globAny(each.providers, target.name));
        if (!card) continue;
        this.#options.onEstimate?.("ratecard");
        return { estimate: this.#withArchive(rateCardEstimate(card, spec, own, cost.currency, cost.defaultSize), levels) };
      }
      if (!capabilities.estimate?.sources.includes(source)) continue;
      if (source === "live") {
        const { rows } = await this.#db.query<{ estimate: Estimate }>(
          "select estimate from price_cache where provider_key = $1 and spec_hash = $2 and source = 'live' and fetched_at > now() - interval '1 day'",
          [target.key, hash],
        );
        if (rows[0] && rows[0].estimate.currency === cost.currency) return { estimate: this.#withArchive(rows[0].estimate, levels) };
      }
      try {
        const said = await target.client.call("estimate", { spec, sources: [source] });
        // A price in another currency is converted to US dollars, Hangar's base currency, with the broker's
        // exchange rates, keeping what the source said beside it (`original`). A policy in another currency
        // (before amounts were all in dollars) converts nothing.
        const convertible = said.currency !== cost.currency && cost.currency === BASE_CURRENCY;
        const rates = convertible ? await this.#rates() : undefined;
        const estimate = convertible ? (estimateInBase(said, rates) ?? said) : said;
        // Rates the broker has a source for but could not fetch (the ECB unreachable): asked again later, as when
        // a pricing source cannot be reached, rather than decided unpriced.
        if (convertible && !rates && this.#options.rates) {
          failed = true;
          continue;
        }
        // Prices in another currency than policy's would be added to its budgets and reports as if they were
        // the same money: the next source, or no price, rather than a wrong one (no rates to convert with). Said
        // once under this policy, not for every environment the source would price.
        if (estimate.currency !== cost.currency) {
          reason ??= `priced in ${estimate.currency}; policy is ${cost.currency}`;
          if (this.#firstTime(`${target.key}\0${source}\0${estimate.currency}`)) {
            this.#logger.warn("A pricing source prices in another currency than policy's, so environments it would price are not priced; add a rate card in policy's currency for them", {
              provider: target.key.startsWith("user:") ? "user" : target.name,
              source,
            });
          }
          continue;
        }
        if (estimate.pricingSource === "live") {
          await this.#db.query(
            `insert into price_cache (provider_key, spec_hash, source, estimate) values ($1, $2, 'live', $3::jsonb)
             on conflict (provider_key, spec_hash, source) do update set estimate = excluded.estimate, fetched_at = now()`,
            [target.key, hash, JSON.stringify(estimate)],
          );
        }
        this.#options.onEstimate?.(estimate.pricingSource);
        return { estimate: this.#withArchive(estimate, levels) };
      } catch (error) {
        // No network (an air gap, or none for now): the next source, which says it is a sample. Asked again later.
        failed = true;
        this.#logger.info("A pricing source could not price an environment; trying the next one", { provider: target.key.startsWith("user:") ? "user" : target.name, source, error });
      }
    }
    this.#options.onEstimate?.("none");
    return failed ? {} : { unpriced: { reason: reason ?? NO_SOURCE, key: this.pricingKey(capabilities) } };
  }

  /** The exchange rates in force, or none: a source that cannot be reached prices nothing it would convert. */
  async #rates(): Promise<ExchangeRates | undefined> {
    return (await this.#options.rates?.().catch(() => undefined)) ?? undefined;
  }

  /** Whether `key` is new under the policy in force: a warning is said once per policy, not per environment. */
  #firstTime(key: string): boolean {
    const policy = this.#policy();
    if (this.#warned.policy !== policy) this.#warned = { policy, keys: new Set() };
    if (this.#warned.keys.has(key)) return false;
    this.#warned.keys.add(key);
    return true;
  }

  /** The `archive` level, when archiving is on: no compute, the disk's size in snapshot storage. */
  #withArchive(estimate: Estimate, levels: PauseDescriptor[]): Estimate {
    if (!levels.some((level) => level.level === "archive") || estimate.levels.some((level) => level.level === "archive")) return estimate;
    const diskGb = estimate.size.diskGb;
    const rate = estimate.snapshotGbMonthly ?? estimate.storageGbMonthly;
    return { ...estimate, levels: [...estimate.levels, { level: "archive", computeHourly: 0, diskGb, costHourly: round((rate / HOURS_PER_MONTH) * diskGb) }] };
  }

  /** An estimate as the ledger reads it: per hour and per GB-hour. */
  stored(estimate: Estimate): StoredCost {
    return {
      currency: estimate.currency,
      source: estimate.pricingSource,
      ...(estimate.label ? { label: estimate.label } : {}),
      computeHourly: estimate.computeHourly,
      storageGbHourly: estimate.storageGbMonthly / HOURS_PER_MONTH,
      ...(estimate.snapshotGbMonthly !== undefined ? { snapshotGbHourly: estimate.snapshotGbMonthly / HOURS_PER_MONTH } : {}),
      diskGb: estimate.size.diskGb,
      levels: Object.fromEntries(estimate.levels.filter((level) => level.level !== "archive").map((level) => [level.level, { computeHourly: level.computeHourly, diskGb: level.diskGb }])),
    };
  }

  /** What each pause level costs an hour for this environment, from its prices (next.md section 5). */
  levelsWithCost(cost: StoredCost | undefined, levels: PauseDescriptor[]): PauseDescriptor[] {
    if (!cost) return levels;
    return levels.map((level) => {
      const own = cost.levels[level.level];
      if (level.level === "archive") return { ...level, costHourly: round((cost.snapshotGbHourly ?? cost.storageGbHourly) * cost.diskGb) };
      const compute = own ? own.computeHourly : level.billing === "compute" ? cost.computeHourly : 0;
      const disk = own ? own.diskGb : level.billing === "none" || level.survives === "snapshot" ? 0 : cost.diskGb;
      return { ...level, costHourly: round(compute + cost.storageGbHourly * disk) };
    });
  }

  /** Each environment's cost at a glance (one query for all of them). */
  async summaries(rows: readonly Pick<EnvRow, "envId" | "cost">[]): Promise<Map<string, EnvironmentCost>> {
    const priced = rows.filter((row) => row.cost);
    const found = new Map<string, EnvironmentCost>();
    if (!priced.length) return found;
    const { rows: sums } = await this.#db.query<{ env_id: string; so_far: number; month: number; hourly: number; as_of: unknown }>(
      `select env_id, sum(${HOURS("started_at", "now()")} * ${RATE}) as so_far, sum(${HOURS(MONTH_START, "now()")} * ${RATE}) as month,
         sum(case when ended_at is null then ${RATE} else 0 end) as hourly, now() as as_of
       from cost_ledger where env_id = any($1::text[]) group by env_id`,
      [priced.map((row) => row.envId)],
    );
    const byId = new Map(sums.map((sum) => [sum.env_id, sum]));
    for (const row of priced) {
      const sum = byId.get(row.envId);
      const cost = row.cost!;
      found.set(row.envId, {
        currency: cost.currency,
        hourly: round(Number(sum?.hourly ?? 0)),
        soFar: round(Number(sum?.so_far ?? 0)),
        month: round(Number(sum?.month ?? 0)),
        asOf: sum ? iso(sum.as_of) : new Date().toISOString(),
        pricingSource: cost.source,
        ...(cost.label ? { label: cost.label } : {}),
      });
    }
    return found;
  }

  /** The environments, each with its cost (when it has prices), or why nothing prices it. */
  async decorate<E extends Environment>(rows: readonly Pick<EnvRow, "envId" | "cost" | "unpriced">[], environments: E[]): Promise<E[]> {
    const costs = await this.summaries(rows);
    const unpriced = new Map(rows.filter((row) => !row.cost && row.unpriced).map((row) => [row.envId, row.unpriced!.reason]));
    return environments.map((environment) => {
      const cost = costs.get(environment.envId);
      const reason = unpriced.get(environment.envId);
      return cost ? { ...environment, cost } : reason && environment.state !== "deleted" ? { ...environment, unpriced: reason } : environment;
    });
  }

  /** GET /v1/environments/{id}/cost: its ledger, newest first, and what it came to. */
  async detail(row: EnvRow, estimate: Estimate | undefined): Promise<EnvironmentCostDetail> {
    const { rows } = await this.#db.query<{ state: string; level: string | null; started_at: unknown; ended_at: unknown; compute_rate: number; storage_rate: number; disk_gb: number; source: string; currency: string; amount: number; month: number; as_of: unknown }>(
      `select state, level, started_at, ended_at, compute_rate, storage_rate, disk_gb, source, currency, ${HOURS("started_at", "now()")} * ${RATE} as amount,
         ${HOURS(MONTH_START, "now()")} * ${RATE} as month, now() as as_of
       from cost_ledger where env_id = $1 order by started_at desc, id desc limit 500`,
      [row.envId],
    );
    const intervals: LedgerInterval[] = rows.map((each) => ({
      state: each.state,
      ...(each.level ? { level: each.level as PauseLevel } : {}),
      startedAt: iso(each.started_at),
      ...(each.ended_at ? { endedAt: iso(each.ended_at) } : {}),
      computeRate: Number(each.compute_rate),
      storageRate: Number(each.storage_rate),
      diskGb: Number(each.disk_gb),
      pricingSource: each.source as PricingSource,
      amount: round(Number(each.amount)),
    }));
    const open = rows.find((each) => !each.ended_at);
    // What its cloud billed, in the cloud's currency (one cloud bills an environment, in one currency).
    const byCurrency = await this.#billedFor([row.envId], "1970-01-01");
    const currency = row.cost?.currency ?? rows[0]?.currency ?? this.#policy().cost.currency;
    const billedCurrency = byCurrency.has(currency) ? currency : [...byCurrency.keys()][0];
    const billed = billedCurrency ? byCurrency.get(billedCurrency)! : undefined;
    return {
      envId: row.envId,
      currency,
      hourly: round(open ? Number(open.compute_rate) + Number(open.storage_rate) * Number(open.disk_gb) : 0),
      soFar: round(intervals.reduce((sum, each) => sum + each.amount, 0)),
      month: round(rows.reduce((sum, each) => sum + Number(each.month), 0)),
      asOf: rows[0] ? iso(rows[0].as_of) : new Date().toISOString(),
      ...(estimate ? { estimate } : {}),
      intervals,
      ...(billed?.total ? { billed: { amount: round(billed.total, 4), through: billed.through, source: billed.sources.join(", "), currency: billedCurrency! } } : {}),
      ...(!row.cost && row.unpriced && row.state !== "deleted" ? { unpriced: row.unpriced.reason } : {}),
    };
  }

  /** What the clouds billed for these environments from `from` up to (not including) `to`, per currency, and through which day. */
  async #billedFor(envIds: string[], from: string, to = "9999-12-31"): Promise<Map<string, Billed>> {
    const found = new Map<string, Billed>();
    if (!this.billedSources.length || !envIds.length) return found;
    const { rows } = await this.#db.query<{ env_id: string; amount: number; through: unknown; provider: string; currency: string }>(
      "select env_id, provider, currency, sum(amount) as amount, max(day) as through from billed_costs where env_id = any($1::text[]) and day >= $2::date and day < $3::date group by env_id, provider, currency",
      [envIds, from, to],
    );
    const kinds = new Map(this.billedSources.map((source) => [source.provider, source.kind]));
    for (const each of rows) {
      const billed = found.get(each.currency) ?? { total: 0, byEnv: new Map<string, number>(), through: "", throughByEnv: new Map<string, string>(), sources: [] };
      billed.total += Number(each.amount);
      billed.byEnv.set(each.env_id, (billed.byEnv.get(each.env_id) ?? 0) + Number(each.amount));
      const through = iso(each.through).slice(0, 10);
      if (through > billed.through) billed.through = through;
      if (through > (billed.throughByEnv.get(each.env_id) ?? "")) billed.throughByEnv.set(each.env_id, through);
      const kind = kinds.get(each.provider) ?? each.provider;
      if (!billed.sources.includes(kind)) billed.sources.push(kind);
      found.set(each.currency, billed);
    }
    return found;
  }

  /**
   * GET /v1/costs: an owner's month. Yours by default; an org's (`org`) for its owners and admins; another
   * person's for an operator admin. A token with limits sees only the environments within them.
   */
  async report(user: Principal, input: { owner?: string | undefined; org?: string | undefined; month?: string | undefined }): Promise<CostReport> {
    const month = input.month === undefined ? new Date().toISOString().slice(0, 7) : parseOrThrow(CostMonth, input.month, "month");
    const owner = input.org !== undefined ? `org:${input.org}` : (input.owner ?? user.id);
    const slug = owner.startsWith("org:") ? owner.slice(4) : undefined;
    if (slug !== undefined) await this.#options.requireOrg(user, slug, "admin");
    else if (owner !== user.id && !user.admin) throw new HangarError("not_found", `no cost report for ${owner}`);
    const params: unknown[] = [owner, `${month}-01`];
    const from = "($2::date::timestamp at time zone 'UTC')";
    const to = `least(now(), (($2::date + interval '1 month')::timestamp at time zone 'UTC'))`;
    type Row = { env_id: string; provider: string; template: string | null; created_by: string; name: string | null; state: string | null; label: string | null; accrued: number; hourly: number; source: string | null; currency: string; billedOnly?: boolean };
    // One row per environment and currency: an environment priced in two currencies this month (policy changed
    // currency) has its amounts in each kept apart, as its budget counts only the budget's own.
    const { rows } = await this.#db.query<Row>(
      `select l.env_id, max(l.provider) as provider, max(l.template) as template, max(l.created_by) as created_by, max(e.name) as name, max(e.state) as state, max(e.cost->>'label') as label,
         sum(${HOURS(from, to)} * ${RATE}) as accrued, sum(case when l.ended_at is null then ${RATE} else 0 end) as hourly,
         max(l.source) as source, l.currency
       from cost_ledger l left join environments e on e.env_id = l.env_id
       where l.owner = $1 and l.started_at < (($2::date + interval '1 month')::timestamp at time zone 'UTC') and coalesce(l.ended_at, now()) > ${from}
       group by l.env_id, l.currency`,
      params,
    );
    const { rows: clock } = await this.#db.query<{ left_hours: number }>(
      `select greatest(0, extract(epoch from ((($1::date + interval '1 month')::timestamp at time zone 'UTC') - greatest(now(), ($1::date::timestamp at time zone 'UTC'))))::double precision) / 3600 as left_hours`,
      [`${month}-01`],
    );
    const leftHours = Number(clock[0]?.left_hours ?? 0);
    const currency = this.#policy().cost.currency;
    // What a cloud billed for an environment with no prices in the ledger in the report's currency (nothing
    // priced it, or only in another): its own line, with what was billed and nothing estimated.
    if (this.billedSources.length) {
      const { rows: billedOnly } = await this.#db.query<Pick<Row, "env_id" | "provider" | "template" | "created_by" | "name" | "state">>(
        `select e.env_id, e.provider, e.template, e.created_by, e.name, e.state from environments e
         where e.owner = $1 and not (e.env_id = any($3::text[]))
           and exists (select 1 from billed_costs b where b.env_id = e.env_id and b.day >= $2::date and b.day < ($2::date + interval '1 month'))`,
        [owner, `${month}-01`, rows.filter((row) => row.currency === currency).map((row) => row.env_id)],
      );
      for (const each of billedOnly) rows.push({ ...each, label: null, accrued: 0, hourly: 0, source: null, currency, billedOnly: true });
    }
    const within = rows.filter((row) => withinLimits(user.limits, { template: row.template ?? undefined, provider: row.provider, name: row.name ?? row.env_id }));
    // Amounts in another currency are never added to the report's: totalled per currency, apart.
    const visible = within.filter((row) => row.currency === currency);
    const others = new Map<string, { currency: string; accrued: number; forecast: number; billed?: number }>();
    for (const row of within.filter((each) => each.currency !== currency)) {
      const sum = others.get(row.currency) ?? { currency: row.currency, accrued: 0, forecast: 0 };
      sum.accrued = round(sum.accrued + Number(row.accrued));
      sum.forecast = round(sum.forecast + Number(row.accrued) + Number(row.hourly) * leftHours);
      others.set(row.currency, sum);
    }
    // What was billed in the month, its own days only; in the report's currency, and in others apart.
    const billedAll = await this.#billedFor(within.map((row) => row.env_id), `${month}-01`, nextMonth(month));
    const billed = billedAll.get(currency) ?? { total: 0, byEnv: new Map<string, number>(), through: "", throughByEnv: new Map<string, string>(), sources: [] };
    for (const [other, amount] of billedAll) {
      if (other === currency) continue;
      const sum = others.get(other) ?? { currency: other, accrued: 0, forecast: 0 };
      others.set(other, { ...sum, billed: round(amount.total, 4) });
    }
    const current = month === new Date().toISOString().slice(0, 7);
    const lines: CostEnvironmentLine[] = visible
      .filter((row) => !row.billedOnly || billed.byEnv.has(row.env_id))
      .map((row) => {
        const accrued = Number(row.accrued);
        const hourly = Number(row.hourly);
        const amount = billed.byEnv.get(row.env_id);
        return {
          key: row.env_id,
          envId: row.env_id,
          name: row.name ?? row.env_id,
          provider: row.provider,
          ...(row.template ? { template: row.template } : {}),
          ...(slug !== undefined ? { createdBy: row.created_by } : {}),
          state: row.state ?? "deleted",
          hourly: round(hourly),
          accrued: round(accrued),
          forecast: round(accrued + hourly * leftHours),
          ...(amount !== undefined ? { billed: round(amount, 4) } : {}),
          ...(row.source ? { pricingSource: row.source as PricingSource } : {}),
          ...(row.label ? { label: row.label } : {}),
          currency: row.currency,
        };
      })
      .sort((a, b) => b.forecast - a.forecast || a.name.localeCompare(b.name));
    const group = (key: (line: CostEnvironmentLine) => string | undefined): CostLine[] => {
      const sums = new Map<string, CostLine>();
      for (const line of lines) {
        const k = key(line) ?? "(none)";
        const sum = sums.get(k) ?? { key: k, accrued: 0, forecast: 0 };
        sum.accrued = round(sum.accrued + line.accrued);
        sum.forecast = round(sum.forecast + line.forecast);
        if (line.billed !== undefined) sum.billed = round((sum.billed ?? 0) + line.billed, 4);
        sums.set(k, sum);
      }
      return [...sums.values()].sort((a, b) => b.forecast - a.forecast || a.key.localeCompare(b.key));
    };
    const accrued = round(lines.reduce((sum, line) => sum + line.accrued, 0));
    const forecast = round(lines.reduce((sum, line) => sum + line.forecast, 0));
    const budgetKind: BudgetKind = slug !== undefined ? "org" : "user";
    // A budget is this month's: a past month's report shows none rather than this month's standing.
    const budget = current && !user.limits ? await this.#budgetRow(budgetKind, slug ?? owner) : undefined;
    // What was billed for these environments, then each one's ledger amounts from the day after its last billed
    // one to now, then their rate from now to the month's end: theirs alone, and only of what a cloud bills (a
    // rate card's environments are never on a cloud's bill). Cost Explorer's own forecast is the whole account's:
    // its filter takes no tags.
    const billedForecast = billed.total && current ? billed.total + (await this.#notBilledYet(lines, billed, month, currency)) : undefined;
    personalAmounts(accrued, forecast, ...(billedForecast !== undefined ? [billedForecast] : []));
    return {
      owner,
      month,
      currency,
      accrued,
      forecast,
      sources: [...new Set(lines.map((line) => line.pricingSource).filter((source): source is PricingSource => !!source))],
      byEnvironment: lines,
      byProvider: group((line) => line.provider),
      byTemplate: group((line) => line.template),
      byUser: slug !== undefined ? group((line) => line.createdBy) : [],
      ...(billed.total ? { billed: { amount: round(billed.total, 4), ...(billedForecast !== undefined ? { forecast: round(billedForecast, 4) } : {}), through: billed.through!, sources: billed.sources } } : {}),
      ...(budget ? { budget: await this.#status(budget) } : {}),
      ...(others.size ? { otherCurrencies: [...others.values()] } : {}),
    };
  }

  /**
   * Of the lines a billing source covers, what was not billed yet in `month` (the current one): each one's ledger
   * amounts from the day after its own last billed day (the month's start, if none) to now, and the current rate
   * from now to the month's end. A day billed in part (Cost Explorer's today) is billed up to about now.
   */
  async #notBilledYet(lines: CostEnvironmentLine[], billed: Billed, month: string, currency: string): Promise<number> {
    const billable = new Set(this.billedSources.map((source) => source.provider));
    const covered = lines.filter((line) => billable.has(line.provider));
    if (!covered.length) return 0;
    const after = (envId: string) => {
      const through = billed.throughByEnv.get(envId);
      return through ? new Date(Date.parse(`${through}T00:00:00Z`) + 86_400_000).toISOString() : `${month}-01T00:00:00Z`;
    };
    const { rows } = await this.#db.query<{ since: number; rest_hours: number }>(
      `select coalesce(sum(${HOURS("a.after", "now()")} * ${RATE}), 0) as since,
         greatest(0, extract(epoch from (($3::date::timestamp at time zone 'UTC') - now()))::double precision) / 3600 as rest_hours
       from cost_ledger l join unnest($1::text[], $2::timestamptz[]) as a(id, after) on a.id = l.env_id where l.currency = $4`,
      [covered.map((line) => line.envId), covered.map((line) => after(line.envId)), nextMonth(month), currency],
    );
    const hourly = covered.reduce((sum, line) => sum + line.hourly, 0);
    return Number(rows[0]?.since ?? 0) + hourly * Number(rows[0]?.rest_hours ?? 0);
  }

  async #budgetRow(kind: BudgetKind, subject: string): Promise<Budget | undefined> {
    const { rows } = await this.#db.query<BudgetRow>("select * from budgets where kind = $1 and subject = $2", [kind, subject]);
    return rows[0] && budgetFrom(rows[0]);
  }

  /** How this month stands against a budget: spent, the month's forecast at today's rates, thresholds passed. */
  async #status(budget: Budget): Promise<BudgetStatus> {
    const params: unknown[] = [];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    const scope = budgetScope(budget.kind, budget.subject, p);
    const { rows } = await this.#db.query<{ spent: number; hourly: number; left_hours: number; month: string }>(
      `select coalesce(sum(${HOURS(MONTH_START, "now()")} * ${RATE}), 0) as spent, coalesce(sum(case when ended_at is null then ${RATE} else 0 end), 0) as hourly,
         extract(epoch from ((${MONTH_START} + interval '1 month') - now()))::double precision / 3600 as left_hours, to_char(now() at time zone 'UTC', 'YYYY-MM') as month
       from cost_ledger where ${scope} and currency = ${p(budget.currency)} and coalesce(ended_at, now()) > ${MONTH_START}`,
      params,
    );
    const row = rows[0]!;
    const spent = round(Number(row.spent));
    const forecast = round(spent + Number(row.hourly) * Number(row.left_hours));
    const percent = round((spent / budget.amount) * 100, 2);
    personalAmounts(budget.amount, spent, forecast);
    return { ...budget, month: row.month, spent, forecast, percent, reached: budget.thresholds.filter((threshold) => percent >= threshold), capped: budget.hardCap && percent >= 100 };
  }

  /** May `user` set or remove this budget: their own; an org's as its admin; a template's (or anyone's) as an operator admin. */
  async #mayManage(user: Principal, kind: BudgetKind, subject: string): Promise<void> {
    if (user.admin) return;
    if (kind === "user" && subject === user.id) return;
    if (kind === "org") return this.#options.requireOrg(user, subject, "admin");
    throw new HangarError("forbidden", kind === "template" ? "only an operator admin sets a template's budget" : "only an operator admin sets another person's budget");
  }

  /** May `user` read this budget's amounts: the budgets GET /v1/budgets lists them. */
  async #mayRead(user: Principal, kind: BudgetKind, subject: string): Promise<boolean> {
    if (user.limits) return false;
    if (user.admin) return true;
    if (kind === "user") return subject === user.id;
    if (kind === "template") return false;
    return this.#options.requireOrg(user, subject, "admin").then(
      () => true,
      () => false,
    );
  }

  /** GET /v1/budgets: the caller's own, their orgs' where they are an admin, and every one for an operator admin. */
  async list(user: Principal, orgs: Map<string, string>): Promise<BudgetStatus[]> {
    // A token with limits sees only the environments within them, as its report does; a budget's spend is
    // everything in its scope, so it sees none.
    if (user.limits) return [];
    const adminOf = [...orgs].filter(([, role]) => role !== "member").map(([slug]) => slug);
    const { rows } = user.admin
      ? await this.#db.query<BudgetRow>("select * from budgets order by kind, subject")
      : await this.#db.query<BudgetRow>("select * from budgets where (kind = 'user' and subject = $1) or (kind = 'org' and subject = any($2::text[])) order by kind, subject", [user.id, adminOf]);
    return Promise.all(rows.map((row) => this.#status(budgetFrom(row))));
  }

  /** PUT /v1/budgets/{kind}/{subject}. */
  async put(user: Principal, kind: string, subject: string, body: unknown): Promise<BudgetStatus> {
    const budgetKind = parseOrThrow(BudgetKind, kind, "kind");
    const request = parseOrThrow(BudgetRequest.strict(), body, "budget");
    personalAmounts(request.amount);
    await this.#mayManage(user, budgetKind, subject);
    // What the body leaves out stays as it was: raising the amount keeps the hard cap and the thresholds.
    const given = (key: string) => typeof body === "object" && body !== null && (body as Record<string, unknown>)[key] !== undefined;
    return this.#audited(user.id, "budget.set", async () => {
      const thresholds = [...new Set(request.thresholds)].sort((a, b) => a - b);
      await this.#db.query(
        `insert into budgets (kind, subject, amount, currency, thresholds, hard_cap, updated_by) values ($1, $2, $3, $4, $5::integer[], $6, $7)
         on conflict (kind, subject) do update set amount = excluded.amount, currency = excluded.currency,
           thresholds = case when $8 then excluded.thresholds else budgets.thresholds end,
           hard_cap = case when $9 then excluded.hard_cap else budgets.hard_cap end, updated_by = excluded.updated_by, updated_at = now()`,
        [budgetKind, subject, request.amount, this.#policy().cost.currency, thresholds, request.hardCap ?? false, user.id, given("thresholds"), given("hardCap")],
      );
      // A threshold already warned at warns again only once the budget is raised above the amount it warned at
      // (the budgets job), so lowering it and raising it again, or toggling thresholds, sends nothing twice.
      return this.#status((await this.#budgetRow(budgetKind, subject))!);
    }, () => (budgetKind === "org" ? `org:${subject}` : budgetKind === "user" ? subject : undefined));
  }

  /** DELETE /v1/budgets/{kind}/{subject}. */
  async remove(user: Principal, kind: string, subject: string): Promise<void> {
    const budgetKind = parseOrThrow(BudgetKind, kind, "kind");
    await this.#mayManage(user, budgetKind, subject);
    await this.#audited(user.id, "budget.delete", async () => {
      const { rows } = await this.#db.query("delete from budgets where kind = $1 and subject = $2 returning kind", [budgetKind, subject]);
      if (!rows.length) throw new HangarError("not_found", `no ${budgetKind} budget for ${subject}`);
    }, () => (budgetKind === "org" ? `org:${subject}` : budgetKind === "user" ? subject : undefined));
  }

  /**
   * A hard cap refuses new creates and starts in its scope once the month's spend reached it: the owner's own
   * budget (a person's, or an org's) and the template's. Running environments go on (unless policy pauses them).
   * A budget set before policy changed currency stays in its old one (amounts are never converted) and refuses
   * until it is set again, which moves it to policy's; this month's spend in another currency than the
   * budget's cannot be counted against it, and refuses until next month or until its cap is dropped (pausing
   * does not help: that spend stays this month's).
   */
  async refuseOverCap(user: Principal, scope: { owner: string; template?: string | undefined }): Promise<void> {
    const slug = scope.owner.startsWith("org:") ? scope.owner.slice(4) : undefined;
    const { rows } = await this.#db.query<BudgetRow>(
      "select * from budgets where hard_cap and ((kind = $1 and subject = $2) or (kind = 'template' and subject = $3))",
      [slug !== undefined ? "org" : "user", slug ?? scope.owner, scope.template ?? null],
    );
    const currency = this.#policy().cost.currency;
    for (const row of rows) {
      const status = await this.#status(budgetFrom(row));
      const stale = !status.capped && status.currency !== currency;
      const foreign = status.capped || stale ? undefined : await this.#foreignCurrency(status);
      // Left in an old currency with this month's spend in it: set again, it could not count that spend either.
      const old = stale ? await this.#foreignCurrency({ ...status, currency }) : undefined;
      if (!status.capped && !stale && !foreign) continue;
      const own = status.kind === "user" && status.subject === user.id;
      const which = status.kind === "user" ? (own ? "your" : `${status.subject}'s`) : status.kind === "org" ? `org ${status.subject}'s` : `template ${status.subject}'s`;
      const scopeArg = status.kind === "user" ? (own ? "user" : `user:${status.subject}`) : `${status.kind}:${status.subject}`;
      // Its amounts only to whoever may read the budget (as GET /v1/budgets lists it); anyone else learns that
      // it refuses, and who can do what unlocks it: its owner (signed in, if this is their token with limits),
      // an org admin, or an operator admin.
      if (!(await this.#mayRead(user, status.kind, status.subject))) {
        const who = (act: string, command: string, after = "") =>
          status.kind === "org"
            ? `an org admin can ${act}${after ? `, or ${after}` : ""}`
            : status.kind === "template"
              ? `an operator admin can ${act}${after ? `, or ${after}` : ""}`
              : own
                ? `you can ${act} (${command}) signed in, or with a token without limits${after ? `; or ${after}` : ""}`
                : `${status.subject} can ${act} (or an operator admin)${after ? `, or ${after}` : ""}`;
        if (stale && !old) throw new HangarError("quota_exceeded", `${which} monthly budget is in another currency than policy's: ${who("set it again", "hangar budget set user <amount>")}`);
        if (foreign || old) {
          throw new HangarError("quota_exceeded", `${which} monthly budget cannot be checked this month (part of its spend is in another currency): ${who("drop its hard cap", "hangar budget set user <amount> --no-hard-cap", "wait for next month")}`);
        }
        const next = status.kind === "org" ? "pause environments to stop spending" : own ? "pause environments and wait for next month" : "";
        throw new HangarError("quota_exceeded", `${which} monthly budget is used up: ${who("raise it", "hangar budget set user <amount>", status.kind === "template" ? "" : next)}`);
      }
      if (stale && old) {
        throw new HangarError(
          "quota_exceeded",
          `${which} monthly budget is in ${status.currency}, but policy prices in ${currency} now, and this month's spend in its scope includes ${old}, which a budget in ${currency} cannot count: drop the hard cap (hangar budget set ${scopeArg} <amount> --no-hard-cap), or wait for next month and set it again`,
        );
      }
      if (stale) {
        throw new HangarError("quota_exceeded", `${which} monthly budget is in ${status.currency}, but policy prices in ${currency} now: set it again to move it to ${currency} (hangar budget set ${scopeArg} <amount>)`);
      }
      if (foreign) {
        throw new HangarError(
          "quota_exceeded",
          `${which} monthly budget is in ${status.currency}, but this month's spend in its scope includes ${foreign}, which cannot be counted against it: new environments and resumes are refused until next month, or drop the hard cap (hangar budget set ${scopeArg} <amount> --no-hard-cap)`,
        );
      }
      const raise = `raise it (hangar budget set ${scopeArg} <amount>)`;
      const next = status.kind === "user" ? `${raise}, or pause environments and wait for next month` : status.kind === "org" ? `${raise}, or pause environments to stop spending` : raise;
      throw new HangarError("quota_exceeded", `${which} monthly budget of ${money(status.currency, status.amount)} is used up (${money(status.currency, status.spent)} spent in ${status.month}): ${next}`);
    }
  }

  /** A currency other than the budget's that this month's spend in its scope was priced in, if any. */
  async #foreignCurrency(budget: Budget): Promise<string | undefined> {
    const params: unknown[] = [];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    const scope = budgetScope(budget.kind, budget.subject, p);
    const { rows } = await this.#db.query<{ currency: string }>(
      `select currency from cost_ledger where ${scope} and currency <> ${p(budget.currency)} and coalesce(ended_at, now()) > ${MONTH_START} order by currency limit 1`,
      params,
    );
    return rows[0]?.currency;
  }

  /**
   * The `budgets` job: each threshold a budget passed this month, once per month (a log line without amounts
   * or names, a metric by kind, the notifier); and with policy's `cost.budgets.pauseAtCap`, the running
   * environments in a capped budget's scope, for the broker to pause.
   */
  async tick(): Promise<{ alerts: number; toPause: string[] }> {
    const { rows } = await this.#db.query<BudgetRow>("select * from budgets order by kind, subject");
    let alerts = 0;
    const toPause: string[] = [];
    for (const row of rows) {
      await withContext({}, async () => {
        const status = await this.#status(budgetFrom(row));
        // Whose budget it is, and who last set it (an org's or a template's is set by someone else).
        addPersonal([status.subject, status.updatedBy], { idShaped: true });
        for (const threshold of status.reached) {
          // Once per threshold a month, with what was spent then (budget_alerts.amount); again only once the
          // budget was raised so far that the threshold lies above that, and spend passed it again. Lowering the
          // budget and raising it back, in any order with the checks, says nothing twice.
          const { rows: fresh } = await this.#db.query(
            `insert into budget_alerts (kind, subject, month, threshold, amount) values ($1, $2, $3, $4, $5)
             on conflict (kind, subject, month, threshold) do update set amount = excluded.amount, at = now() where budget_alerts.amount < $6
             returning threshold`,
            [status.kind, status.subject, status.month, threshold, status.spent, (threshold / 100) * status.amount],
          );
          if (!fresh.length) continue;
          alerts++;
          const level = threshold >= 100 ? "exceeded" : "warning";
          this.#options.onAlert?.(status.kind, level);
          // Bounded labels only: which kind of budget and how far, never whose or how much.
          this.#logger.info("A budget passed a threshold", { kind: status.kind, reason: level });
          if (!this.#options.notify) continue;
          await this.#options.notify({ event: level === "exceeded" ? "budget.exceeded" : "budget.warning", threshold, budget: status }).catch((error: unknown) => {
            // The receiver's answer can repeat the alert: its amounts go, however short.
            const message = withoutAmounts(error instanceof Error ? error.message : String(error), [status.amount, status.spent, status.forecast, status.percent]);
            this.#logger.warn("A budget alert could not be delivered", { kind: status.kind, reason: level, error: message });
          });
        }
        if (status.capped && this.#policy().cost.budgets.pauseAtCap) {
          const params: unknown[] = [];
          const p = (value: unknown) => (params.push(value), `$${params.length}`);
          const scope = budgetScope(status.kind, status.subject, p);
          const { rows: running } = await this.#db.query<{ env_id: string }>(`select env_id from environments where ${scope} and state <> 'deleted' and desired_state = 'running'`, params);
          toPause.push(...running.map((each) => each.env_id));
        }
      });
    }
    return { alerts, toPause: [...new Set(toPause)] };
  }

  /**
   * Environments to price again, a page of `limit` after `after`: those not priced yet (unless nothing priced
   * them under the pricing settings their provider has now: `keyOf`, undefined when it cannot say, as when the
   * provider is down), those on live prices (refreshed daily), and those priced in another currency than
   * policy's (policy changed currency: their prices are no longer policy's). `next` is where the next page starts.
   */
  async toReprice(limit: number, after: string | undefined, keyOf: (provider: { scope: string; owner: string; name: string }) => Promise<string | undefined>): Promise<{ due: string[]; next?: string | undefined }> {
    const { rows } = await this.#db.query<{ env_id: string; provider_scope: string; provider_owner: string; provider: string; key: string | null; priced: boolean }>(
      `select env_id, provider_scope, provider_owner, provider, unpriced->>'key' as key, cost is not null as priced from environments where state <> 'deleted'
         and (cost is null or cost->>'source' = 'live' or cost->>'currency' <> $3)
         and env_id > $1 order by env_id limit $2`,
      [after ?? "", limit, this.#policy().cost.currency],
    );
    const keys = new Map<string, Promise<string | undefined>>();
    const due: string[] = [];
    for (const row of rows) {
      if (!row.priced && row.key) {
        const id = `${row.provider_scope}:${row.provider_owner}:${row.provider}`;
        if (!keys.has(id)) keys.set(id, keyOf({ scope: row.provider_scope, owner: row.provider_owner, name: row.provider }).catch(() => undefined));
        const now = await keys.get(id)!;
        if (now === undefined || now === row.key) continue;
      }
      due.push(row.env_id);
    }
    return { due, next: rows.length === limit ? rows.at(-1)!.env_id : undefined };
  }

  /** The `cost-sync` job: what each billing source charged, from the first of last month to today. */
  async sync(now: number): Promise<{ days: number; failed: number }> {
    let days = 0;
    let failed = 0;
    const today = new Date(now);
    const from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const to = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1)).toISOString().slice(0, 10);
    for (const source of this.billedSources) {
      try {
        const synced = await source.sync(from, to);
        for (const day of synced.days) {
          await this.#db.query(
            `insert into billed_costs (provider, env_id, day, amount, currency) values ($1, $2, $3::date, $4, $5)
             on conflict (provider, env_id, day) do update set amount = excluded.amount, currency = excluded.currency, synced_at = now()`,
            [source.provider, day.envId, day.day, day.amount, day.currency],
          );
        }
        days += synced.days.length;
        this.#options.onSync?.(source.kind, "ok");
      } catch (error) {
        failed++;
        this.#options.onSync?.(source.kind, error instanceof HangarError ? error.code : "error");
        this.#logger.warn("Billed cost could not be synced; the next pass tries again", { kind: source.kind, error });
      }
    }
    return { days, failed };
  }

  /** Ledger intervals that ended longer ago than their owner keeps the ledger, and stale price and billing rows. */
  async prune(now: string, rule: RetentionRule): Promise<number> {
    const params: unknown[] = [now];
    const p = (value: unknown) => (params.push(value), `$${params.length}`);
    const { rows } = await this.#db.query(`delete from cost_ledger l where ended_at is not null and ended_at < $1::timestamptz - ${keptFor(p, "l.owner", "costLedgerDays", rule)} returning id`, params);
    await this.#db.query("delete from price_cache where fetched_at < $1::timestamptz - interval '2 days'", [now]);
    await this.#db.query("delete from billed_costs where day < ($1::timestamptz - make_interval(days => $2::int))::date", [now, rule.max]);
    await this.#db.query("delete from budget_alerts where at < $1::timestamptz - interval '400 days'", [now]);
    return rows.length;
  }
}
