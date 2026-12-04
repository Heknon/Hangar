import { useState } from "react";
import type { BudgetStatus, Environment, Estimate, PricingSource } from "@hangar/protocol";
import { api } from "../lib/api.ts";
import { absoluteTime, hourly as plainHourly, relativeTime } from "../lib/format.ts";
import { useMoney } from "../lib/currency.tsx";
import { useResource } from "../lib/hooks.ts";
import { Link } from "../lib/router.tsx";
import { loadSession } from "../lib/session.ts";
import { Button, Callout, ErrorState, Loading } from "./ui.tsx";

/**
 * Cost in the console (next.md section 10). Every amount is an estimate from the provider's prices (or the
 * operator's rate card) and says which; what a cloud billed, where synced, is shown beside it, never instead.
 */

const SOURCE: Record<PricingSource, string> = { live: "the provider's current prices", bundled: "prices shipped with Hangar", ratecard: "your operator's rate card" };

/** A rate, or "nothing now" for a paused or deleted environment that costs nothing. */
export const rateText = (amount: number, currency: string, hourly = plainHourly) => (amount > 0 ? hourly(amount, currency) : "nothing now");

/** Where an amount comes from, in words: the source's own label when it has one ("sample prices as of 2026-11-01"). */
export const sourceText = (source: PricingSource, label?: string) => label ?? SOURCE[source];

/** "About $0.0427/hr while it runs, $31.17 a month if it never pauses; paused, from $0.0013/hr." For New environment, before Create. */
export function EstimateText({ estimate }: { estimate: Estimate }) {
  const { money, hourly } = useMoney();
  const c = estimate.currency;
  const cheapest = estimate.levels.length ? Math.min(...estimate.levels.map((level) => level.costHourly)) : undefined;
  const assumed = `${estimate.size.cpus} CPU, ${estimate.size.memoryGb} GB memory, ${estimate.size.diskGb} GB disk${estimate.size.sku ? ` (${estimate.size.sku})` : ""}`;
  return (
    <span>
      About <strong className="num">{hourly(estimate.costHourly, c)}</strong> while it runs ({money(estimate.estimatedMonthly, c)} a month if it never pauses)
      {cheapest !== undefined && <>; paused, from {hourly(cheapest, c)}</>}. Estimate for {assumed}, from {sourceText(estimate.pricingSource, estimate.label)}.
    </span>
  );
}

