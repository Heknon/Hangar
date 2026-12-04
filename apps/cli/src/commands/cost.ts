import { z } from "zod";
import { BudgetRequest, BudgetStatus, CostMonth, CostReport, CurrencyView, EnvironmentCostDetail, Me, type CostLine } from "@hangar/protocol";
import { clientFor, environments } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { fields, interactive, json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { confirmByName, hourlyLine, money, notPriced, showAmountsIn, SOURCE } from "./common.ts";

/** next.md sections 2 and 10: what environments cost (always an estimate), and monthly budgets. */

const costUsage = `usage: hangar cost [<env>] [--month 2026-11] [--org <slug>] [options]

What your environments cost this month: accrued so far and the month's
forecast at today's rates, by environment, provider and template. Amounts are
estimates from the provider's prices (live, bundled or a rate card; the source
is shown); where a cloud's billing is synced, what it billed is shown next to
them.

With <env>: that environment's ledger, one line per state it was in, and what
each came to.

  --month <YYYY-MM>   a past month (UTC); the current one by default
  --org <slug>        an org's month, by person too (its admins)
  --owner <user>      someone else's month (operator admins)
  --currency <code>   show amounts in this currency (EUR); your display currency
                      (hangar currency) by default. Amounts are kept in US
                      dollars; converted ones are marked ≈
  --json              print the API's report (in US dollars)
`;

/**
 * Amounts from here on in `code` (or the display currency the broker has for the caller, or the org with `org`):
 * a line saying so, or why not, for the end of the output. Nothing when amounts show as they are.
 */
async function displayFor(ctx: Ctx, org: string | undefined, code: string | undefined): Promise<string> {
  showAmountsIn(undefined);
  if (code !== undefined && !/^[A-Z]{3}$/.test(code)) throw new UsageError("--currency is a currency code like EUR", costUsage);
  const view = await clientFor(ctx)
    .json(CurrencyView, "GET", `/v1/currency${org ? `?org=${encodeURIComponent(org)}` : ""}`)
    .catch(() => undefined);
  const wanted = code ?? view?.display;
  if (!view || !wanted || wanted === view.base) return "";
  if (!view.rates?.perUsd[wanted]) return `amounts are in ${view.base}: the broker has no exchange rate for ${wanted}\n`;
  showAmountsIn({ code: wanted, perUsd: view.rates.perUsd });
  const source = view.rates.source === "ecb" ? "the ECB's reference rates" : "the operator's rates";
  return `≈ converted from ${view.base} to ${wanted} at ${source} of ${view.rates.asOf}\n`;
}

async function cost(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { month: { type: "string" }, org: { type: "string" }, owner: { type: "string" }, currency: { type: "string" }, json: { type: "boolean" } }, costUsage);
  const [ref] = positionals(rest, ["env"], costUsage, 1);
  if (values.month !== undefined && !CostMonth.safeParse(values.month).success) throw new UsageError("--month is a month like 2026-11", costUsage);
  if (values.org !== undefined && values.owner !== undefined) throw new UsageError("--org and --owner each name whose month; give one", costUsage);
  const client = clientFor(ctx);
  // The API's answers stay in dollars (--json); what is printed for a person is in their currency.
  const shown = values.json ? "" : await displayFor(ctx, values.org, values.currency);
  if (ref !== undefined) {
    if (values.month || values.org || values.owner) throw new UsageError("--month, --org and --owner are for the report; an environment's ledger covers its whole life", costUsage);
    const detail = await client.json(EnvironmentCostDetail, "GET", `/v1/environments/${encodeURIComponent(ref)}/cost`);
    // Never priced: that, rather than a table of $0.00.
    if (!values.json && !detail.estimate && !detail.intervals.length) ctx.out(`${ref} is ${notPriced(detail.unpriced)}\n`);
    else ctx.out(values.json ? json(detail) : renderDetail(ref, detail) + shown);
    return 0;
  }
  const query = new URLSearchParams();
  if (values.month) query.set("month", values.month);
  if (values.org) query.set("org", values.org);
  if (values.owner) query.set("owner", values.owner);
  const report = await client.json(CostReport, "GET", `/v1/costs${query.size ? `?${query}` : ""}`);
  if (values.json) {
    ctx.out(json(report));
    return 0;
  }
  // Your own month: the environments nothing prices are named, not left out as if they cost nothing.
  const unpriced = values.month || values.org || values.owner ? "" : await unpricedLines(ctx, report.owner);
  const whose = values.org || values.owner ? ` for ${report.owner}` : "";
  if (!report.byEnvironment.length) ctx.err(`no priced environments in ${report.month}${whose}\n${unpriced}${renderBudget(report)}${unpriced ? "" : next("hangar new <name>")}`);
  else ctx.out(renderReport(report, values.org ? "org" : values.owner ? "other" : "own") + (unpriced ? `\n${unpriced}` : "") + shown);
  return 0;
}

