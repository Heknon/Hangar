import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { BillingConflict, BillingInvoice, BillingRedirect, Environment } from "@islet/protocol";
import { capturingLogger } from "@islet/telemetry/testing";
import { api, tempDir, testConfig, testDb } from "../testkit.ts";
import { loadBilling } from "./index.ts";
import { acme, type Billed, cleanup, DAY, type Items, KEY, OTHER_PRICE, PRICES, setup } from "./testing.ts";

/**
 * What the first review of phase 8 proved, kept as regression tests: which org a subscription is for (only a
 * checkout Islet opened says so), one checkout at a time, conflicts kept for an operator, an org deleted while a
 * checkout is open, the owners' notice, and what an org without Team still lets its owners and admins do.
 */

afterEach(cleanup);
setDefaultTimeout(30_000);

const orgId = async (t: Billed, slug: string) => (await t.query("select id from orgs where slug = $1", [slug]))[0]!.id as string;
const subs = (t: Billed) => t.query("select org_id, subscription_ref, customer_ref, status, grace_until, state_at from subscriptions order by org_id");
const conflicts = async (t: Billed) => (await t.query("select kind, org_id, subscription_ref from billing_conflicts order by id")).map((r) => ({ kind: r.kind, org: r.org_id ?? undefined, sub: r.subscription_ref }));
const failedDeliveries = (t: Billed) => t.fake.deliveries.filter((d) => d.status !== 200);

