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
import { globAny, parseOrThrow, specHash } from "@hangar/core";
import { HOURS_PER_MONTH, rateCardEstimate } from "@hangar/pricing";
import type { ProviderClient } from "@hangar/provider-kit";
import { addPersonal, withContext, type Logger } from "@hangar/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { BilledSource } from "./billed.ts";
import type { Db } from "./db.ts";
import type { RetentionRule } from "./retention.ts";
import { withinLimits } from "./scopes.ts";
import { keptFor, type EnvRow, type StoredCost } from "./store.ts";

/** A budget's threshold passed, for whatever delivers alerts (track 5's webhooks: `budget.warning`, `budget.exceeded`). */
export interface BudgetAlert {
  event: "budget.warning" | "budget.exceeded";
  threshold: number;
  budget: BudgetStatus;
}

export type BudgetNotifier = (alert: BudgetAlert) => Promise<void>;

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
}

/** The rate of an interval, per hour: compute, plus storage per GB-hour times the GB it kept. */
const RATE = "(compute_rate + storage_rate * disk_gb)";
/** Hours of an interval between `from` and `to` (SQL timestamps), none when it lies outside them. */
const HOURS = (from: string, to: string) => `greatest(0, extract(epoch from (least(coalesce(ended_at, now()), ${to}) - greatest(started_at, ${from})))::double precision) / 3600`;
/** The first instant of this month in UTC, by the database's clock. */
const MONTH_START = "(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')";
const round = (value: number, places = 6) => Math.round(value * 10 ** places) / 10 ** places;
const iso = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();
const money = (currency: string, amount: number) => `${currency} ${amount.toFixed(2)}`;