const currencyUsage = `usage: hangar currency [set <code>|unset] [--org <slug>] [--json]

The currency you see amounts in, in the console and in hangar cost. Amounts
are kept in US dollars; they are converted only to show them, at the ECB's
daily reference rates or your operator's.

  set <code>     show amounts in this currency (an ISO 4217 code like EUR)
  unset          your org's choice, else US dollars
  --org <slug>   an org's currency for its amounts (its admins set it)
  --json         print the API's answer
`;

async function currency(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { org: { type: "string" }, json: { type: "boolean" } }, currencyUsage);
  const [verb, code] = rest;
  const client = clientFor(ctx);
  let view: CurrencyView;
  if (verb === undefined) view = await client.json(CurrencyView, "GET", `/v1/currency${values.org ? `?org=${encodeURIComponent(values.org)}` : ""}`);
  else if ((verb === "set" && code !== undefined && rest.length === 2) || (verb === "unset" && rest.length === 1)) {
    const chosen = verb === "set" ? code!.toUpperCase() : null;
    const path = values.org ? `/v1/orgs/${encodeURIComponent(values.org)}/currency` : "/v1/me/currency";
    view = await client.json(CurrencyView, "PUT", path, { body: { currency: chosen } });
  } else throw new UsageError("give set <code>, unset, or nothing to see it", currencyUsage);
  if (values.json) {
    ctx.out(json(view));
    return 0;
  }
  const whose = { user: "your choice", org: `${values.org ?? "the org"}'s choice`, default: "the default" }[view.displayFrom];
  const rates = view.rates ? `${view.rates.source === "ecb" ? "the ECB's reference rates" : "the operator's rates"} of ${view.rates.asOf}` : "none (amounts show in US dollars)";
  const known = view.rates && view.display !== view.base && !view.rates.perUsd[view.display] ? `; the rates have none for ${view.display}, so amounts show in ${view.base}` : "";
  ctx.out(fields([["shown in", `${view.display} (${whose})${known}`], ["kept in", view.base], ["rates", rates]]) + (verb ? "" : next("hangar currency set EUR")));
  return 0;
}

/** `not priced: lab (its provider does not price environments)`, for the owner's environments with no cost. */
async function unpricedLines(ctx: Ctx, owner: string): Promise<string> {
  const page = await environments(clientFor(ctx))
    .list({ scope: "own" })
    .catch(() => undefined);
  // One line per reason: `not priced: lab, rig (its provider does not price environments)`.
  const byReason = new Map<string, string[]>();
  for (const env of page?.items ?? []) {
    if (env.owner !== owner || env.cost || env.state === "deleted") continue;
    const reason = notPriced(env.unpriced).slice("not priced ".length);
    byReason.set(reason, [...(byReason.get(reason) ?? []), env.name]);
  }
  return [...byReason].map(([reason, names]) => `not priced: ${names.join(", ")} ${reason}\n`).join("");
}

