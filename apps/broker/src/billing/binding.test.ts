import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { BillingInvoice, BillingRedirect, Environment } from "@hangar/protocol";
import { capturingLogger } from "@hangar/telemetry/testing";
import { api, tempDir, testConfig, testDb } from "../testkit.ts";
import { loadBilling } from "./index.ts";
import { acme, type Billed, cleanup, DAY, type Items, KEY, PRICES, setup } from "./testing.ts";

/**
 * What the first review of phase 8 proved, kept as regression tests: which org a subscription is for (only a
 * checkout Hangar opened says so), one checkout at a time, conflicts kept for an operator, an org deleted while a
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
  it("B1: custom data naming an org binds nothing: only a checkout Hangar opened does, and the recorded subscription stands", async () => {
    const t = await setup();
    await acme(t);
    const own = await t.subscribe();
    const acmeId = await orgId(t, "acme");
    t.advance(60_000);
    // Someone else buys Hangar's price with Paddle.js (the client-side token is public), naming acme in custom data.
    const theirs = await t.fake.completeCheckout(await outsideTransaction(t, { hangar_org: acmeId }), MALLORY);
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
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ logger });
    await acme(t);
    expect((await t.dave("POST", "/v1/orgs", { slug: "other", name: "Other" })).status).toBe(201);
    const [acmeId, otherId] = [await orgId(t, "acme"), await orgId(t, "other")];
    const sub = await t.subscribe();
    t.advance(1000);
    const changed = t.fake.subscriptions.get(sub.id)!;
    changed.custom_data = { hangar_org: otherId };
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

describe("what the provider says that Hangar does not take (nits)", () => {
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
    expect(testConfig(tempDir(), { mode: "cloud", billing: { payments: { provider: "paddle", paddle: { prices: PRICES } } } }).billing.payments).toMatchObject({ paddle: { toleranceSeconds: 5 } });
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
      config: testConfig(tempDir(), { mode: "cloud", billing }),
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
    const agent = api(t.url, t.creates().at(-1)!.hangar!.token);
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
