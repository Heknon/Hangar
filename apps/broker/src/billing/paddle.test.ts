import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BlockList } from "node:net";
import { HangarError } from "@hangar/protocol";
import { allowList } from "../broker/outbound.ts";
import { FakePaddle, paddleSignature } from "./paddle-fake.ts";
import { ORG_KEY, paddleProvider, type PaddleOptions } from "./paddle.ts";

/** The Paddle adapter against the fake of Paddle's API: every call Hangar makes, and webhook verification. */

const KEY = "pdl_sdbx_apikey_test0key0abcdef0123456789";
const SECRET = "pdl_ntfset_test0secret0abcdef0123";
const PRICES = { month: "pri_01teammonth", year: "pri_01teamyear" };
let fake: FakePaddle;
let clock = Date.parse("2027-01-10T10:00:00Z");

beforeAll(async () => {
  fake = new FakePaddle({ apiKey: KEY, webhookSecret: SECRET, prices: { [PRICES.month]: { interval: "month", unitCents: 500 }, [PRICES.year]: { interval: "year", unitCents: 4800 } }, now: () => clock });
  await fake.listen();
});
afterAll(() => fake.close());

const provider = (extra: Partial<PaddleOptions> = {}) =>
  paddleProvider({ apiUrl: fake.url, apiKey: () => KEY, apiKeyEnv: "PADDLE_API_KEY", webhookSecret: () => SECRET, prices: PRICES, toleranceSeconds: 30, allow: allowList(["127.0.0.1/32"]), now: () => clock, ...extra });

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as HangarError;
  }
  throw new Error("expected a failure");
};