/** A transaction made at Paddle by anyone holding the client-side token, with custom data of their choosing. */
async function outsideTransaction(t: Billed, customData: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${t.fake.url}/transactions`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "paddle-version": "1", "content-type": "application/json" },
    body: JSON.stringify({ items: [{ price_id: PRICES.month, quantity: 1 }], custom_data: customData }),
  });
  return ((await res.json()) as { data: { checkout: { url: string } } }).data.checkout.url;
}

const MALLORY = { email: "mallory@example.test", name: "Mallory Example", cardholder: "Mallory Example", address: { first_line: "1 Elsewhere Road", city: "Nowhere", postal_code: "00000", country_code: "US" } };

describe("which org a subscription is for (B1, B2, S2)", () => {
  it("B1: custom data naming an org binds nothing: only a checkout Islet opened does, and the recorded subscription stands", async () => {
    const t = await setup();
    await acme(t);
    const own = await t.subscribe();
    const acmeId = await orgId(t, "acme");
    t.advance(60_000);
    // Someone else buys Islet's price with Paddle.js (the client-side token is public), naming acme in custom data.
    const theirs = await t.fake.completeCheckout(await outsideTransaction(t, { islet_org: acmeId }), MALLORY);
    expect(failedDeliveries(t)).toEqual([]);
    expect((await subs(t)).map((r) => r.subscription_ref)).toEqual([own.id]);
    expect(await conflicts(t)).toEqual([{ kind: "unbound", org: undefined, sub: theirs.id }]);
    // acme's page, invoices and portal are still its own.
    expect((await t.view()).status).toBe("active");
    const invoices = (await t.carol<Items<BillingInvoice>>("GET", "/v1/orgs/acme/billing/invoices")).body.items;
    expect(invoices.length).toBeGreaterThan(0);
    expect(invoices.every((i) => t.fake.transactions.get(i.id)?.subscription_id === own.id)).toBe(true);
    await t.carol("POST", "/v1/orgs/acme/billing:portal");
    expect(t.fake.requests.findLast((r) => r.path.includes("portal-sessions"))!.path).toContain(own.customer_id);
    // Theirs ending ends nothing of acme's.
    t.advance(60_000);
    await t.fake.cancel(theirs.id);
    expect((await t.view()).status).toBe("active");
    // Nor does the reconcile bind it.
    t.fake.deliver = false;
    t.fake.subscriptions.get(theirs.id)!.updated_at = new Date(t.now()).toISOString();
    t.advance(2000);
    await t.sync();
    expect((await subs(t)).map((r) => r.subscription_ref)).toEqual([own.id]);
  });

  it("B2: two checkouts before either is paid are one: reused for the same period, canceled at Paddle for the other", async () => {
    const t = await setup();
    await acme(t);
    const [a, b] = await Promise.all([
      t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "year" }),
      t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "year" }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body.url).toBe(a.body.url);
    expect(t.fake.requests.filter((r) => r.method === "POST" && r.path === "/transactions")).toHaveLength(1);
    // The other period: the open one is canceled at Paddle first, so it can no longer be paid.
    const monthly = await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" });
    expect(monthly.status).toBe(200);
    expect(monthly.body.url).not.toBe(a.body.url);
    expect(t.fake.transactionOf(a.body.url).status).toBe("canceled");
    await expect(t.fake.completeCheckout(a.body.url)).rejects.toThrow(/canceled/);
    const sub = await t.fake.completeCheckout(monthly.body.url);
    await t.fake.settled();
    expect(failedDeliveries(t)).toEqual([]);
    expect((await subs(t)).map((r) => r.subscription_ref)).toEqual([sub.id]);
    expect((await t.view()).subscription?.interval).toBe("month");
  });

  it("B2: the reconcile never moves an org from one subscription to another", async () => {
    const t = await setup();
    await acme(t);
    const first = await t.subscribe();
    t.advance(60_000);
    await t.fake.cancel(first.id);
    t.advance(60_000);
    const second = await t.subscribe("month");
    expect((await subs(t)).map((r) => [r.subscription_ref, r.status])).toEqual([[second.id, "active"]]);
    // The first one changes again at Paddle (a late update of an ended one); its webhook is lost.
    t.fake.deliver = false;
    t.advance(60_000);
    t.fake.subscriptions.get(first.id)!.updated_at = new Date(t.now()).toISOString();
    t.advance(2000);
    await t.sync();
    expect((await subs(t)).map((r) => [r.subscription_ref, r.status])).toEqual([[second.id, "active"]]);
    expect((await t.view()).status).toBe("active");
  });

  it("S2: a recorded subscription whose custom data later names another org stays with its own, a conflict, answered 200", async () => {
    const logger = capturingLogger("islet-broker");
    const t = await setup({ logger });
    await acme(t);
    expect((await t.dave("POST", "/v1/orgs", { slug: "other", name: "Other" })).status).toBe(201);
    const [acmeId, otherId] = [await orgId(t, "acme"), await orgId(t, "other")];
    const sub = await t.subscribe();
    t.advance(1000);
    const changed = t.fake.subscriptions.get(sub.id)!;
    changed.custom_data = { islet_org: otherId };
    changed.updated_at = new Date(t.now()).toISOString();
    const event = await t.fake.emit("subscription.updated", changed);
    expect(t.fake.deliveries.at(-1)).toMatchObject({ eventId: event.event_id, status: 200 });
    expect((await subs(t)).map((r) => [r.org_id, r.subscription_ref])).toEqual([[acmeId, sub.id]]);
    expect(await conflicts(t)).toEqual([{ kind: "custom-data-mismatch", org: acmeId, sub: sub.id }]);
    // Again: a duplicate, still 200.
    expect((await t.fake.send(event)).status).toBe(200);
    // The operator's log says what kind of conflict; the ids are in the table, never in telemetry.
    const text = logger.text();
    expect(text).toContain("custom-data-mismatch");
    for (const id of [sub.id, sub.customer_id, otherId, acmeId]) expect(text).not.toContain(id);
  });
});

describe("an org deleted between checkout and payment (E5)", () => {
  it("deleting the org cancels its open checkout at Paddle, so it can no longer be paid", async () => {
    const t = await setup();
    await acme(t);
    const checkout = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body;
    expect((await t.carol("DELETE", "/v1/orgs/acme")).status).toBeLessThan(300);
    expect(t.fake.transactionOf(checkout.url).status).toBe("canceled");
    await expect(t.fake.completeCheckout(checkout.url)).rejects.toThrow(/canceled/);
    await t.fake.settled();
    expect(failedDeliveries(t)).toEqual([]);
    expect(await subs(t)).toEqual([]);
  });

  it("a checkout paid before the delete gets to it refuses the delete", async () => {
    const t = await setup();
    await acme(t);
    const checkout = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body;
    t.fake.deliver = false;
    await t.fake.completeCheckout(checkout.url);
    const refused = await t.carol("DELETE", "/v1/orgs/acme");
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect((await t.carol("GET", "/v1/orgs/acme")).status).toBe(200);
  });

  it("a subscription that still arrives for a deleted org is a conflict, and canceled at Paddle at once", async () => {
    const t = await setup();
    await acme(t);
    const acmeId = await orgId(t, "acme");
    const checkout = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body;
    // The org goes some way that does not close the checkout (a database edit, a replica that missed it).
    await t.query("update orgs set deleted_at = now() where id = $1", [acmeId]);
    const sub = await t.fake.completeCheckout(checkout.url);
    await t.fake.settled();
    expect(failedDeliveries(t)).toEqual([]);
    expect(await subs(t)).toEqual([]);
    expect(await conflicts(t)).toEqual([{ kind: "deleted-org", org: acmeId, sub: sub.id }]);
    expect(t.fake.subscriptions.get(sub.id)!.status).toBe("canceled");
    expect(t.fake.requests.some((r) => r.method === "POST" && r.path === `/subscriptions/${sub.id}/cancel`)).toBe(true);
    // Its cancellation's webhook, and the reconcile, change nothing more.
    t.advance(2000);
    await t.sync();
    expect(await conflicts(t)).toHaveLength(1);
  });
});

describe("what the provider says that Islet does not take (nits)", () => {
  it("an unknown status keeps the recorded one, as a conflict", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    t.advance(1000);
    const changed = t.fake.subscriptions.get(sub.id)!;
    await t.fake.emit("subscription.updated", { ...changed, status: "suspended_for_review", updated_at: new Date(t.now()).toISOString() });
    expect(failedDeliveries(t)).toEqual([]);
    expect((await subs(t)).map((r) => r.status)).toEqual(["active"]);
    expect((await conflicts(t)).map((c) => c.kind)).toEqual(["unknown-status"]);
    expect((await t.view()).status).toBe("active");
  });

  it("a subscription event without updated_at is taken as of when it occurred", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    t.advance(5000);
    const { updated_at: _, ...rest } = t.fake.subscriptions.get(sub.id)!;
    const event = await t.fake.emit("subscription.updated", { ...rest, scheduled_change: { action: "cancel", effective_at: rest.current_billing_period!.ends_at, resume_at: null } });
    expect(failedDeliveries(t)).toEqual([]);
    expect(new Date((await subs(t))[0]!.state_at as string).toISOString()).toBe(event.occurred_at);
    expect((await t.view()).subscription?.cancelAtPeriodEnd).toBe(true);
  });

  it("a payment that comes before its subscription is applied by the reconcile, not dropped", async () => {
    const t = await setup();
    await acme(t);
    t.fake.deliver = false;
    const sub = await t.subscribe();
    t.advance(1000);
    await t.fake.failPayment(sub.id);
    const failed = t.fake.events.find((e) => e.event_type === "transaction.payment_failed")!;
    expect((await t.fake.send(failed)).status).toBe(200);
    expect((await t.query("select pending from billing_webhook_events where event_id = $1", [failed.event_id]))[0]!.pending).toBe(true);
    t.advance(1000);
    const ran = await t.sync();
    expect(ran).toMatchObject({ ran: true, counts: { retried: 1 } });
    expect((await subs(t))[0]!.grace_until).not.toBeNull();
    expect((await t.query("select pending from billing_webhook_events where event_id = $1", [failed.event_id]))[0]!.pending).toBe(false);
  });

  it("a paused subscription is Paused, on Personal", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    t.advance(31 * DAY);
    await t.fake.pause(sub.id);
    expect(await t.view()).toMatchObject({ plan: "personal", status: "paused" });
  });

  it("webhooks may be 5 seconds old by default (Paddle's own)", async () => {
    expect(testConfig(tempDir(), { mode: "cloud", agents: { custody: "broker" }, billing: { payments: { provider: "paddle", paddle: { prices: PRICES } } } }).billing.payments).toMatchObject({ paddle: { toleranceSeconds: 5 } });
    const t = await setup();
    await acme(t);
    t.fake.deliver = false;
    await t.subscribe();
    const created = t.fake.events.find((e) => e.event_type === "subscription.created")!;
    const stale = await t.fake.send(created, { ts: Math.floor(t.now() / 1000) - 6 });
    expect(stale.status).toBe(401);
    expect((await t.fake.send(created, { ts: Math.floor(t.now() / 1000) - 4 })).status).toBe(200);
  });
});

describe("the payment link page (S3)", () => {
  it("opens the _ptxn checkout with Paddle.js from Paddle's CDN and the client-side token, under its own CSP", async () => {
    const t = await setup({ billing: { payments: { provider: "paddle", paddle: { prices: PRICES, clientToken: "test_0123456789abcdef01", environment: "sandbox" } } } });
    const page = await fetch(`${t.url}/v1/billing/paddle/pay?_ptxn=txn_01h0000000000000000000000`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-store");
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src 'nonce-");
    expect(csp).toContain("https://cdn.paddle.com");
    expect(csp).toContain("frame-src https://sandbox-buy.paddle.com");
    expect(csp).toContain("frame-ancestors 'none'");
    // Paddle.js loads its own stylesheet from Paddle's CDN (round 2, nit).
    expect(csp).toContain("style-src 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com;");
    const html = await page.text();
    expect(html).toContain('<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>');
    expect(html).toContain('Paddle.Environment.set("sandbox")');
    expect(html).toContain('token: "test_0123456789abcdef01"');
    // Every inline script carries the nonce the policy names.
    const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
    expect(html.match(/<script(?! src)[^>]*>/g)).toEqual([`<script nonce="${nonce}">`]);
  });

  it("says what is missing without a client-side token, and live Paddle frames from buy.paddle.com", async () => {
    const t = await setup({ billing: { payments: { provider: "paddle", paddle: { prices: PRICES, environment: "live" } } } });
    const page = await fetch(`${t.url}/v1/billing/paddle/pay`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-src https://buy.paddle.com;");
    const html = await page.text();
    expect(html).toContain("billing.payments.paddle.clientToken");
    expect(html).not.toContain("<script");
  });
});

describe("a failed payment during the notice (E6)", () => {
  it("keeps Team on and says the payment failed", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    t.advance(DAY);
    await t.fake.failPayment(sub.id);
    expect(await t.view()).toMatchObject({ plan: "team", status: "grace", paymentFailed: true });
    // Grace is over, the notice is not: Team stays on, the flag stays.
    t.advance(8 * DAY);
    expect(await t.view()).toMatchObject({ plan: "team", status: "notice", paymentFailed: true });
    await t.fake.recoverPayment(sub.id);
    const paid = await t.view();
    expect(paid.status).toBe("active");
    expect(paid.paymentFailed).toBeUndefined();
  });
});

describe("the owners' notice (E2, E3)", () => {
  const PADDLE = { payments: { provider: "paddle", paddle: { prices: PRICES } } };
  const quiet = { warn() {}, info() {}, error() {}, debug() {} } as never;
  const bill = (db: ReturnType<typeof testDb>, now: number, billing: Record<string, unknown>) =>
    loadBilling({
      config: testConfig(tempDir(), { mode: "cloud", agents: { custody: "broker" }, billing }),
      db,
      requireOrgRole: async () => {},
      audited: (async (_u: string, _a: string, fn: () => unknown) => fn()) as never,
      logger: quiet,
      env: {},
      now: () => now,
      ...(billing.payments ? { provider: { kind: "paddle" } as never } : {}),
    });
  const zones = async (billing: Awaited<ReturnType<typeof bill>>) => (await billing.entitlements.check({ userId: "u" }, "zones")).allowed;

  it("E2: payments off and on again: the notice starts over", async () => {
    const db = testDb();
    const t0 = Date.parse("2027-01-01T00:00:00Z");
    expect(await zones(await bill(db, t0, PADDLE))).toBe(true);
    expect(await zones(await bill(db, t0 + 31 * DAY, PADDLE))).toBe(false);
    expect(await zones(await bill(db, t0 + 100 * DAY, {}))).toBe(true);
    // On again on day 200: the owners get their 30 days again.
    const again = await bill(db, t0 + 200 * DAY, PADDLE);
    expect(await zones(again)).toBe(true);
    expect(await zones(await bill(db, t0 + 229 * DAY, PADDLE))).toBe(true);
    expect(await zones(await bill(db, t0 + 231 * DAY, PADDLE))).toBe(false);
  });

  it("E3: a day shown to owners is never brought earlier by a config edit", async () => {
    const db = testDb();
    const t0 = Date.parse("2027-01-01T00:00:00Z");
    await bill(db, t0, { ...PADDLE, requireSubscriptionFrom: "2027-06-01", noticeDays: 90 });
    const edited = await bill(db, Date.parse("2027-02-15T00:00:00Z"), { ...PADDLE, requireSubscriptionFrom: "2027-02-01", noticeDays: 30 });
    expect(await zones(edited)).toBe(true);
    expect(await zones(await bill(db, Date.parse("2027-05-31T23:00:00Z"), { ...PADDLE, noticeDays: 30 }))).toBe(true);
    expect(await zones(await bill(db, Date.parse("2027-06-01T00:00:01Z"), { ...PADDLE, noticeDays: 30 }))).toBe(false);
    // Later is always allowed.
    expect(await zones(await bill(db, Date.parse("2027-06-01T00:00:01Z"), { ...PADDLE, requireSubscriptionFrom: "2027-07-01" }))).toBe(true);
  });
});

describe("stale checkouts (round 2, item 2)", () => {
  const open = async (t: Billed, as: Billed["carol"], interval: "month" | "year" = "month") => {
    const made = await as<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval });
    expect(made.status).toBe(200);
    return made.body.url;
  };
  const adminBob = async (t: Billed) => expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);

  it("billing-sync cancels at Paddle a checkout older than a day, so an old link cannot buy later", async () => {
    const t = await setup();
    await acme(t);
    const url = await open(t, t.carol);
    t.advance(23 * 3_600_000);
    await t.sync();
    expect(t.fake.transactionOf(url).status).toBe("ready");
    t.advance(2 * 3_600_000);
    expect(await t.sync()).toMatchObject({ ran: true, counts: { checkoutsClosed: 1 } });
    expect(t.fake.transactionOf(url).status).toBe("canceled");
    await expect(t.fake.completeCheckout(url)).rejects.toThrow(/canceled/);
    expect(await t.query("select closed_at from billing_checkouts where closed_at is null")).toEqual([]);
  });

  it("an admin's open checkout is canceled when they leave the org, or are made a member", async () => {
    const t = await setup();
    await acme(t);
    await adminBob(t);
    const first = await open(t, t.bob);
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/bob")).status).toBe(200);
    expect(t.fake.transactionOf(first).status).toBe("canceled");
    // Back as an admin, then demoted.
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
    const second = await open(t, t.bob);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "member" })).status).toBe(200);
    expect(t.fake.transactionOf(second).status).toBe("canceled");
    // Carol's own is untouched by bob's changes.
    const carols = await open(t, t.carol);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/bob")).status).toBe(200);
    expect(t.fake.transactionOf(carols).status).toBe("ready");
  });

  it("one admin's open link is never handed to another: theirs is canceled and a new one opened", async () => {
    const t = await setup();
    await acme(t);
    await adminBob(t);
    const bobs = await open(t, t.bob);
    const carols = await open(t, t.carol);
    expect(carols).not.toBe(bobs);
    expect(t.fake.transactionOf(bobs).status).toBe("canceled");
    // Her own is hers again.
    expect(await open(t, t.carol)).toBe(carols);
  });

  it("no database lock is held while Paddle answers a checkout", async () => {
    const t = await setup();
    await acme(t);
    let release!: () => void;
    t.fake.holds.push({ match: /^POST \/transactions$/, until: new Promise<void>((resolve) => (release = resolve)) });
    const pending = t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" });
    while (!t.fake.requests.some((r) => r.method === "POST" && r.path === "/transactions")) await new Promise((resolve) => setTimeout(resolve, 10));
    // The org's row can be locked (a member change, a delete) while Paddle has the checkout.
    const locked = t.broker.store.db.transaction(async (tx) => (await tx.query("select id from orgs where slug = 'acme' for update")).rows.length);
    const answer = await Promise.race([locked, new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000))]);
    release();
    expect(answer).toBe(1);
    expect((await pending).status).toBe(200);
  });
});

describe("subscriptions made outside Islet's checkout: the operator's path (round 2, item 3)", () => {
  /** What support makes in Paddle's dashboard: a transaction for Islet's price, paid. */
  const dashboard = async (t: Billed, customData: Record<string, unknown> | undefined) => {
    const res = await fetch(`${t.fake.url}/transactions`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "paddle-version": "1", "content-type": "application/json" },
      body: JSON.stringify({ items: [{ price_id: PRICES.year, quantity: 3 }], ...(customData ? { custom_data: customData } : {}) }),
    });
    return t.fake.completeCheckout(((await res.json()) as { data: { checkout: { url: string } } }).data.checkout.url);
  };

  it("an operator admin lists the conflict, binds the subscription to the org once Islet has checked it at Paddle, and it is resolved", async () => {
    const t = await setup();
    await acme(t);
    t.advance(31 * DAY);
    const sub = await dashboard(t, { islet_org: await orgId(t, "acme") });
    expect((await t.view()).status).toBe("none");
    const listed = await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts");
    expect(listed.body.items).toMatchObject([{ kind: "unbound", subscription: sub.id }]);
    // Operators only: an org's owner is refused.
    for (const [method, path, body] of [["GET", "/v1/billing/conflicts"], ["POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "acme" }], ["POST", `/v1/billing/conflicts/${listed.body.items[0]!.id}:resolve`, {}]] as const) {
      expect((await t.carol(method, path, body)).status, path).toBe(403);
    }
    const bound = await t.root<{ org: string; subscription: string; status: string }>("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "acme" });
    expect([bound.status, bound.body]).toEqual([200, { org: "acme", subscription: sub.id, status: "active" }]);
    expect(await t.view()).toMatchObject({ plan: "team", status: "active", seats: { billed: 3 } });
    expect((await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts")).body.items).toEqual([]);
    expect((await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts?all=true")).body.items).toMatchObject([{ kind: "unbound", resolvedBy: "root" }]);
    // It stays bound: its next event and the reconcile keep it.
    t.advance(1000);
    await t.fake.failPayment(sub.id);
    expect(await t.view()).toMatchObject({ status: "grace", paymentFailed: true });
    // Never to a second org, and never one Paddle has canceled.
    expect((await t.dave("POST", "/v1/orgs", { slug: "other", name: "Other" })).status).toBe(201);
    expect((await t.root("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "other" })).status).toBe(409);
    const gone = await dashboard(t, undefined);
    t.advance(1000);
    await t.fake.cancel(gone.id);
    expect((await t.root("POST", `/v1/billing/subscriptions/${gone.id}:bind`, { org: "other" })).status).toBe(409);
    expect((await t.root("POST", "/v1/billing/subscriptions/sub_01nosuchone:bind", { org: "other" })).status).toBe(404);
  });

  it("an operator marks a conflict resolved", async () => {
    const t = await setup();
    await acme(t);
    await dashboard(t, { islet_org: await orgId(t, "acme") });
    const [conflict] = (await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts")).body.items;
    const resolved = await t.root<BillingConflict>("POST", `/v1/billing/conflicts/${conflict!.id}:resolve`, {});
    expect([resolved.status, resolved.body.resolvedBy]).toEqual([200, "root"]);
    expect((await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts")).body.items).toEqual([]);
    expect((await t.root("POST", "/v1/billing/conflicts/999999:resolve", {})).status).toBe(404);
  });

  it("the reconcile finds Islet's checkout of a subscription whose custom data names no org", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    // The buyer cleared the custom data (Paddle.js); the created event, which names the transaction, is lost.
    t.fake.transactionOf(url).custom_data = null;
    t.fake.deliver = false;
    const sub = await t.fake.completeCheckout(url);
    t.advance(2000);
    await t.sync();
    expect((await subs(t)).map((r) => r.subscription_ref)).toEqual([sub.id]);
    expect((await t.view()).status).toBe("active");
  });
});

describe("a deleted org's purchase is refunded (round 2, item 4)", () => {
  const deletedMidCheckout = async (t: Billed) => {
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    await t.query("update orgs set deleted_at = now() where slug = 'acme'");
    const sub = await t.fake.completeCheckout(url);
    await t.fake.settled();
    return { sub, txn: t.fake.transactionOf(url).id };
  };

  it("canceled and refunded in full at Paddle, the refund kept on its conflict", async () => {
    const t = await setup();
    const { sub, txn } = await deletedMidCheckout(t);
    expect(t.fake.subscriptions.get(sub.id)!.status).toBe("canceled");
    expect(t.fake.adjustments).toMatchObject([{ transaction_id: txn, subscription_id: sub.id }]);
    expect((await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts")).body.items).toMatchObject([{ kind: "deleted-org", subscription: sub.id, refund: `refund requested, awaiting the provider's approval: 1 payment (${txn})` }]);
    // Once: its later events and the reconcile refund nothing more.
    t.advance(2000);
    await t.sync();
    expect(t.fake.adjustments).toHaveLength(1);
  });

  it("a refund Paddle refuses is kept on the conflict, for support", async () => {
    const t = await setup();
    t.fake.failures.push({ match: /^POST \/adjustments$/, status: 400, error: { type: "request_error", code: "transaction_not_refundable", detail: "card scheme forbids refunds for Jane Example" } });
    const { sub, txn } = await deletedMidCheckout(t);
    expect(t.fake.subscriptions.get(sub.id)!.status).toBe("canceled");
    const [conflict] = (await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts")).body.items;
    expect(conflict!.refund).toBe(`refused by the provider: ${txn} (transaction_not_refundable); refund it by hand`);
    expect(conflict!.refund).not.toContain("Jane");
  });

  it("a delete racing a payment that Paddle no longer lets Islet cancel answers 409, the checkout just paid", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    t.fake.failures.push({ match: /^PATCH \/transactions\//, status: 400, error: { type: "request_error", code: "transaction_immutable", detail: "transaction is completed" } });
    const refused = await t.carol<{ error?: { code: string; message: string } }>("DELETE", "/v1/orgs/acme");
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect(refused.body.error?.message).toStartWith("acme's checkout has just been paid");
    expect((await t.carol("GET", "/v1/orgs/acme")).status).toBe(200);
    const sub = await t.fake.completeCheckout(url);
    expect((await subs(t)).map((r) => r.subscription_ref)).toEqual([sub.id]);
  });
});

