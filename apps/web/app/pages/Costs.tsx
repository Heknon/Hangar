import { Fragment, useId, useState, type FormEvent } from "react";
import { CostMonth, type BudgetKind, type BudgetStatus, type CostLine, type CostReport } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { monthName, recentMonths } from "../lib/format.ts";
import { CurrencyProvider, useCurrency, useMoney } from "../lib/currency.tsx";
import { useResource } from "../lib/hooks.ts";
import { Link, setQuery, useLocation } from "../lib/router.tsx";
import { loadSession } from "../lib/session.ts";
import { BudgetCallout, rateText, sourceText } from "../components/Cost.tsx";
import { capitalize } from "../lib/pauseWords.ts";
import { Button, Checkbox, Empty, ErrorState, Field, Loading, PageHeader, Segmented, Select, StateBadge, TextInput, useToast } from "../components/ui.tsx";

/** The most a budget can be: the API's limit. */
const MAX_BUDGET = 1e9;
import type { State } from "@hangar/protocol";

type GroupBy = "environment" | "provider" | "template" | "person";

/**
 * Costs (next.md section 10): a month of what your environments cost, or an org's for its admins, by
 * environment, provider, template and person; the budget beside it. Amounts are estimates and say whose prices.
 */
export function CostsPage() {
  const { query } = useLocation();
  const month = query.get("month") ?? undefined;
  const org = query.get("org") ?? undefined;
  // A month in the address that is not one (an edited link): said, rather than the API's refusal.
  const badMonth = month !== undefined && !CostMonth.safeParse(month).success;
  const orgs = useResource(() => api.orgs.list(), []);
  const report = useResource(() => (badMonth ? new Promise<CostReport>(() => {}) : api.costs.report({ month, org })), [month, org, badMonth]);
  const adminOf = (orgs.data ?? []).filter((o) => o.role !== "member");
  const months = recentMonths();

  return (
    <CurrencyProvider org={org}>
      <div className="page">
        <PageHeader
          title="Costs"
          description="What your environments cost each month. Amounts are estimates from each provider's prices; where a cloud's billing is synced, what it billed is shown beside them."
        />
        <div className="filter-bar">
          {(adminOf.length > 0 || org) && (
            <Select aria-label="Whose costs" className="filter-select" value={org ?? ""} onChange={(e) => setQuery({ org: e.target.value || undefined })}>
              <option value="">Yours</option>
              {adminOf.map((o) => (
                <option key={o.slug} value={o.slug}>
                  {o.name} (org)
                </option>
              ))}
              {org && !adminOf.some((o) => o.slug === org) && <option value={org}>{org} (org)</option>}
            </Select>
          )}
          <Select aria-label="Month" className="filter-select" value={month ?? months[0]} onChange={(e) => setQuery({ month: e.target.value === months[0] ? undefined : e.target.value })}>
            {months.map((m) => (
              <option key={m} value={m}>
                {monthName(m)}
              </option>
            ))}
          </Select>
          <DisplayCurrencySelect org={org && adminOf.some((o) => o.slug === org) ? org : undefined} />
        </div>
        {badMonth ? (
          <BadMonth month={month} />
        ) : report.error !== undefined && !report.data ? (
          <ErrorState error={report.error} onRetry={report.reload} />
        ) : !report.data ? (
          <Loading label="Loading costs" />
        ) : (
          <Report report={report.data} current={!month || month === months[0]} org={org} onBudget={report.reload} />
        )}
      </div>
    </CurrencyProvider>
  );
}

/** Currencies offered to show amounts in besides those the rates know: the common ones. */
const COMMON_CURRENCIES = ["USD", "EUR", "GBP"];

/**
 * The currency amounts are shown in: the person's own, or an org's (its admins choose it). Amounts stay in US
 * dollars; converted ones are marked ≈.
 */
export function DisplayCurrencySelect({ org }: { org: string | undefined }) {
  const { view, reload } = useCurrency();
  const toast = useToast();
  if (!view) return null;
  const known = Object.keys(view.rates?.perUsd ?? {});
  const options = [...new Set([...COMMON_CURRENCIES, ...known, view.display])].sort();
  const chosen = view.displayFrom === (org ? "org" : "user") ? view.display : "";
  const choose = async (value: string) => {
    try {
      await (org ? api.currency.putOrg(org, value || null) : api.currency.putMine(value || null));
      reload();
    } catch (error) {
      toast.error(error);
    }
  };
  return (
    <Select aria-label="Show amounts in" className="filter-select" value={chosen} onChange={(e) => void choose(e.target.value)} title={view.rates ? `Converted from ${view.base} at ${view.rates.source === "ecb" ? "the ECB's reference rates" : "your operator's rates"} of ${view.rates.asOf}` : "No exchange rates: amounts show as they are"}>
      <option value="">{org ? `Each member's own (${view.base} by default)` : `Default (${view.display})`}</option>
      {options.map((code) => (
        <option key={code} value={code} disabled={code !== view.base && !known.includes(code)}>
          {code}
        </option>
      ))}
    </Select>
  );
}