describe("the Paddle adapter", () => {
  it("makes a checkout for the org's seats, monthly or yearly, carrying Hangar's org id", async () => {
    const url = await provider().checkout({ id: "org_0123abcd" }, "team", 3, "year").then((c) => c.url);
    expect(url).toStartWith("https://checkout.paddle.test/pay?_ptxn=txn_");
    const request = fake.requests.at(-1)!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/transactions");
    expect(request.headers["paddle-version"]).toBe("1");
    expect(request.body).toEqual({ items: [{ price_id: PRICES.year, quantity: 3 }], custom_data: { [ORG_KEY]: "org_0123abcd" }, collection_mode: "automatic" });
    // At least one seat, and the monthly price for monthly.
    await provider().checkout({ id: "org_0123abcd" }, "team", 0, "month").then((c) => c.url);
    expect((fake.requests.at(-1)!.body as { items: unknown }).items).toEqual([{ price_id: PRICES.month, quantity: 1 }]);
  });

  it("opens the customer portal, and changes the seats prorated", async () => {
    const sub = await fake.completeCheckout(await provider().checkout({ id: "org_seats" }, "team", 2, "month").then((c) => c.url));
    const portal = await provider().portalUrl(sub.customer_id, sub.id);
    expect(portal).toStartWith("https://customer-portal.paddle.test/");
    expect(fake.requests.at(-1)!.body).toEqual({ subscription_ids: [sub.id] });
    await provider().setSeats({ subscriptionRef: sub.id, interval: "month" }, 5);
    expect(fake.requests.at(-1)).toMatchObject({ method: "PATCH", path: `/subscriptions/${sub.id}`, body: { items: [{ price_id: PRICES.month, quantity: 5 }], proration_billing_mode: "prorated_immediately" } });
    expect(fake.subscriptions.get(sub.id)!.items[0]!.quantity).toBe(5);
  });

  it("verifies a webhook's signature and maps Paddle's events to Hangar's", async () => {
    const sub = await fake.completeCheckout(await provider().checkout({ id: "org_events" }, "team", 4, "year").then((c) => c.url));
    const created = fake.events.find((e) => e.event_type === "subscription.created" && e.data.id === sub.id)!;
    const body = Buffer.from(JSON.stringify(created));
    const event = await provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, body, clock / 1000) }, body);
    expect(event).toMatchObject({ type: "subscription.active", id: created.event_id, state: { subscriptionRef: sub.id, customerRef: sub.customer_id, orgId: "org_events", status: "active", interval: "year", seats: 4, cancelAtPeriodEnd: false } });
    await fake.failPayment(sub.id);
    const failed = fake.events.find((e) => e.event_type === "transaction.payment_failed")!;
    const failedBody = Buffer.from(JSON.stringify(failed));
    expect(await provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, failedBody, clock / 1000) }, failedBody)).toMatchObject({ type: "payment.failed", subscriptionRef: sub.id });
    await fake.cancel(sub.id, { scheduled: true });
    const scheduled = Buffer.from(JSON.stringify(fake.events.at(-1)));
    expect(await provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, scheduled, clock / 1000) }, scheduled)).toMatchObject({ type: "subscription.updated", state: { cancelAtPeriodEnd: true } });
    // Something Hangar has no use for is verified and ignored.
    await fake.updateCustomer(sub.customer_id, { name: "Someone Else" });
    const customer = Buffer.from(JSON.stringify(fake.events.at(-1)));
    expect(await provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, customer, clock / 1000) }, customer)).toMatchObject({ type: "ignored", providerType: "customer.updated" });
    // A refund approved or rejected (round 4, item 4): its subscription's refunds are read again.
    const sign = (event: unknown) => {
      const raw = Buffer.from(JSON.stringify(event));
      return provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, raw, clock / 1000) }, raw);
    };
    const adjustment = { id: "adj_01x", action: "refund", type: "full", transaction_id: "txn_01x", subscription_id: sub.id, status: "rejected" };
    expect(await sign({ event_id: "evt_01adj", event_type: "adjustment.updated", occurred_at: new Date(clock).toISOString(), data: adjustment })).toMatchObject({ type: "refund.updated", subscriptionRef: sub.id });
    expect(await sign({ event_id: "evt_01adj2", event_type: "adjustment.created", occurred_at: new Date(clock).toISOString(), data: adjustment })).toMatchObject({ type: "ignored", providerType: "adjustment.created" });
    expect(await sign({ event_id: "evt_01adj3", event_type: "adjustment.updated", occurred_at: new Date(clock).toISOString(), data: { ...adjustment, action: "credit" } })).toMatchObject({ type: "ignored" });
  });

  it("refuses a webhook with no signature, a wrong one, another secret's, a stale or future timestamp, or a changed body", async () => {
    const body = Buffer.from(JSON.stringify({ event_id: "evt_01abc", event_type: "subscription.updated", occurred_at: new Date(clock).toISOString(), data: {} }));
    const ts = clock / 1000;
    const cases: [string, Record<string, string>, Buffer][] = [
      ["no header", {}, body],
      ["not ts and h1", { "paddle-signature": "v1=abc" }, body],
      ["a wrong h1", { "paddle-signature": `ts=${ts};h1=${"0".repeat(64)}` }, body],
      ["a short h1", { "paddle-signature": `ts=${ts};h1=abcd` }, body],
      ["another secret", { "paddle-signature": paddleSignature("some-other-secret", body, ts) }, body],
      ["31 s old", { "paddle-signature": paddleSignature(SECRET, body, ts - 31) }, body],
      ["31 s ahead", { "paddle-signature": paddleSignature(SECRET, body, ts + 31) }, body],
      ["a changed body", { "paddle-signature": paddleSignature(SECRET, body, ts) }, Buffer.from(body.toString().replace("updated", "canceled"))],
    ];
    for (const [name, headers, sent] of cases) {
      const error = await errorOf(provider().verifyWebhook(headers, sent));
      expect([error.code, error.httpStatus], name).toEqual(["unauthorized", 401]);
    }
    // Within the tolerance it passes; while a secret is rotated, either signature does.
    expect((await provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, body, ts - 29) }, body)).id).toBe("evt_01abc");
    const rotated = `ts=${ts};h1=${paddleSignature("the-old-secret", body, ts).split("h1=")[1]};h1=${paddleSignature(SECRET, body, ts).split("h1=")[1]}`;
    expect((await provider().verifyWebhook({ "paddle-signature": rotated }, body)).id).toBe("evt_01abc");
  });

  it("lists every subscription changed since a time, across pages", async () => {
    // Strictly after everything the other tests changed.
    clock += 60_000;
    const before = new Date(clock);
    clock += 60_000;
    // More than one page of 200.
    for (let i = 0; i < 205; i++) await fake.completeCheckout(await provider().checkout({ id: `org_page${i}` }, "team", 1, "month").then((c) => c.url));
    clock += 60_000;
    const changed = await provider().listChangedSince(before);
    expect(changed.length).toBe(205);
    expect(fake.requests.filter((r) => r.path.startsWith("/subscriptions?")).length).toBeGreaterThanOrEqual(2);
    expect(await provider().listChangedSince(new Date(clock))).toEqual([]);
  }, 60_000);

  it("lists a subscription's invoices and links one, never another subscription's", async () => {
    const sub = await fake.completeCheckout(await provider().checkout({ id: "org_invoices" }, "team", 2, "year").then((c) => c.url));
    const other = await fake.completeCheckout(await provider().checkout({ id: "org_other" }, "team", 1, "year").then((c) => c.url));
    const invoices = await provider().invoices(sub.id);
    expect(invoices).toEqual([{ id: expect.stringMatching(/^txn_/), billedAt: expect.any(String), total: "115.20", currency: "USD", status: "paid" }]);
    expect(await provider().invoiceUrl(sub.id, invoices[0]!.id)).toContain("/invoices/");
    const otherInvoice = (await provider().invoices(other.id))[0]!.id;
    expect((await errorOf(provider().invoiceUrl(sub.id, otherInvoice))).code).toBe("not_found");
    expect((await errorOf(provider().invoiceUrl(sub.id, "../customers"))).code).toBe("not_found");
  });

  it("says what failed without Paddle's own words, and refuses an API on a private address broker.yaml does not allow", async () => {
    fake.failures.push({ match: /^POST \/transactions$/, status: 400, error: { type: "request_error", code: "bad_request", detail: "customer Ada Lovelace at 1 Engine Row is not allowed" } });
    const error = await errorOf(provider().checkout({ id: "org_x" }, "team", 1, "month").then((c) => c.url));
    expect(error.code).toBe("backend_unavailable");
    expect(error.message).toContain("bad_request");
    expect(error.message).not.toContain("Lovelace");
    expect((await errorOf(provider({ apiKey: () => "pdl_wrong" }).checkout({ id: "org_x" }, "team", 1, "month").then((c) => c.url))).message).toContain("check PADDLE_API_KEY");
    const refused = await errorOf(provider({ allow: new BlockList() }).checkout({ id: "org_x" }, "team", 1, "month").then((c) => c.url));
    expect([refused.code, refused.message]).toEqual(["backend_unavailable", expect.stringContaining("not a public address")]);
  });
});
