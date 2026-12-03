import { useId, useState, type FormEvent } from "react";
import type { BudgetKind, BudgetStatus, CostLine, CostReport } from "@hangar/protocol";
import { api, isApiError, type ApiError } from "../lib/api.ts";
import { money, monthName, recentMonths } from "../lib/format.ts";
import { useResource } from "../lib/hooks.ts";
import { Link, setQuery, useLocation } from "../lib/router.tsx";
import { loadSession } from "../lib/session.ts";
import { BudgetCallout, rateText, sourceText } from "../components/Cost.tsx";
import { capitalize } from "../lib/pauseWords.ts";
import { Button, Checkbox, Empty, ErrorState, Field, Loading, PageHeader, Segmented, Select, StateBadge, TextInput, useToast } from "../components/ui.tsx";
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
  const orgs = useResource(() => api.orgs.list(), []);
  const report = useResource(() => api.costs.report({ month, org }), [month, org]);
  const adminOf = (orgs.data ?? []).filter((o) => o.role !== "member");
  const months = recentMonths();

  return (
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
      </div>
      {report.error !== undefined && !report.data ? (
        <ErrorState error={report.error} onRetry={report.reload} />
      ) : !report.data ? (
        <Loading label="Loading costs" />
      ) : (
        <Report report={report.data} current={!month || month === months[0]} org={org} onBudget={report.reload} />
      )}
    </div>
  );
}

export function Report({ report, current, org, onBudget }: { report: CostReport; current: boolean; org: string | undefined; onBudget: () => void }) {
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
          <span className="muted">{current ? `in ${monthName(report.month)}` : monthName(report.month)}</span>
        </dd>
        {current && (
          <>
            <dt>Forecast</dt>
            <dd>
              <span className="num cost-amount">{money(report.forecast, c)}</span>
              <span className="muted">by the end of the month, if what runs now keeps running</span>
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
                {report.billed.forecast !== undefined && current ? `, ${money(report.billed.forecast, c)} forecast` : ""} ({report.billed.sources.join(", ")})
              </span>
            </dd>
          </>
        )}
        {report.byEnvironment.length > 0 && (
          <>
            <dt>Prices</dt>
            <dd>{report.sources.length ? capitalize(report.sources.map((s) => sourceText(s)).join("; ")) : <span className="muted">None of these environments is priced</span>}</dd>
          </>
        )}
      </dl>

      <BudgetSection report={report} org={org} onChange={onBudget} />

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

function EnvironmentTable({ report, billed, current }: { report: CostReport; billed: boolean; current: boolean }) {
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
              <td className="num nowrap hide-sm">{line.pricingSource ? rateText(line.hourly, c) : <span className="muted">not priced</span>}</td>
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
  const c = budget.currency;
  const tone = budget.capped ? "bad" : budget.reached.length ? "warn" : "ok";
  return (
    <div className="budget">
      <div className="budget-line">
        <span>
          <span className="num">{money(budget.spent, c)}</span> of <span className="num">{money(budget.amount, c)}</span>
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
  const amountProblem = amount && !(parsedAmount > 0) ? "A positive amount, like 50" : undefined;
  const thresholdProblem = parsedThresholds.some((t) => !Number.isInteger(t) || t < 1 || t > 1000) ? "Whole percentages, like 50, 80, 100" : undefined;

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
        <Field label="Amount per month" htmlFor={`${id}-amount`} error={amountProblem ?? (error?.path === "amount" ? error.message : undefined)}>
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
      {error && error.path !== "amount" && <p className="field-error">{error.message}</p>}
      <div className="form-actions">
        {budget && (
          <Button variant="ghost" busy={busy === "remove"} onClick={remove}>
            Remove budget
          </Button>
        )}
        <Button onClick={() => onDone(false)}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy === "save"} disabled={!(parsedAmount > 0) || !!thresholdProblem}>
          Save budget
        </Button>
      </div>
    </form>
  );
}