function renderDetail(ref: string, detail: EnvironmentCostDetail): string {
  const c = detail.currency;
  const head = fields([
    ["environment", ref],
    ["now", detail.estimate ? hourlyLine({ hourly: detail.hourly, currency: c, pricingSource: detail.estimate.pricingSource, label: detail.estimate.label }) : `${money(detail.hourly, c, 4)}/hr (estimate)`],
    ["so far", `${money(detail.soFar, c)} (estimate)`],
    ["this month", money(detail.month, c)],
    ["billed", detail.billed ? `${money(detail.billed.amount, c)} through ${detail.billed.through} (${detail.billed.source})` : undefined],
    ["as of", detail.asOf],
  ]);
  if (!detail.intervals.length) return `${head}\n${ref} has no priced intervals: its provider does not price environments\n`;
  const rows = detail.intervals.map((interval) => [
    interval.startedAt.replace("T", " ").slice(0, 16),
    // The end's time alone when it is the same day.
    !interval.endedAt ? "now" : interval.endedAt.slice(0, 10) === interval.startedAt.slice(0, 10) ? interval.endedAt.slice(11, 16) : interval.endedAt.replace("T", " ").slice(0, 16),
    interval.level ? `${interval.state} (${interval.level})` : interval.state,
    `${money(interval.computeRate + interval.storageRate * interval.diskGb, c, 4)}/hr`,
    money(interval.amount, c, 4),
  ]);
  return `${head}\n${table(["from (UTC)", "to", "state", "rate", "amount"], rows)}`;
}

const lineRows = (lines: readonly CostLine[], c: string) => lines.map((line) => [line.key, money(line.accrued, c), money(line.forecast, c), line.billed === undefined ? "" : money(line.billed, c)]);
const lineHeader = (first: string, billed: boolean) => (billed ? [first, "accrued", "forecast", "billed"] : [first, "accrued", "forecast"]);

function renderBudget(report: CostReport): string {
  const budget = report.budget;
  if (!budget) return "";
  return `budget    ${money(budget.amount, budget.currency)} a month · ${Math.round(budget.percent)}% used${budget.capped ? " · capped: new environments and resumes are refused" : ""}\n`;
}

/** A month's report; `whose` says whose rates the billed forecast is at. */
export function renderReport(report: CostReport, whose: "own" | "org" | "other" = "own"): string {
  const rates = whose === "org" ? "the org's" : whose === "other" ? "their" : "your";
  const c = report.currency;
  const sources = report.sources.map((source) => SOURCE[source]).join(", ") || "no prices";
  const out = [
    `${report.month} for ${report.owner} (estimate, ${sources})\n`,
    fields([
      ["accrued", money(report.accrued, c)],
      ["forecast", `${money(report.forecast, c)} by the end of the month at today's rates`],
      ["billed", report.billed ? `${money(report.billed.amount, c)} through ${report.billed.through} (${report.billed.sources.join(", ")})` : undefined],
      ["billed by", report.billed?.forecast !== undefined ? `${money(report.billed.forecast, c)} by the end of the month at ${rates} rates` : undefined],
      ...(report.otherCurrencies ?? []).map((other): [string, string] => [
        `in ${other.currency}`,
        [
          ...(other.accrued || !other.billed ? [`${money(other.accrued, other.currency)} more, not added in (priced before the currency changed)`] : []),
          ...(other.billed ? [`${money(other.billed, other.currency)} billed, not added in`] : []),
        ].join("; "),
      ]),
    ]) + renderBudget(report),
    "\n",
    table(
      ["environment", "state", "hourly", "accrued", "forecast"],
      report.byEnvironment.map((line) => [line.name, line.state, `${money(line.hourly, c, 4)}${line.pricingSource ? "" : " (unpriced)"}`, money(line.accrued, c), money(line.forecast, c)]),
    ),
  ];
  const billed = report.byProvider.some((line) => line.billed !== undefined);
  if (report.byProvider.length > 1 || billed) out.push("\n", table(lineHeader("provider", billed), lineRows(report.byProvider, c)));
  if (report.byTemplate.length > 1) out.push("\n", table(lineHeader("template", false), lineRows(report.byTemplate, c)));
  if (report.byUser.length) out.push("\n", table(lineHeader("person", false), lineRows(report.byUser, c)));
  return out.join("");
}