/** The address names a month that is not one. */
export function BadMonth({ month }: { month: string }) {
  return (
    <Empty title={`${month} is not a month`} action={<Button onClick={() => setQuery({ month: undefined })}>Show this month</Button>}>
      <p>Months look like 2026-11. Pick one above, or go back to this one.</p>
    </Empty>
  );
}

export function Report({ report, current, org, onBudget }: { report: CostReport; current: boolean; org: string | undefined; onBudget: () => void }) {
  const { money } = useMoney();
  const c = report.currency;
  const [groupBy, setGroupBy] = useState<GroupBy>("environment");
  const groups: { value: GroupBy; label: string }[] = [
    { value: "environment", label: "Environment" },
    { value: "provider", label: "Provider" },
    { value: "template", label: "Template" },
    ...(report.byUser.length ? [{ value: "person" as const, label: "Person" }] : []),
  ];
  const by = groups.some((g) => g.value === groupBy) ? groupBy : "environment";
  const billed = report.billed !== undefined;
  return (
    <>
      <dl className="facts cost-summary">
        <dt>{current ? "So far" : "Total"}</dt>
        <dd>
          <span className="num cost-amount">{money(report.accrued, c)}</span>
          <span className="muted">{current ? `estimate, in ${monthName(report.month)}` : `estimate, ${monthName(report.month)}`}</span>
        </dd>
        {current && (
          <>
            <dt>Forecast</dt>
            <dd>
              <span className="num cost-amount">{money(report.forecast, c)}</span>
              <span className="muted">estimate, by the end of the month, if what runs now keeps running</span>
            </dd>
          </>
        )}
        {report.billed && (
          <>
            <dt>Billed</dt>
            <dd>
              <span className="num">{money(report.billed.amount, c)}</span>
              <span className="muted">
                through {report.billed.through}
                {report.billed.forecast !== undefined && current ? `, ${money(report.billed.forecast, c)} by the end of the month at ${org ? "the org's" : "your"} rates` : ""} ({report.billed.sources.join(", ")})
              </span>
            </dd>
          </>
        )}
        {report.byEnvironment.length > 0 && (
          <>
            <dt>Prices</dt>
            <dd>{priceNames(report) ? capitalize(priceNames(report)!) : <span className="muted">None of these environments is priced</span>}</dd>
          </>
        )}
        {report.otherCurrencies?.map((other) => (
          <Fragment key={other.currency}>
            <dt>In {other.currency}</dt>
            <dd>
              {(other.accrued > 0 || !other.billed) && (
                <>
                  <span className="num">{money(other.accrued, other.currency)}</span>
                  <span className="muted">more, not added in: priced before the deployment changed currency</span>
                </>
              )}
              {!!other.billed && (
                <>
                  <span className="num">{money(other.billed, other.currency)}</span>
                  <span className="muted">billed, not added in: the cloud bills in {other.currency}</span>
                </>
              )}
            </dd>
          </Fragment>
        ))}
      </dl>

      {/* A budget is this month's: a past month shows none, rather than this month's standing. */}
      {current && <BudgetSection report={report} org={org} onChange={onBudget} />}

      <section className="stack-sm">
        <div className="section-head">
          <h2 className="section-title">Breakdown</h2>
          {report.byEnvironment.length > 0 && <Segmented label="Group by" value={by} options={groups} onChange={setGroupBy} />}
        </div>
        {report.byEnvironment.length === 0 ? (
          <Empty
            title={`Nothing cost anything ${current ? "yet this month" : `in ${monthName(report.month)}`}`}
            action={
              current ? (
                <Link className="btn btn-secondary" href="/environments?new=1">
                  New environment
                </Link>
              ) : (
                <Button onClick={() => setQuery({ month: undefined })}>Show this month</Button>
              )
            }
          >
            <p>
              {current
                ? "Environments start costing once they are created on a provider that prices them. New environment shows the rate before you create one."
                : "Pick another month above, or go back to this one."}
            </p>
          </Empty>
        ) : by === "environment" ? (
          <EnvironmentTable report={report} billed={billed} current={current} />
        ) : (
          <LineTable first={groups.find((g) => g.value === by)!.label} lines={by === "provider" ? report.byProvider : by === "template" ? report.byTemplate : report.byUser} currency={c} billed={billed} current={current} />
        )}
      </section>
    </>
  );
}

/** The prices used, by their own labels ("sample prices as of 2026-11-01"), else by source. */
function priceNames(report: CostReport): string | undefined {
  const names = [...new Set(report.byEnvironment.filter((line) => line.pricingSource).map((line) => line.label ?? sourceText(line.pricingSource!)))];
  return names.length ? names.join("; ") : undefined;
}

