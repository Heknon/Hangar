import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, mock } from "bun:test";
import type { BillingInvoice, BillingView } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realApi = { ...(await import("../lib/api.ts")) };
const { ApiError } = realApi;
let current: BillingView;
let invoices: () => Promise<BillingInvoice[]> = async () => [];
const get = mock(async (_slug: string) => current);
const checkout = mock(async (_slug: string, _interval: string) => ({ url: "https://checkout.paddle.test/c/1" }));
const portal = mock(async (_slug: string) => ({ url: "https://portal.paddle.test/p/1" }));
mock.module("../lib/api.ts", () => ({
  ...realApi,
  api: { ...realApi.api, billing: { get, checkout, portal, invoices: () => invoices(), invoice: async () => ({ url: "https://paddle.test/inv.pdf" }) } },
}));
const { BillingPage } = await import("./Billing.tsx");
const { ToastProvider } = await import("../components/ui.tsx");

const view = (extra: Partial<BillingView>): BillingView => ({
  org: "acme",
  payments: "paddle",
  plan: "team",
  status: "active",
  price: { currency: "USD", monthly: "5.00", yearlyPerMonth: "4.00" },
  seats: { members: 3 },
  quotas: { hostedStorageBytes: 100 * 1024 ** 3, webhookEndpoints: null },
  actions: { checkout: false, portal: true },
  ...extra,
});
const text = (element: Element | null) => {
  if (!element) return "";
  const parts: string[] = [];
  const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) parts.push(walk.currentNode.textContent ?? "");
  return parts.join(" ").replace(/\s+/g, " ").replace(/ ([,:])/g, "$1").trim();
};
/** The plan's facts as "Term: value" lines. */
const facts = () => [...host.querySelectorAll(".facts dt")].map((dt) => `${text(dt)}: ${text(dt.nextElementSibling)}`);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let root: Root | undefined;
let host: HTMLDivElement;
const render = async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ToastProvider><BillingPage slug="acme" /></ToastProvider>));
  await act(() => wait(10));
};
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => text(b) === label);

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  invoices = async () => [];
  for (const fn of [get, checkout, portal]) fn.mockClear();
});