const BudgetList = z.object({ items: z.array(BudgetStatus) });

const budgetListUsage = `usage: hangar budget list [--json]

Your monthly budget, your orgs' (as their admin), and for an operator admin
every one: how much is spent this month, the forecast, and whether its hard
cap is refusing new environments.
`;

async function budgetList(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, budgetListUsage);
  positionals(rest, [], budgetListUsage);
  const { items } = await clientFor(ctx).json(BudgetList, "GET", "/v1/budgets");
  if (values.json) ctx.out(json({ items }));
  else if (!items.length) ctx.err(`you have no budgets\n${next("hangar budget set user <amount>")}`);
  else
    ctx.out(
      table(
        ["budget", "amount", "spent", "used", "forecast", "cap"],
        items.map((b) => [`${b.kind}:${b.subject}`, money(b.amount, b.currency), money(b.spent, b.currency), `${Math.round(b.percent)}%`, money(b.forecast, b.currency), b.hardCap ? (b.capped ? "reached" : "hard") : "warn only"]),
      ),
    );
  return 0;
}

const budgetSetUsage = `usage: hangar budget set <scope> <amount> [options]

Set a monthly budget, in the deployment's currency. Each threshold warns once a
month (a console banner and the deployment's alert webhook); with --hard-cap,
new environments and resumes in its scope are refused once it is used up.
Running environments keep running unless the deployment's policy pauses them.

  <scope>                user (yours), user:<id>, org:<slug>, template:<name>
                         (an org's as its admin; another person's or a
                         template's as an operator admin)
  <amount>               a positive number like 50 (at most 1000000000)
  --thresholds <n,...>   percentages that warn (default 50,80,100; '' for
                         none)
  --hard-cap             refuse creates and resumes past 100%
  --no-hard-cap          warn only
  --json                 print the API's budget
  --                     ends the options: what follows is never one

Changing a budget keeps what you do not give: raising the amount keeps its
hard cap and thresholds.
`;

/** `user`, `user:<id>`, `org:<slug>` or `template:<name>`, as the API's `{kind}/{subject}`. */
async function budgetScope(ctx: Ctx, scope: string, usage: string): Promise<{ kind: string; subject: string }> {
  if (scope === "user") return { kind: "user", subject: (await clientFor(ctx).json(Me.loose(), "GET", "/v1/me")).id };
  const match = /^(user|org|template):(.+)$/.exec(scope);
  if (!match) throw new UsageError(`${scope} is not a scope: use user, user:<id>, org:<slug> or template:<name>`, usage);
  return { kind: match[1]!, subject: match[2]! };
}

const budgetPath = (scope: { kind: string; subject: string }) => `/v1/budgets/${scope.kind}/${encodeURIComponent(scope.subject)}`;

/** The most a budget can be: the API's limit, checked here so it is a usage error with the number. */
const MAX_AMOUNT = BudgetRequest.shape.amount.maxValue ?? 1e9;