describe("only Team's price binds (round 2, item 5)", () => {
  it("an Islet checkout paid at another price (the buyer changed its items) binds nothing: a price-mismatch conflict", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    // What Paddle.js's Checkout.updateItems does to the open transaction, with the public client-side token.
    t.fake.transactionOf(url).items = [{ price_id: OTHER_PRICE, quantity: 3 }];
    const sub = await t.fake.completeCheckout(url);
    t.advance(31 * DAY);
    expect(await t.view()).toMatchObject({ plan: "personal", status: "none" });
    expect(await subs(t)).toEqual([]);
    expect(await conflicts(t)).toEqual([{ kind: "price-mismatch", org: await orgId(t, "acme"), sub: sub.id }]);
    t.advance(2000);
    await t.sync();
    expect(await subs(t)).toEqual([]);
    // An operator cannot bind it either.
    expect((await t.root("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "acme" })).status).toBe(409);
  });
});

describe("an operator's bind never takes another org's purchase (round 3, item 3)", () => {
  it("refuses a subscription Islet's own checkout made for another org, whose webhooks are late; that org gets it", async () => {
    const t = await setup();
    await acme(t);
    expect((await t.dave("POST", "/v1/orgs", { slug: "other", name: "Other" })).status).toBe(201);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    t.fake.deliver = false;
    const sub = await t.fake.completeCheckout(url);
    const refused = await t.root<{ error?: { code: string; message: string } }>("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "other" });
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect(refused.body.error?.message).toContain("checkout Islet opened for another org");
    // Its webhooks arrive: acme's, its checkout closed.
    t.fake.deliver = true;
    for (const event of t.fake.events) await t.fake.send(event);
    expect(await subs(t)).toMatchObject([{ org_id: await orgId(t, "acme"), subscription_ref: sub.id, status: "active" }]);
    expect((await t.query("select count(*)::int as n from billing_checkouts where closed_at is null"))[0]!.n).toBe(0);
    expect(await conflicts(t)).toEqual([]);
  });

  it("refuses one whose custom data names another org of this Islet's", async () => {
    const t = await setup();
    await acme(t);
    expect((await t.dave("POST", "/v1/orgs", { slug: "other", name: "Other" })).status).toBe(201);
    const sub = await t.fake.completeCheckout(await outsideTransaction(t, { islet_org: await orgId(t, "acme") }));
    const refused = await t.root<{ error?: { message: string } }>("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "other" });
    expect(refused.status).toBe(409);
    expect(refused.body.error?.message).toContain("names another org");
    // To the org it names, it binds.
    expect((await t.root("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "acme" })).status).toBe(200);
  });

  it("binding to the org whose checkout made it closes that checkout", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    t.fake.deliver = false;
    const sub = await t.fake.completeCheckout(url);
    expect((await t.root("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "acme" })).status).toBe(200);
    expect(await t.query("select subscription_ref, closed_at is not null as closed from billing_checkouts")).toEqual([{ subscription_ref: sub.id, closed: true }]);
  });

  it("caps the org it is given, and audits the subscription by an opaque id of Islet's (nits)", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.fake.completeCheckout(await outsideTransaction(t, { islet_org: await orgId(t, "acme") }));
    const long = await t.root<{ error?: { code: string } }>("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "x".repeat(100_000) });
    expect([long.status, long.body.error?.code]).toEqual([400, "invalid_spec"]);
    expect((await t.root("POST", `/v1/billing/subscriptions/${sub.id}:bind`, { org: "acme" })).status).toBe(200);
    let audit = "";
    for (let i = 0; i < 50 && !audit.includes("billing.bind:acme"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      audit = readFileSync(join(t.dataDir, "audit.jsonl"), "utf8");
    }
    const line = audit.split("\n").find((l) => l.includes("billing.bind:acme"))!;
    expect(JSON.parse(line).action).toMatch(/^billing\.bind:acme:sub-[0-9a-f]{16}$/);
    expect(audit).not.toContain(sub.id);
    expect(audit).not.toContain("x".repeat(100));
  });
});

describe("member changes and the checkout lock (round 3, item 4 and nit)", () => {
  const lock = async (t: Billed, at: number) => t.query("insert into billing_checkout_locks (org_id, at, holder) values ($1, $2, 'another broker')", [await orgId(t, "acme"), new Date(at).toISOString()]);

  it("removing a member never answers 409 once done: one with no checkout skips the lock, and an admin's checkout is left to billing-sync", async () => {
    const t = await setup();
    await acme(t);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
    const url = (await t.bob<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    // Another broker is opening a checkout for acme right now.
    await lock(t, t.now());
    let started = Date.now();
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/alice")).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    started = Date.now();
    const removed = await t.carol("DELETE", "/v1/orgs/acme/members/bob");
    expect(removed.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await t.query("select count(*)::int as n from org_members where user_id = 'bob'"))[0]!.n).toBe(0);
    expect(t.fake.transactionOf(url).status).toBe("ready");
    // The lock is let go; billing-sync closes bob's checkout.
    await t.query("delete from billing_checkout_locks");
    t.advance(2000);
    expect(await t.sync()).toMatchObject({ counts: { checkoutsClosed: 1 } });
    expect(t.fake.transactionOf(url).status).toBe("canceled");
  });

});

describe("the checkout lock and clock skew (round 4, item 2)", () => {
  const lockedBy = async (t: Billed, holder: string, at: number) => t.query("insert into billing_checkout_locks (org_id, at, holder) values ($1, $2, $3)", [await orgId(t, "acme"), new Date(at).toISOString(), holder]);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("a holder whose clock runs ahead releases its lock by its own token while a checkout waits, whatever the skew", async () => {
    const t = await setup();
    await acme(t);
    for (const skew of [5, 2000, 50_000]) {
      // Another broker, `skew` ms ahead, holds acme's lock; carol's checkout waits for it.
      const at = new Date(t.now() + skew).toISOString();
      await lockedBy(t, `ahead-${skew}`, t.now() + skew);
      const started = Date.now();
      const waiting = t.carol("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" });
      await sleep(300);
      // The waiter leaves the row as it is.
      const [row] = await t.query("select at, holder from billing_checkout_locks");
      expect([new Date(row!.at as string).toISOString(), row!.holder]).toEqual([at, `ahead-${skew}`]);
      // The holder's own release.
      expect(await t.query("delete from billing_checkout_locks where holder = $1 returning org_id", [`ahead-${skew}`])).toHaveLength(1);
      expect((await waiting).status, `skew ${skew} ms`).toBe(200);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(await t.query("select * from billing_checkout_locks")).toEqual([]);
    }
    expect((await t.carol("DELETE", "/v1/orgs/acme")).status).toBe(200);
    await t.fake.settled();
  });

  it("one left dated ahead goes stale a minute after this broker first saw it, without being rewritten", async () => {
    const t = await setup();
    await acme(t);
    const at = t.now() + 10 * 60_000;
    await lockedBy(t, "gone", at);
    const first = await t.carol("POST", "/v1/orgs/acme/billing:checkout", { interval: "year" });
    expect([first.status, first.body.error?.code]).toEqual([409, "conflict"]);
    expect(new Date((await t.query("select at from billing_checkout_locks where holder = 'gone'"))[0]!.at as string).getTime()).toBe(at);
    t.advance(61_000);
    expect((await t.carol("POST", "/v1/orgs/acme/billing:checkout", { interval: "year" })).status).toBe(200);
    expect(await t.query("select * from billing_checkout_locks")).toEqual([]);
  });
});

describe("a checkout's admin removed while it opens (round 4, item 3)", () => {
  it("is refused once recorded, and closed at Paddle: it cannot be paid", async () => {
    const t = await setup();
    await acme(t);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
    let release!: () => void;
    t.fake.holds.push({ match: /^POST \/transactions$/, until: new Promise<void>((resolve) => (release = resolve)) });
    const opening = t.bob<{ url?: string; error?: { code: string } }>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await t.carol("DELETE", "/v1/orgs/acme/members/bob")).status).toBe(200);
    release();
    t.fake.holds.length = 0;
    const got = await opening;
    expect([got.status, got.body.error?.code]).toEqual([403, "forbidden"]);
    const [txn] = [...t.fake.transactions.values()];
    expect(txn!.status).toBe("canceled");
    expect(await t.query("select opened_by, closed_at is not null as closed from billing_checkouts")).toEqual([{ opened_by: "bob", closed: true }]);
    await expect(t.fake.completeCheckout(`https://checkout.paddle.test/pay?_ptxn=${txn!.id}`)).rejects.toThrow(/cannot be paid/);
    await t.fake.settled();
  });
});

describe("an operator's bind closes the org's own open checkouts (round 4, item 5)", () => {
  it("carol's open checkout is canceled at Paddle when a dashboard subscription is bound to acme", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    const dash = await t.fake.completeCheckout(await outsideTransaction(t, {}));
    await t.fake.settled();
    expect((await t.root("POST", `/v1/billing/subscriptions/${dash.id}:bind`, { org: "acme" })).status).toBe(200);
    expect(t.fake.transactionOf(url).status).toBe("canceled");
    expect((await t.query("select count(*)::int as n from billing_checkouts where closed_at is null"))[0]!.n).toBe(0);
    expect(await subs(t)).toMatchObject([{ subscription_ref: dash.id, status: "active" }]);
    await t.fake.settled();
  });

  it("one paid meanwhile (its webhook late) refuses the bind: acme's own purchase stands", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    const dash = await t.fake.completeCheckout(await outsideTransaction(t, {}));
    await t.fake.settled();
    t.fake.deliver = false;
    const own = await t.fake.completeCheckout(url);
    const refused = await t.root<{ error?: { code: string; message: string } }>("POST", `/v1/billing/subscriptions/${dash.id}:bind`, { org: "acme" });
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect(refused.body.error?.message).toStartWith("acme's own checkout has just been paid");
    t.fake.deliver = true;
    for (const event of t.fake.events.filter((e) => (e.data as { id?: string; subscription_id?: string }).id === own.id || (e.data as { subscription_id?: string }).subscription_id === own.id)) await t.fake.send(event);
    expect(await subs(t)).toMatchObject([{ subscription_ref: own.id, status: "active" }]);
    await t.fake.settled();
  });
});

describe("billing_conflicts (round 2, nit)", () => {
  it("holds one row per provider, kind and subscription, by a unique index", async () => {
    const t = await setup();
    const insert = () => t.query("insert into billing_conflicts (payment_provider, kind, subscription_ref, detail) values ('paddle', 'unbound', 'sub_01x', 'x')");
    await insert();
    await expect(insert()).rejects.toThrow(/unique|duplicate/i);
  });
});

describe("an org without Team (E1, E4)", () => {
  it("E1: its owners and admins see, pause and delete others' environments, and do not use them", async () => {
    const t = await setup();
    await acme(t);
    t.advance(31 * DAY);
    expect((await t.view()).status).toBe("none");
    const env = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "orgapp", org: "acme" })).body;
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
    for (const [who, as] of [["bob (admin)", t.bob], ["carol (owner)", t.carol]] as const) {
      expect((await as("GET", `/v1/environments/${env.envId}`)).status, who).toBe(200);
      expect((await as<{ items: Environment[] }>("GET", "/v1/environments?all=true")).body.items?.map((e) => e.envId) ?? [env.envId], who).toContain(env.envId);
      for (const [method, path, body] of [
        ["POST", `/v1/environments/${env.envId}:connect`, {}],
        ["POST", `/v1/environments/${env.envId}:run`, { argv: ["true"] }],
        ["POST", `/v1/environments/${env.envId}:fork`, { name: `fork${who.length}` }],
        ["POST", `/v1/environments/${env.envId}/ports`, { port: 3000 }],
        ["POST", `/v1/environments/${env.envId}/shares`, { with: "dave", role: "user" }],
      ] as const) {
        const refused = await as(method, path, body);
        expect([refused.status, refused.body.error?.code], `${who} ${path}`).toEqual([402, "plan_required"]);
      }
    }
    // Its maker still uses it.
    expect((await t.alice("POST", `/v1/environments/${env.envId}:connect`, {})).status).not.toBe(402);
    // Cost control and offboarding stay with the org's admins.
    expect((await t.bob("POST", `/v1/environments/${env.envId}:pause`, {})).status).toBe(202);
    expect((await t.carol("DELETE", `/v1/environments/${env.envId}`)).status).toBeLessThan(300);
    // Subscribed, they are the org's again.
    const other = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "orgapp2", org: "acme" })).body;
    await t.subscribe();
    expect((await t.bob("POST", `/v1/environments/${other.envId}:connect`, {})).status).not.toBe(402);
  });

  it("E4: a live zone is not grown or extended, and may be shrunk", async () => {
    const t = await setup();
    await acme(t);
    await t.alice<Environment>("POST", "/v1/environments", { template: "perf", org: "acme" });
    const agent = api(t.url, t.creates().at(-1)!.islet!.token);
    const zone = await agent<{ zoneId: string }>("POST", "/v1/environment/zones", { size: { cpus: 2, memory: "4gb" }, reason: "load" });
    expect(zone.status).toBe(201);
    t.advance(31 * DAY);
    const grown = await agent("POST", `/v1/environment/zones/${zone.body.zoneId}:resize`, { size: { cpus: 6, memory: "12gb" }, reason: "bigger" });
    expect([grown.status, grown.body.error?.code]).toEqual([402, "plan_required"]);
    const extended = await agent("POST", `/v1/environment/zones/${zone.body.zoneId}:extend`, { by: "1d", reason: "longer" });
    expect([extended.status, extended.body.error?.code]).toEqual([402, "plan_required"]);
    expect((await agent("POST", `/v1/environment/zones/${zone.body.zoneId}:resize`, { size: { cpus: 1, memory: "2gb" }, reason: "smaller" })).status).toBe(200);
  });
});