describe("the Billing page", () => {
  it("shows the free beta with the price to come and nothing to buy", async () => {
    current = view({ payments: "none", status: "beta", actions: { checkout: false, portal: false } });
    await render();
    expect(facts()).toEqual([
      "Plan: Team",
      "Status: Free beta",
      "Price: Free during the beta. Team will be $5 per seat a month, or $4 per seat a month billed yearly.",
      "Seats: 3 members",
      "Storage: 100 GB of hosted storage, shared by the org",
      "Webhooks: Unlimited endpoints",
    ]);
    expect(text(host.querySelector(".callout"))).toContain("Nothing to pay");
    expect(button("Subscribe")).toBeUndefined();
    expect(host.querySelector("#invoices-title")).toBeNull();
  });

  it("prices a subscription for every member, yearly by default, and sends the browser to Paddle's checkout for the period picked", async () => {
    current = view({ plan: "personal", status: "none", seats: { members: 4 }, actions: { checkout: true, portal: false }, quotas: { hostedStorageBytes: 1024 ** 3, webhookEndpoints: 2 } });
    const assign = mock((_url: string) => undefined);
    const location = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...location, assign } });
    try {
      await render();
      expect(facts().slice(0, 2)).toEqual(["Plan: Personal", "Status: Not subscribed"]);
      expect(text(host.querySelector(".billing-total"))).toBe("4 seats at $4 a month, billed yearly: $192 a year, plus tax where it applies.");
      await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".segmented button")].find((b) => text(b) === "Monthly")!.click());
      expect(text(host.querySelector(".billing-total"))).toBe("4 seats at $5 a month: $20 a month, plus tax where it applies.");
      await act(async () => button("Subscribe")!.click());
      expect(checkout).toHaveBeenCalledWith("acme", "month");
      expect(assign).toHaveBeenCalledWith("https://checkout.paddle.test/c/1");
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: location });
    }
  });

  it("lists invoices with their cents and status, and says when the subscription renews", async () => {
    current = view({ subscription: { interval: "year", currentPeriodEnd: "2027-12-03T12:00:00Z", cancelAtPeriodEnd: false } });
    invoices = async () => [
      { id: "inv_2", billedAt: "2026-12-03T12:00:00Z", total: "6.00", currency: "USD", status: "past_due" },
      { id: "inv_1", billedAt: "2026-11-03T12:00:00Z", total: "230.40", currency: "USD", status: "paid" },
    ];
    await render();
    expect(facts()).toContain("Renews: December 3, 2027, billed yearly");
    expect([...host.querySelectorAll("tbody tr")].map(text)).toEqual(["Dec 3, 2026 $6.00 Past due PDF", "Nov 3, 2026 $230.40 Paid PDF"]);
    expect(text(button("Manage billing") ?? null)).toBe("Manage billing");
  });

  it("shows a lapsed subscription on the plan in force, Personal, read-only, with no renewal date", async () => {
    current = view({ plan: "personal", status: "lapsed", paymentFailed: true, quotas: { hostedStorageBytes: 1024 ** 3, webhookEndpoints: 2 }, subscription: { interval: "month", currentPeriodEnd: "2027-01-03T12:00:00Z", cancelAtPeriodEnd: false } });
    await render();
    expect(facts().slice(0, 2)).toEqual(["Plan: Personal", "Status: Read-only"]);
    expect(facts()).toContain("Webhooks: 2 endpoints");
    expect(facts().some((line) => line.startsWith("Renews"))).toBe(false);
    expect(text(host.querySelector(".callout"))).toContain("Team features are read-only");
  });

  it("calls a paused subscription Paused, on Personal, with Manage billing to resume it", async () => {
    current = view({ plan: "personal", status: "paused", subscription: { interval: "month", cancelAtPeriodEnd: false } });
    await render();
    expect(facts().slice(0, 2)).toEqual(["Plan: Personal", "Status: Paused"]);
    expect(text(host.querySelector(".callout"))).toContain("The subscription is paused");
    expect(button("Manage billing")).toBeDefined();
  });

  it("says a payment failed during the notice, with Manage billing, and never offers to subscribe an org that has", async () => {
    current = view({ status: "notice", paymentFailed: true, requiredFrom: "2027-03-03T09:00:00Z", subscription: { interval: "year", currentPeriodEnd: "2028-02-01T09:00:00Z", cancelAtPeriodEnd: false } });
    await render();
    expect(facts().slice(0, 2)).toEqual(["Plan: Team", "Status: Notice period"]);
    expect(text(host.querySelector(".callout"))).toBe("The last payment did not go through Everything keeps working until March 3, 2027, when Team needs a paid subscription. Update the card under Manage billing; Paddle retries the payment.");
    expect(button("Manage billing")).toBeDefined();
    expect(button("Subscribe")).toBeUndefined();
    expect(text(host)).not.toContain("Subscribe");
  });

  it("asks an org without a subscription to subscribe during the notice", async () => {
    current = view({ status: "notice", requiredFrom: "2027-03-03T09:00:00Z", actions: { checkout: true, portal: false } });
    await render();
    expect(text(host.querySelector(".callout"))).toContain("Team needs a subscription from March 3, 2027");
    expect(text(host.querySelector(".callout"))).toContain("Subscribe before that day");
    expect(button("Subscribe")).toBeDefined();
  });

  it("shows the broker's error with a retry when the plan cannot be read, and an empty list before the first invoice", async () => {
    get.mockImplementationOnce(async () => {
      throw new ApiError("backend_unavailable", "Paddle could not be reached; try again shortly", { status: 503, retryable: true });
    });
    current = view({ subscription: { interval: "month", cancelAtPeriodEnd: false } });
    await render();
    expect(text(host)).toContain("Paddle could not be reached; try again shortly");
    await act(async () => button("Try again")!.click());
    await act(() => wait(10));
    expect(text(host)).toContain("No invoices yet");
  });
});
