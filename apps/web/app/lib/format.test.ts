import { describe, expect, it } from "bun:test";
import { failureSummary, inDisplay, moneyIn } from "./format.ts";

describe("failureSummary", () => {
  it("names the step once and drops the repeated first line", () => {
    const summary = failureSummary({
      phase: "postCreateCommand",
      problem: { message: "postCreateCommand failed: postCreateCommand exited with status 1 after 38s", phase: "bootstrap:postCreateCommand" },
      message: "postCreateCommand exited with status 1 after 38s\n  error: Permission denied\n  log: /run/hangar/logs/x.log",
    });
    expect(summary).toEqual({ step: "postCreateCommand", text: "exited with status 1 after 38s", log: "error: Permission denied\nlog: /run/hangar/logs/x.log" });
  });

  it("keeps a status message that says something else", () => {
    const summary = failureSummary({ phase: "degraded", problem: { message: "Ran out of memory (limit 8 GB)", phase: "running" }, message: "unhealthy runtime: echo (crashing)" });
    expect(summary).toEqual({ text: "Ran out of memory (limit 8 GB)", log: "unhealthy runtime: echo (crashing)" });
  });

  it("works from the status message alone", () => {
    expect(failureSummary({ phase: "clone", message: "clone: git is not installed in the image" })).toEqual({ step: "clone", text: "git is not installed in the image" });
  });
});

describe("display currency", () => {
  const view = { display: "EUR", rates: { perUsd: { USD: 1, EUR: 0.8, GBP: 0.75 } } };
  it("converts dollars for showing, and says the amount was converted", () => {
    expect(inDisplay(10, "USD", view)).toEqual({ amount: 8, currency: "EUR", converted: true });
    expect(moneyIn(view).money(10)).toBe("≈€8.00");
    expect(moneyIn(view).hourly(0.05)).toBe("≈€0.0400/hr");
  });
  it("shows an amount as it is when there is nothing to convert, or no rate for it", () => {
    expect(moneyIn(undefined).money(10)).toBe("$10.00");
    expect(moneyIn({ display: "EUR" }).money(10)).toBe("$10.00");
    expect(moneyIn(view).money(10, "EUR")).toBe("€10.00");
    expect(moneyIn({ display: "JPY", rates: view.rates }).money(10)).toBe("$10.00");
    expect(moneyIn(view).money(10, "CHF")).toBe(new Intl.NumberFormat("en-US", { style: "currency", currency: "CHF" }).format(10));
  });
});