async function budgetSet(argv: string[], ctx: Ctx): Promise<number> {
  // A negative amount reads as an option: say what it is instead of "unknown option -5". Only where the
  // amount goes (the second argument that is not an option or an option's value).
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--thresholds") i++;
    else if (!arg.startsWith("-") || /^-\d/.test(arg)) words.push(arg);
  }
  if (words[1] !== undefined && /^-\d/.test(words[1])) throw new UsageError(`${words[1]} is not an amount: give a positive number like 50`, budgetSetUsage);
  const { values, positionals: rest } = parse(argv, { thresholds: { type: "string" }, "hard-cap": { type: "boolean" }, "no-hard-cap": { type: "boolean" }, json: { type: "boolean" } }, budgetSetUsage);
  const [scopeText, amountText] = positionals(rest, ["scope", "amount"], budgetSetUsage);
  const amount = Number(amountText!.replace(/^\$/, ""));
  if (!(amount > 0) || !Number.isFinite(amount)) throw new UsageError(`${amountText} is not an amount: give a positive number like 50`, budgetSetUsage);
  if (amount > MAX_AMOUNT) throw new UsageError(`${amountText} is more than a budget can be (at most ${MAX_AMOUNT})`, budgetSetUsage);
  if (values["hard-cap"] && values["no-hard-cap"]) throw new UsageError("--hard-cap and --no-hard-cap: give one", budgetSetUsage);
  let thresholds: number[] | undefined;
  if (values.thresholds !== undefined) {
    thresholds = values.thresholds.trim() === "" ? [] : values.thresholds.split(",").map((each) => Number(each.trim().replace(/%$/, "")));
    if (thresholds.length > 10 || thresholds.some((n) => !Number.isInteger(n) || n < 1 || n > 1000)) throw new UsageError("--thresholds is a list of whole percentages like 50,80,100 (at most 10), or '' for none", budgetSetUsage);
  }
  const hardCap = values["hard-cap"] ? true : values["no-hard-cap"] ? false : undefined;
  const scope = await budgetScope(ctx, scopeText!, budgetSetUsage);
  // Only what was given: the broker keeps the rest as it was.
  const budget = await clientFor(ctx).json(BudgetStatus, "PUT", budgetPath(scope), { body: { amount, ...(thresholds ? { thresholds } : {}), ...(hardCap !== undefined ? { hardCap } : {}) } });
  if (values.json) ctx.out(json(budget));
  else {
    const warns = budget.thresholds.length ? `warns at ${budget.thresholds.join(", ")}%` : "no warnings";
    ctx.out(
      `${budget.kind}:${budget.subject} has a budget of ${money(budget.amount, budget.currency)} a month (${warns}${budget.hardCap ? ", hard cap" : ""})\n` +
        `${budget.month}: ${money(budget.spent, budget.currency)} spent, ${Math.round(budget.percent)}% used${budget.capped ? "; capped: new environments and resumes are refused" : ""}\n${next("hangar budget list")}`,
    );
  }
  return 0;
}

const budgetRemoveUsage = `usage: hangar budget remove <scope> [-y] [--json]

Remove a monthly budget: its warnings and its hard cap stop.

  <scope>      user, user:<id>, org:<slug> or template:<name>
  -y, --yes    do not ask (needed without a terminal)
`;

async function budgetRemove(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { yes: { type: "boolean", short: "y" }, json: { type: "boolean" } }, budgetRemoveUsage);
  const [scopeText] = positionals(rest, ["scope"], budgetRemoveUsage);
  if (!values.yes && interactive(ctx)) ctx.err(`This removes the budget for ${scopeText}.\n`);
  await confirmByName(ctx, scopeText!, values.yes, budgetRemoveUsage, `hangar budget remove ${scopeText}`);
  const scope = await budgetScope(ctx, scopeText!, budgetRemoveUsage);
  await clientFor(ctx).json(z.unknown(), "DELETE", budgetPath(scope));
  ctx.out(values.json ? json({ kind: scope.kind, subject: scope.subject, removed: true }) : `the budget for ${scope.kind}:${scope.subject} is removed\n${next("hangar budget list")}`);
  return 0;
}

export const costCommands: Command[] = [
  { path: ["cost"], args: "[<env>]", section: "Cost and storage", summary: "accrued and forecast cost, by environment and provider", usage: costUsage, run: cost },
  { path: ["currency"], args: "[set <code>|unset]", section: "Cost and storage", summary: "the currency amounts are shown in", usage: currencyUsage, run: currency },
  { path: ["budget", "list"], args: "", section: "Cost and storage", summary: "monthly budgets and how this month stands", usage: budgetListUsage, run: budgetList },
  { path: ["budget", "set"], args: "<scope> <amount>", section: "Cost and storage", summary: "set a monthly budget", usage: budgetSetUsage, run: budgetSet },
  { path: ["budget", "remove"], args: "<scope>", section: "Cost and storage", summary: "remove a monthly budget", usage: budgetRemoveUsage, run: budgetRemove },
];