/** An environment's cost in its drawer: the rate now, so far and this month, and its ledger on request. */
export function CostSection({ env }: { env: Environment }) {
  const { money, hourly } = useMoney();
  const [open, setOpen] = useState(false);
  const cost = env.cost;
  if (!cost) {
    if (env.state === "deleted") return null;
    // Said, rather than left out or shown as $0.00.
    return (
      <section className="stack-sm">
        <h3 className="section-title">Cost</h3>
        <dl className="facts">
          <dt>Now</dt>
          <dd>
            <span>Not priced</span>
            <span className="muted">{env.unpriced ?? "its provider does not price environments, and no rate card covers it"}</span>
          </dd>
        </dl>
      </section>
    );
  }
  const c = cost.currency;
  return (
    <section className="stack-sm">
      <h3 className="section-title">Cost</h3>
      <dl className="facts">
        <dt>Now</dt>
        <dd>
          <span className="num">{rateText(cost.hourly, c, hourly)}</span>
          {cost.hourly > 0 && <span className="muted">{env.state === "paused" ? "while paused" : "while it runs"}</span>}
        </dd>
        <dt>So far</dt>
        <dd>
          <span className="num">{money(cost.soFar, c)}</span> <span className="muted">estimate</span>
          <span className="muted">{cost.month.toFixed(2) === cost.soFar.toFixed(2) ? "all of it this month" : `${money(cost.month, c)} of it this month`}</span>
        </dd>
      </dl>
      <p className="small muted">
        Estimate from {sourceText(cost.pricingSource, cost.label)}, as of {relativeTime(cost.asOf)}. <Link href="/costs">All your costs</Link>
      </p>
      {open ? <Ledger envId={env.envId} /> : (
        <div>
          <Button size="sm" variant="ghost" icon="history" onClick={() => setOpen(true)}>
            Show the ledger
          </Button>
        </div>
      )}
    </section>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** Each state the environment was in, newest first: its rate and what it came to. */
function Ledger({ envId }: { envId: string }) {
  const { money, hourly } = useMoney();
  const ledger = useResource(() => api.costs.environment(envId), [envId]);
  if (ledger.error !== undefined && !ledger.data) return <ErrorState error={ledger.error} onRetry={ledger.reload} />;
  if (!ledger.data) return <Loading label="Loading the ledger" />;
  const { currency: c, intervals, billed } = ledger.data;
  return (
    <div className="stack-sm">
      <div className="table-wrap">
        <table className="table ledger-table">
          <caption className="sr-only">The cost ledger: one row per state</caption>
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col" className="hide-sm">
                To
              </th>
              <th scope="col">State</th>
              <th scope="col" className="num hide-sm">
                Rate
              </th>
              <th scope="col" className="num">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {intervals.map((interval) => (
              <tr key={interval.startedAt}>
                <td className="nowrap" title={absoluteTime(interval.startedAt)}>
                  {when(interval.startedAt)}
                </td>
                <td className="nowrap hide-sm">{interval.endedAt ? <span title={absoluteTime(interval.endedAt)}>{when(interval.endedAt)}</span> : "now"}</td>
                <td>{interval.level ? `${interval.state} (${interval.level})` : interval.state}</td>
                <td className="num nowrap hide-sm">{hourly(interval.computeRate + interval.storageRate * interval.diskGb, c)}</td>
                <td className="num nowrap">{money(interval.amount, c, 4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {billed && (
        <p className="small muted">
          Billed by the cloud: {money(billed.amount, c)} through {billed.through} ({billed.source}).
        </p>
      )}
    </div>
  );
}

/** The budget that most needs saying: a reached hard cap, else the highest threshold passed. Your own and your orgs'. */
export function pressingBudget(budgets: readonly BudgetStatus[], me: string | undefined): BudgetStatus | undefined {
  const mine = budgets.filter((b) => (b.kind === "user" && b.subject === me) || b.kind === "org");
  return mine.filter((b) => b.capped || b.reached.length).sort((a, b) => Number(b.capped) - Number(a.capped) || b.percent - a.percent)[0];
}

export const budgetName = (budget: Pick<BudgetStatus, "kind" | "subject">, me?: string) =>
  budget.kind === "user" ? (budget.subject === me ? "Your monthly budget" : `${budget.subject}'s monthly budget`) : budget.kind === "org" ? `The ${budget.subject} org's monthly budget` : `The ${budget.subject} template's monthly budget`;

/** What a budget's state means, in one callout: used up and capping, or past a warning threshold. */
export function BudgetCallout({ budget, link = true }: { budget: BudgetStatus; link?: boolean }) {
  const { money } = useMoney();
  const me = loadSession()?.user.id;
  const c = budget.currency;
  const spent = `${money(budget.spent, c)} of ${money(budget.amount, c)}`;
  const next = link ? (
    <>
      {" "}
      <Link href={budget.kind === "org" ? `/costs?org=${encodeURIComponent(budget.subject)}` : "/costs"}>See what it went on</Link>.
    </>
  ) : null;
  if (budget.capped)
    return (
      <Callout tone="bad" title={`${budgetName(budget, me)} is used up`}>
        {spent} spent this month. New environments and resumes are refused until the month ends or the budget is raised; running ones keep running.{next}
      </Callout>
    );
  return (
    <Callout tone="warn" title={`${budgetName(budget, me)} is ${Math.round(budget.percent)}% used`}>
      {spent} spent this month; at today's rates the month ends at {money(budget.forecast, c)}.{next}
    </Callout>
  );
}

/** The banner on Environments: shown only when a budget of yours (or your org's) passed a threshold. */
export function BudgetBanner() {
  const budgets = useResource(() => api.budgets.list(), []);
  const pressing = budgets.data ? pressingBudget(budgets.data, loadSession()?.user.id) : undefined;
  return pressing ? <BudgetCallout budget={pressing} /> : null;
}