function EnvironmentTable({ report, billed, current }: { report: CostReport; billed: boolean; current: boolean }) {
  const { money, hourly } = useMoney();
  const c = report.currency;
  return (
    <div className="table-wrap">
      <table className="table cost-table">
        <thead>
          <tr>
            <th scope="col">Environment</th>
            <th scope="col" className="hide-sm">
              State
            </th>
            <th scope="col" className="num hide-sm">
              Rate now
            </th>
            <th scope="col" className="num">
              {current ? "So far" : "Total"}
            </th>
            {current && (
              <th scope="col" className="num">
                Forecast
              </th>
            )}
            {billed && (
              <th scope="col" className="num hide-sm">
                Billed
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {report.byEnvironment.map((line) => (
            <tr key={line.envId}>
              <td>
                <Link className="cell-main" href={`/environments/${encodeURIComponent(line.envId)}`}>
                  {line.name}
                </Link>
                <div className="cell-sub">
                  <span className="show-sm">{capitalize(line.state)} · </span>
                  {[line.provider, line.template, line.createdBy].filter(Boolean).join(" · ")}
                  {!line.pricingSource && " · not priced"}
                </div>
              </td>
              <td className="hide-sm">
                <StateBadge state={line.state as State} />
              </td>
              <td className="num nowrap hide-sm">{line.pricingSource ? rateText(line.hourly, c, hourly) : <span className="muted">not priced</span>}</td>
              <td className="num nowrap">{money(line.accrued, c)}</td>
              {current && <td className="num nowrap">{money(line.forecast, c)}</td>}
              {billed && <td className="num nowrap hide-sm">{line.billed === undefined ? <span className="muted">none yet</span> : money(line.billed, c)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LineTable({ first, lines, currency: c, billed, current }: { first: string; lines: CostLine[]; currency: string; billed: boolean; current: boolean }) {
  const { money } = useMoney();
  return (
    <div className="table-wrap">
      <table className="table cost-table">
        <thead>
          <tr>
            <th scope="col">{first}</th>
            <th scope="col" className="num">
              {current ? "So far" : "Total"}
            </th>
            {current && (
              <th scope="col" className="num">
                Forecast
              </th>
            )}
            {billed && (
              <th scope="col" className="num">
                Billed
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.key}>
              <td>{line.key || <span className="muted">none</span>}</td>
              <td className="num nowrap">{money(line.accrued, c)}</td>
              {current && <td className="num nowrap">{money(line.forecast, c)}</td>}
              {billed && <td className="num nowrap">{line.billed === undefined ? <span className="muted">none yet</span> : money(line.billed, c)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The month against its budget, and the budget itself, edited in place. */
function BudgetSection({ report, org, onChange }: { report: CostReport; org: string | undefined; onChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const budget = report.budget;
  const scope: { kind: BudgetKind; subject: string } = org ? { kind: "org", subject: org } : { kind: "user", subject: loadSession()?.user.id ?? report.owner };
  return (
    <section className="stack-sm" aria-labelledby="budget-title">
      <div className="section-head">
        <h2 className="section-title" id="budget-title">
          Monthly budget
        </h2>
        {budget && !editing && (
          <Button size="sm" variant="ghost" icon="edit" onClick={() => setEditing(true)}>
            Change
          </Button>
        )}
      </div>
      {budget && (budget.capped || budget.reached.length > 0) && <BudgetCallout budget={budget} link={false} />}
      {editing ? (
        <BudgetForm
          scope={scope}
          budget={budget}
          onDone={(changed) => {
            setEditing(false);
            if (changed) onChange();
          }}
        />
      ) : budget ? (
        <BudgetMeter budget={budget} />
      ) : (
        <div className="budget-none">
          <p className="muted">
            No budget. A budget warns you as the month's cost passes the thresholds you pick, and can refuse new environments once it is used up.
          </p>
          <Button size="sm" onClick={() => setEditing(true)}>
            Set a budget
          </Button>
        </div>
      )}
    </section>
  );
}

export function BudgetMeter({ budget }: { budget: BudgetStatus }) {
  const { money } = useMoney();
  const c = budget.currency;
  const tone = budget.capped ? "bad" : budget.reached.length ? "warn" : "ok";
  return (
    <div className="budget">
      <div className="budget-line">
        <span>
          <span className="num">{money(budget.spent, c)}</span> of <span className="num">{money(budget.amount, c)}</span> (estimate)
        </span>
        <span className={`state tone-${tone}`}>
          <span className="dot" aria-hidden="true" />
          {Math.round(budget.percent)}% used{budget.capped ? ", capped" : ""}
        </span>
      </div>
      <div className={`meter meter-${tone}`} role="meter" aria-label="Budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(budget.percent))}>
        <span style={{ width: `${Math.min(100, budget.percent)}%` }} />
        {budget.thresholds
          .filter((t) => t < 100)
          .map((t) => (
            <i key={t} style={{ left: `${t}%` }} aria-hidden="true" />
          ))}
      </div>
      <p className="small muted">
        Warns at {budget.thresholds.map((t) => `${t}%`).join(", ") || "no threshold"}.{" "}
        {budget.hardCap ? "Once used up, new environments and resumes are refused; running ones keep running." : "It only warns: nothing is refused when it is used up."}
      </p>
    </div>
  );
}

/** What is wrong with a budget's fields, in words, before it is sent. */
export function budgetProblems(amount: string, thresholds: string): { amount?: string; thresholds?: string } {
  const parsedAmount = Number(amount);
  const parsed = thresholds
    .split(",")
    .map((t) => t.trim().replace(/%$/, ""))
    .filter(Boolean)
    .map(Number);
  return {
    ...(amount && !(parsedAmount > 0) ? { amount: "A positive amount, like 50" } : parsedAmount > MAX_BUDGET ? { amount: "At most 1,000,000,000" } : {}),
    ...(parsed.some((t) => !Number.isInteger(t) || t < 1 || t > 1000) ? { thresholds: "Whole percentages, like 50, 80, 100" } : parsed.length > 10 ? { thresholds: "At most 10 thresholds" } : {}),
  };
}

/** The API's refusal of a budget, in the form's words rather than its validator's. */
export function budgetErrorText(error: ApiError): string {
  if (error.path === "amount") return "The amount must be a positive number, at most 1,000,000,000.";
  if (error.path?.startsWith("thresholds")) return "Warn at takes up to 10 whole percentages from 1 to 1000.";
  return error.message;
}

function BudgetForm({ scope, budget, onDone }: { scope: { kind: BudgetKind; subject: string }; budget: BudgetStatus | undefined; onDone: (changed: boolean) => void }) {
  const id = useId();
  const toast = useToast();
  const [amount, setAmount] = useState(budget ? String(budget.amount) : "");
  const [thresholds, setThresholds] = useState((budget?.thresholds ?? [50, 80, 100]).join(", "));
  const [hardCap, setHardCap] = useState(budget?.hardCap ?? false);
  const [busy, setBusy] = useState<"save" | "remove">();
  const [error, setError] = useState<ApiError>();
  const parsedAmount = Number(amount);
  const parsedThresholds = thresholds
    .split(",")
    .map((t) => t.trim().replace(/%$/, ""))
    .filter(Boolean)
    .map(Number);
  const problems = budgetProblems(amount, thresholds);
  const amountProblem = problems.amount;
  const thresholdProblem = problems.thresholds;

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy("save");
    setError(undefined);
    try {
      await api.budgets.put(scope.kind, scope.subject, { amount: parsedAmount, thresholds: parsedThresholds, hardCap });
      toast.ok("Budget saved");
      onDone(true);
    } catch (cause) {
      if (isApiError(cause)) setError(cause);
      else toast.error(cause);
    } finally {
      setBusy(undefined);
    }
  };
  const remove = async () => {
    setBusy("remove");
    try {
      await api.budgets.remove(scope.kind, scope.subject);
      toast.ok("Budget removed");
      onDone(true);
    } catch (cause) {
      toast.error(cause);
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <form className="stack-sm budget-form" onSubmit={save}>
      <div className="grid-2">
        <Field label="Amount per month" htmlFor={`${id}-amount`} error={amountProblem ?? (error?.path === "amount" ? budgetErrorText(error) : undefined)}>
          <TextInput id={`${id}-amount`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="50" autoFocus invalid={!!amountProblem} />
        </Field>
        <Field label="Warn at" htmlFor={`${id}-thresholds`} hint="Percentages of the amount, each once a month" error={thresholdProblem}>
          <TextInput id={`${id}-thresholds`} value={thresholds} onChange={(e) => setThresholds(e.target.value)} invalid={!!thresholdProblem} />
        </Field>
      </div>
      <Checkbox
        label="Refuse new environments and resumes once it is used up"
        hint="Running environments keep running. Without this, the budget only warns."
        checked={hardCap}
        onChange={setHardCap}
      />
      {error && error.path !== "amount" && <p className="field-error">{budgetErrorText(error)}</p>}
      <div className="form-actions">
        {budget && (
          <Button variant="ghost" busy={busy === "remove"} onClick={remove}>
            Remove budget
          </Button>
        )}
        <Button onClick={() => onDone(false)}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy === "save"} disabled={!(parsedAmount > 0) || !!amountProblem || !!thresholdProblem}>
          Save budget
        </Button>
      </div>
    </form>
  );
}
