import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, mock } from "bun:test";
import type { BudgetStatus, CostReport, Estimate } from "@hangar/protocol";
import { createClient } from "../lib/api.ts";
import { money, recentMonths } from "../lib/format.ts";
import { BudgetCallout, EstimateText, pressingBudget } from "../components/Cost.tsx";
import { billingText } from "../components/Pause.tsx";
import { BudgetMeter, Report } from "./Costs.tsx";

const budget: BudgetStatus = {
  kind: "user",
  subject: "alice",
  amount: 50,
  currency: "USD",
  thresholds: [50, 80, 100],
  hardCap: true,
  updatedBy: "alice",
  updatedAt: "2026-12-01T00:00:00Z",
  month: "2026-12",
  spent: 41.2,
  forecast: 63.5,
  percent: 82.4,
  reached: [50, 80],
  capped: false,
};

const report: CostReport = {
  owner: "alice",
  month: "2026-12",
  currency: "USD",
  accrued: 41.2,
  forecast: 63.5,
  sources: ["bundled"],
  byEnvironment: [
    { key: "env-1", envId: "env-1", name: "checkout-cache", provider: "aws", template: "perf", state: "ready", hourly: 0.0427, pricingSource: "bundled", accrued: 30.1, forecast: 50 },
    { key: "env-2", envId: "env-2", name: "docs-site", provider: "k3s", state: "paused", hourly: 0, accrued: 0, forecast: 0 },
  ],
  byProvider: [{ key: "aws", accrued: 30.1, forecast: 50 }],
  byTemplate: [{ key: "perf", accrued: 30.1, forecast: 50 }],
  byUser: [],
  budget,
};

const render = (r: CostReport, current = true) => renderToStaticMarkup(<Report report={r} current={current} org={undefined} onBudget={() => {}} />);

describe("costs", () => {
  it("shows the month so far and its forecast, labelled with the prices used, and each environment's rate", () => {
    const html = render(report);
    expect(html).toContain("$41.20");
    expect(html).toContain("by the end of the month, if what runs now keeps running");
    expect(html).toContain("Prices shipped with Hangar");
    expect(html).toContain("checkout-cache");
    expect(html).toContain("$0.0427/hr");
    // Not priced is said in words, not shown as a zero rate.
    expect(html).toMatch(/docs-site[\s\S]*not priced/);
    expect(html).not.toContain("Billed");
  });

  it("shows a past month's total without a forecast, and billed amounts where synced", () => {
    const html = render({ ...report, month: "2026-10", billed: { amount: 38.9, through: "2026-10-31", sources: ["aws-cost-explorer"] }, byEnvironment: report.byEnvironment.map((l, i) => (i ? l : { ...l, billed: 29.5 })) }, false);
    expect(html).toContain("Total");
    expect(html).not.toContain("Forecast");
    expect(html).toContain("$38.90");
    expect(html).toContain("aws-cost-explorer");
    expect(html).toContain("$29.50");
    expect(html).toContain("none yet");
  });

  it("names the next step when nothing cost anything", () => {
    const empty = render({ ...report, accrued: 0, forecast: 0, sources: [], byEnvironment: [], byProvider: [], byTemplate: [], budget: undefined });
    expect(empty).toContain("Nothing cost anything yet this month");
    expect(empty).toContain('href="/environments?new=1"');
    expect(empty).toContain("Set a budget");
    expect(render({ ...report, byEnvironment: [], budget: undefined }, false)).toContain("Show this month");
  });

  it("shows a budget as amounts, a percentage in words and a meter, and what its cap does", () => {
    const html = renderToStaticMarkup(<BudgetMeter budget={budget} />);
    expect(html).toContain("$41.20");
    expect(html).toContain("82% used");
    expect(html).toContain('aria-valuenow="82"');
    expect(html).toContain("new environments and resumes are refused");
    expect(renderToStaticMarkup(<BudgetMeter budget={{ ...budget, hardCap: false }} />)).toContain("It only warns");
  });

  it("calls out a budget past a threshold, and a reached cap with what is refused", () => {
    expect(renderToStaticMarkup(<BudgetCallout budget={budget} />)).toContain("is 82% used");
    const capped = renderToStaticMarkup(<BudgetCallout budget={{ ...budget, spent: 50.4, percent: 100.8, reached: [50, 80, 100], capped: true }} />);
    expect(capped).toContain("is used up");
    expect(capped).toContain("New environments and resumes are refused");
    expect(capped).toContain('href="/costs"');
    // Only your own and your orgs' budgets, the most pressing first.
    const org = { ...budget, kind: "org" as const, subject: "acme", capped: true };
    expect(pressingBudget([budget, org], "alice")).toBe(org);
    expect(pressingBudget([{ ...budget, subject: "bob" }], "alice")).toBeUndefined();
    expect(pressingBudget([{ ...budget, reached: [] }], "alice")).toBeUndefined();
  });

  it("says what an environment would cost before it is created, and what each pause level costs", () => {
    const estimate: Estimate = {
      currency: "USD",
      computeHourly: 0.0416,
      storageGbMonthly: 0.08,
      storageMonthly: 0.8,
      estimatedMonthly: 31.17,
      costHourly: 0.0427,
      pricingSource: "bundled",
      label: "sample prices as of 2026-11-01",
      updatedAt: "2026-11-01T00:00:00Z",
      size: { cpus: 2, memoryGb: 4, diskGb: 10, sku: "t3.medium" },
      levels: [{ level: "stop", computeHourly: 0, diskGb: 10, costHourly: 0.0011 }],
      notes: [],
    };
    const html = renderToStaticMarkup(<EstimateText estimate={estimate} />);
    expect(html).toContain("$0.0427/hr");
    expect(html).toContain("$31.17 a month if it never pauses");
    expect(html).toContain("paused, from $0.0011/hr");
    expect(html).toContain("2 CPU, 4 GB memory, 10 GB disk (t3.medium)");
    expect(html).toContain("sample prices as of 2026-11-01");
    expect(billingText({ billing: "storage", costHourly: 0.0011 })).toBe("storage billed (about $0.0011/hr)");
    expect(billingText({ billing: "none", costHourly: 0 })).toBe("nothing billed");
    expect(money(1.5, "EUR")).toBe("€1.50");
  });

  it("asks for a month or an org's report, and puts and removes budgets", async () => {
    const fetch = mock(async () => new Response(JSON.stringify(report), { status: 200 }));
    const client = createClient({ fetch, token: () => "hgs_x" });
    await client.costs.report({ month: "2026-11", org: "acme" });
    expect(fetch).toHaveBeenCalledWith("/v1/costs?month=2026-11&org=acme", expect.objectContaining({ method: "GET" }));
    fetch.mockImplementation(async () => new Response(JSON.stringify(budget), { status: 200 }));
    await client.budgets.put("org", "acme", { amount: 50, thresholds: [80], hardCap: true });
    expect(fetch).toHaveBeenCalledWith("/v1/budgets/org/acme", expect.objectContaining({ method: "PUT", body: JSON.stringify({ amount: 50, thresholds: [80], hardCap: true }) }));
    expect(recentMonths(Date.parse("2026-01-15T00:00:00Z"), 3)).toEqual(["2026-01", "2025-12", "2025-11"]);
  });
});