/** Every way an amount may be written out, as personal data of the call: amounts tied to a person never reach telemetry. */
export function personalAmounts(...amounts: number[]): void {
  addPersonal(amounts.flatMap((amount) => [String(amount), amount.toFixed(2), amount.toFixed(4), String(round(amount, 4))]));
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
    const cost = this.#policy().cost;
    const own = levels.filter((level) => level.level !== "archive");
    const hash = specHash(spec);
    for (const source of cost.sources) {
      if (source === "ratecard") {
        const card = cost.ratecards.find((each) => globAny(each.providers, target.name));
        if (!card) continue;
        this.#options.onEstimate?.("ratecard");
        return this.#withArchive(rateCardEstimate(card, spec, own, cost.currency, cost.defaultSize), levels);
      }
      if (!capabilities.estimate?.sources.includes(source)) continue;
      if (source === "live") {
        const { rows } = await this.#db.query<{ estimate: Estimate }>(
          "select estimate from price_cache where provider_key = $1 and spec_hash = $2 and source = 'live' and fetched_at > now() - interval '1 day'",
          [target.key, hash],
        );
        if (rows[0]) return this.#withArchive(rows[0].estimate, levels);
      }
      try {
        const estimate = await target.client.call("estimate", { spec, sources: [source] });
        if (estimate.pricingSource === "live") {
          await this.#db.query(
            `insert into price_cache (provider_key, spec_hash, source, estimate) values ($1, $2, 'live', $3::jsonb)
             on conflict (provider_key, spec_hash, source) do update set estimate = excluded.estimate, fetched_at = now()`,
            [target.key, hash, JSON.stringify(estimate)],
          );
        }
        this.#options.onEstimate?.(estimate.pricingSource);
        return this.#withArchive(estimate, levels);
      } catch (error) {
        // No network (an air gap, or none for now): the next source, which says it is a sample.
        this.#logger.info("A pricing source could not price an environment; trying the next one", { provider: target.key.startsWith("user:") ? "user" : target.name, source, error });
      }
    }
    this.#options.onEstimate?.("none");
    return undefined;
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

  /** The environments, each with its cost (when it has prices). */
  async decorate<E extends Environment>(rows: readonly Pick<EnvRow, "envId" | "cost">[], environments: E[]): Promise<E[]> {
    const costs = await this.summaries(rows);
    return environments.map((environment) => {
      const cost = costs.get(environment.envId);
      return cost ? { ...environment, cost } : environment;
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
    const billed = await this.#billedFor([row.envId], "1970-01-01");
    return {
      envId: row.envId,
      currency: row.cost?.currency ?? rows[0]?.currency ?? this.#policy().cost.currency,
      hourly: round(open ? Number(open.compute_rate) + Number(open.storage_rate) * Number(open.disk_gb) : 0),
      soFar: round(intervals.reduce((sum, each) => sum + each.amount, 0)),
      month: round(rows.reduce((sum, each) => sum + Number(each.month), 0)),
      asOf: rows[0] ? iso(rows[0].as_of) : new Date().toISOString(),
      ...(estimate ? { estimate } : {}),
      intervals,
      ...(billed.total ? { billed: { amount: round(billed.total, 4), through: billed.through!, source: billed.sources.join(", ") } } : {}),
    };
  }

  /** What the clouds billed for these environments since `from` (a day), and through which day. */
  async #billedFor(envIds: string[], from: string): Promise<{ total: number; byEnv: Map<string, number>; through?: string | undefined; sources: string[] }> {
    if (!this.billedSources.length || !envIds.length) return { total: 0, byEnv: new Map(), sources: [] };
    const { rows } = await this.#db.query<{ env_id: string; amount: number; through: unknown; provider: string }>(
      "select env_id, provider, sum(amount) as amount, max(day) as through from billed_costs where env_id = any($1::text[]) and day >= $2::date group by env_id, provider",
      [envIds, from],
    );
    const byEnv = new Map<string, number>();
    for (const each of rows) byEnv.set(each.env_id, (byEnv.get(each.env_id) ?? 0) + Number(each.amount));
    const through = rows.map((each) => iso(each.through).slice(0, 10)).sort().at(-1);
    const kinds = new Map(this.billedSources.map((source) => [source.provider, source.kind]));
    return { total: [...byEnv.values()].reduce((a, b) => a + b, 0), byEnv, through, sources: [...new Set(rows.map((each) => kinds.get(each.provider) ?? each.provider))] };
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
    const { rows } = await this.#db.query<{ env_id: string; provider: string; template: string | null; created_by: string; name: string | null; state: string | null; accrued: number; hourly: number; source: string; currency: string; current: boolean }>(
      `select l.env_id, max(l.provider) as provider, max(l.template) as template, max(l.created_by) as created_by, max(e.name) as name, max(e.state) as state,
         sum(${HOURS(from, to)} * ${RATE}) as accrued, sum(case when l.ended_at is null then ${RATE} else 0 end) as hourly,
         max(l.source) as source, max(l.currency) as currency, bool_or(now() < (($2::date + interval '1 month')::timestamp at time zone 'UTC')) as current
       from cost_ledger l left join environments e on e.env_id = l.env_id
       where l.owner = $1 and l.started_at < (($2::date + interval '1 month')::timestamp at time zone 'UTC') and coalesce(l.ended_at, now()) > ${from}
       group by l.env_id`,
      params,
    );
    const { rows: clock } = await this.#db.query<{ left_hours: number }>(
      `select greatest(0, extract(epoch from ((($1::date + interval '1 month')::timestamp at time zone 'UTC') - greatest(now(), ($1::date::timestamp at time zone 'UTC'))))::double precision) / 3600 as left_hours`,
      [`${month}-01`],
    );
    const leftHours = Number(clock[0]?.left_hours ?? 0);
    const visible = rows.filter((row) => withinLimits(user.limits, { template: row.template ?? undefined, provider: row.provider, name: row.name ?? row.env_id }));
    const billed = await this.#billedFor(visible.map((row) => row.env_id), `${month}-01`);
    const lines: CostEnvironmentLine[] = visible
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
          pricingSource: row.source as PricingSource,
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
    const budget = await this.#budgetRow(budgetKind, slug ?? owner);
    let billedForecast: number | undefined;
    if (billed.total && month === new Date().toISOString().slice(0, 7) && !user.limits) {
      const { rows: forecasts } = await this.#db.query<{ amount: number }>("select amount from billed_forecasts where month = $1", [month]);
      if (forecasts.length) billedForecast = forecasts.reduce((sum, each) => sum + Number(each.amount), 0);
    }
    personalAmounts(accrued, forecast);
    return {
      owner,
      month,
      currency: rows[0]?.currency ?? this.#policy().cost.currency,
      accrued,
      forecast,
      sources: [...new Set(lines.map((line) => line.pricingSource).filter((source): source is PricingSource => !!source))],
      byEnvironment: lines,
      byProvider: group((line) => line.provider),
      byTemplate: group((line) => line.template),
      byUser: slug !== undefined ? group((line) => line.createdBy) : [],
      ...(billed.total ? { billed: { amount: round(billed.total, 4), ...(billedForecast !== undefined ? { forecast: round(billedForecast, 4) } : {}), through: billed.through!, sources: billed.sources } } : {}),
      ...(budget && !user.limits ? { budget: await this.#status(budget) } : {}),
    };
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
       from cost_ledger where ${scope} and coalesce(ended_at, now()) > ${MONTH_START}`,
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

  /** GET /v1/budgets: the caller's own, their orgs' where they are an admin, and every one for an operator admin. */
  async list(user: Principal, orgs: Map<string, string>): Promise<BudgetStatus[]> {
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
    return this.#audited(user.id, "budget.set", async () => {
      const thresholds = [...new Set(request.thresholds)].sort((a, b) => a - b);
      await this.#db.query(
        `insert into budgets (kind, subject, amount, currency, thresholds, hard_cap, updated_by) values ($1, $2, $3, $4, $5::integer[], $6, $7)
         on conflict (kind, subject) do update set amount = excluded.amount, currency = excluded.currency, thresholds = excluded.thresholds,
           hard_cap = excluded.hard_cap, updated_by = excluded.updated_by, updated_at = now()`,
        [budgetKind, subject, request.amount, this.#policy().cost.currency, thresholds, request.hardCap ?? false, user.id],
      );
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
   */
  async refuseOverCap(scope: { owner: string; template?: string | undefined }): Promise<void> {
    const slug = scope.owner.startsWith("org:") ? scope.owner.slice(4) : undefined;
    const { rows } = await this.#db.query<BudgetRow>(
      "select * from budgets where hard_cap and ((kind = $1 and subject = $2) or (kind = 'template' and subject = $3))",
      [slug !== undefined ? "org" : "user", slug ?? scope.owner, scope.template ?? null],
    );
    for (const row of rows) {
      const status = await this.#status(budgetFrom(row));
      if (!status.capped) continue;
      const which = status.kind === "user" ? "your" : status.kind === "org" ? `org ${status.subject}'s` : `template ${status.subject}'s`;
      const next =
        status.kind === "user"
          ? "raise it (hangar budget set user <amount>), or pause environments and wait for next month"
          : status.kind === "org"
            ? `an org admin can raise it (hangar budget set org:${status.subject} <amount>), or pause environments to stop spending`
            : "an operator admin can raise it (hangar budget set template:<name> <amount>)";
      throw new HangarError("quota_exceeded", `${which} monthly budget of ${money(status.currency, status.amount)} is used up (${money(status.currency, status.spent)} spent in ${status.month}): ${next}`, { path: "budget" });
    }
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
        addPersonal([status.subject], { idShaped: true });
        for (const threshold of status.reached) {
          const { rows: fresh } = await this.#db.query(
            "insert into budget_alerts (kind, subject, month, threshold) values ($1, $2, $3, $4) on conflict do nothing returning threshold",
            [status.kind, status.subject, status.month, threshold],
          );
          if (!fresh.length) continue;
          alerts++;
          const level = threshold >= 100 ? "exceeded" : "warning";
          this.#options.onAlert?.(status.kind, level);
          // Bounded labels only: which kind of budget and how far, never whose or how much.
          this.#logger.info("A budget passed a threshold", { kind: status.kind, reason: level });
          if (!this.#options.notify) continue;
          await this.#options.notify({ event: level === "exceeded" ? "budget.exceeded" : "budget.warning", threshold, budget: status }).catch((error: unknown) => {
            this.#logger.warn("A budget alert could not be delivered", { kind: status.kind, reason: level, error });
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

  /** Environments to price again: those not priced yet, and those on live prices (refreshed daily). */
  async toReprice(limit: number, after: string | undefined): Promise<string[]> {
    const { rows } = await this.#db.query<{ env_id: string }>(
      "select env_id from environments where state <> 'deleted' and (cost is null or cost->>'source' = 'live') and env_id > $1 order by env_id limit $2",
      [after ?? "", limit],
    );
    return rows.map((row) => row.env_id);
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
        if (synced.forecast) {
          await this.#db.query(
            `insert into billed_forecasts (provider, month, amount, currency) values ($1, $2, $3, $4)
             on conflict (provider) do update set month = excluded.month, amount = excluded.amount, currency = excluded.currency, synced_at = now()`,
            [source.provider, synced.forecast.month, synced.forecast.amount, synced.forecast.currency],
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
