import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type BillingInvoice, type BillingRedirect, type BillingView, type Environment, type Template, type VerbRequest, type WellKnown } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, readAudit, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { FakePaddle, type Subscription } from "./paddle-fake.ts";

/**
 * Billing in `cloud` mode (billing.md): the free beta, the owners' notice, Team through a Paddle checkout (the fake
 * of Paddle's API), seats following members, webhooks verified, once and in order, grace, the read-only downgrade,
 * the reconcile after lost webhooks, and who may do what on the billing routes.
 */

const CAROL = "carol-token-0123456789a";
const DAVE = "dave-token-0123456789ab";
const KEY = "pdl_sdbx_apikey_billing0test0key0123";
const SECRET = "pdl_ntfset_billing0test0secret0123";
const PRICES = { month: "pri_01teammonth", year: "pri_01teamyear" };
const DAY = 86_400_000;
type Items<T> = { items: T[] };

let running: RunningBroker[] = [];
let fakes: FakePaddle[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  await Promise.all(fakes.map((f) => f.close()));
  running = [];
  fakes = [];
});

interface Setup {
  payments?: boolean;
  billing?: Record<string, unknown>;
}

async function setup(options: Setup = {}) {
  const dataDir = tempDir();
  let now = Date.parse("2027-02-01T09:00:00Z");
  const fake = new FakePaddle({ apiKey: KEY, webhookSecret: SECRET, prices: { [PRICES.month]: { interval: "month", unitCents: 500 }, [PRICES.year]: { interval: "year", unitCents: 4800 } }, now: () => now });
  await fake.listen();
  fakes.push(fake);
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const policy = Policy.parse({
    ...testPolicy({ running: 10, total: 20 }),
    zones: { approvers: ["root"], rules: [{ name: "perf", match: { templates: ["perf"] }, targets: [{ mode: "dynamic", maxPerEnv: 3, quota: { cpus: 8, memory: "16gb" } }] }] },
  });
  const templates = new Map<string, Template>([
    ...testTemplates(),
    ["perf", { name: "perf", spec: { image: "registry.internal/base:1", customizations: { hangar: { zones: { kinds: ["namespace"], max: { cpus: 32, memory: "64gb", count: 3 } } } } } }],
  ]);
  const config = testConfig(dataDir, {
    mode: "cloud",
    auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [DAVE]: { user: "dave" }, [TOKENS.root]: { user: "root", admin: true } } },
    billing: {
      ...(options.payments === false ? {} : { payments: { provider: "paddle", paddle: { apiUrl: fake.url, prices: PRICES, allowPrivate: ["127.0.0.1/32"] } } }),
      syncSeconds: 1,
      enterpriseOrgs: ["bigco"],
      ...options.billing,
    },
  });
  const broker = await startBroker(config, {
    db: testDb(),
    providers: { local: provider },
    policy,
    templates,
    eventPollMs: 20,
    reaper: false,
    now: () => now,
    env: { PADDLE_API_KEY: KEY, PADDLE_WEBHOOK_SECRET: SECRET },
  });
  running.push(broker);
  fake.options.webhookUrl = `${broker.url}/v1/billing/paddle`;
  const [alice, bob, carol, dave, root] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL), api(broker.url, DAVE), api(broker.url, TOKENS.root)];
  for (const as of [alice, bob, carol, dave]) await as("GET", "/v1/me");
  const advance = (ms: number) => (now += ms);
  const view = async () => (await carol<BillingView>("GET", "/v1/orgs/acme/billing")).body;
  const sync = () => broker.broker.jobs.tick("billing-sync");
  /** Carol subscribes acme (yearly unless said), and pays at Paddle's checkout. */
  const subscribe = async (interval: "month" | "year" = "year"): Promise<Subscription> => {
    const checkout = await carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval });
    expect(checkout.status).toBe(200);
    return fake.completeCheckout(checkout.body.url);
  };
  /** An environment of alice's, shared with bob through acme. */
  const shared = async () => {
    const env = (await alice<Environment>("POST", "/v1/environments", { template: "default", name: `app${Math.round(Math.random() * 1e6)}` })).body;
    expect((await alice("POST", `/v1/environments/${env.envId}/shares`, { with: "bob", role: "user" })).status).toBe(200);
    return env;
  };
  const creates = () => provider.calls.filter((c) => c.verb === "create").map((c) => c.request as VerbRequest<"create">);
  return { ...broker, dataDir, fake, alice, bob, carol, dave, root, advance, now: () => now, view, sync, subscribe, shared, creates };
}

/** acme: carol owns it, alice and bob are members. */
async function acme(t: Awaited<ReturnType<typeof setup>>) {
  expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
  for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/acme/members", { user })).status).toBe(200);
}

describe("the free beta (payments off, the default)", () => {
  it("gives everyone Team, sells nothing, mounts no webhook and runs no billing sync", async () => {
    const t = await setup({ payments: false });
    await acme(t);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("hangar.billing.loaded")]).toBe(true);
    expect((await t.alice<WellKnown>("GET", "/.well-known/hangar")).body.billing).toEqual({ payments: "none" });
    const view = await t.view();
    expect(view).toMatchObject({ org: "acme", payments: "none", plan: "team", status: "beta", seats: { members: 3 }, price: { currency: "USD", monthly: "5.00", yearlyPerMonth: "4.00" }, actions: { checkout: false, portal: false } });
    expect(view.quotas).toEqual({ hostedStorageBytes: 75 * 1024 ** 3, webhookEndpoints: null });
    expect(view.requiredFrom).toBeUndefined();
    // Team's sharing works, through acme.
    const env = await t.shared();
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
    const checkout = await t.carol("POST", "/v1/orgs/acme/billing:checkout", {});
    expect([checkout.status, checkout.body.error?.message]).toEqual([409, expect.stringContaining("free during the beta")]);
    expect((await t.carol("POST", "/v1/orgs/acme/billing:portal", {})).status).toBe(409);
    expect((await t.carol<Items<BillingInvoice>>("GET", "/v1/orgs/acme/billing/invoices")).body.items).toEqual([]);
    const webhook = await fetch(`${t.url}/v1/billing/paddle`, { method: "POST", body: "{}" });
    expect(webhook.status).toBe(404);
    expect(t.broker.jobs.spec("billing-sync")).toBeUndefined();
    expect(t.fake.requests).toEqual([]);
  });
});

describe("billing routes", () => {
  it("are an org's owners' and admins': members are refused, anyone outside sees no org, nobody signed out gets anything", async () => {
    const t = await setup();
    await acme(t);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
    const routes: [string, string, unknown?][] = [
      ["GET", "/v1/orgs/acme/billing"],
      ["POST", "/v1/orgs/acme/billing:checkout", {}],
      ["POST", "/v1/orgs/acme/billing:portal", {}],
      ["GET", "/v1/orgs/acme/billing/invoices"],
      ["GET", "/v1/orgs/acme/billing/invoices/txn_01abc"],
    ];
    for (const [method, path, body] of routes) {
      const name = `${method} ${path}`;
      expect((await t.alice(method, path, body)).status, `${name} member`).toBe(403);
      expect((await t.dave(method, path, body)).status, `${name} outsider`).toBe(404);
      expect((await api(t.url, undefined)(method, path, body)).status, `${name} signed out`).toBe(401);
      // The owner and an admin get past the role check (a portal or invoice with no subscription is a conflict or not found).
      for (const as of [t.carol, t.bob]) expect([200, 404, 409], name).toContain((await as(method, path, body)).status);
    }
    expect((await t.alice("GET", "/v1/orgs/nope/billing")).status).toBe(404);
  });
});

describe("payments on", () => {
  it("give owners at least the notice before Team needs a subscription, then Team is paid for, and sharing and zones need it", async () => {
    const t = await setup({ billing: { requireSubscriptionFrom: "2027-02-05" } });
    await acme(t);
    // An earlier date than the notice allows is moved to its end.
    const notice = await t.view();
    expect(notice).toMatchObject({ payments: "paddle", plan: "team", status: "notice", requiredFrom: new Date(t.now() + 30 * DAY).toISOString(), actions: { checkout: true, portal: false } });
    const env = await t.shared();
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
    // The notice runs out: Personal, whose sharing goes, and with it what was shared.
    t.advance(30 * DAY + 1000);
    expect(await t.view()).toMatchObject({ plan: "personal", status: "none", quotas: { hostedStorageBytes: 1024 ** 3, webhookEndpoints: 2 } });
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(404);
    const refused = await t.alice("POST", `/v1/environments/${env.envId}/shares`, { with: "bob", role: "viewer" });
    expect(refused.status).toBe(402);
    expect(refused.body.error).toMatchObject({ code: "plan_required", retryable: false });
    expect(refused.body.error?.message).toBe("Sharing environments is part of Team: acme is not on Team. An owner or admin of acme can subscribe at https://hangar.test/orgs/acme/billing");
    // A zone in an org environment likewise.
    const perf = (await t.alice<Environment>("POST", "/v1/environments", { template: "perf", org: "acme" })).body;
    const agent = api(t.url, t.creates().at(-1)!.hangar!.token);
    const zone = await agent("POST", "/v1/environment/zones", { size: { cpus: 2, memory: "4gb" }, reason: "load test" });
    expect([zone.status, zone.body.error?.code]).toEqual([402, "plan_required"]);
    expect(zone.body.error?.message).toStartWith("Zones are part of Team");

    // Carol subscribes: Team again, everything as it was.
    await t.subscribe();
    expect(await t.view()).toMatchObject({ plan: "team", status: "active", seats: { members: 3, billed: 3 }, subscription: { interval: "year", cancelAtPeriodEnd: false }, actions: { checkout: false, portal: true } });
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
    expect((await agent("POST", "/v1/environment/zones", { size: { cpus: 2, memory: "4gb" }, reason: "load test" })).status).toBe(201);
    expect(perf.envId).toBeTruthy();
  });

  it("sell Team through Paddle's checkout and portal, for the members as seats, with its invoices, audited", async () => {
    const t = await setup();
    await acme(t);
    const checkout = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body;
    expect(checkout.url).toStartWith("https://checkout.paddle.test/");
    const txn = t.fake.transactionOf(checkout.url);
    expect(txn.items).toEqual([{ price_id: PRICES.month, quantity: 3 }]);
    expect(Object.keys(txn.custom_data ?? {})).toEqual(["hangar_org"]);
    // Nothing changes until Paddle says it was paid.
    expect((await t.view()).status).toBe("notice");
    const sub = await t.fake.completeCheckout(checkout.url);
    expect(t.fake.deliveries.map((d) => d.status)).toEqual([200, 200, 200, 200]);
    expect(await t.view()).toMatchObject({ status: "active", seats: { billed: 3 }, subscription: { interval: "month", currentPeriodEnd: sub.current_billing_period!.ends_at } });
    expect((await t.carol("POST", "/v1/orgs/acme/billing:checkout", {})).status).toBe(409);
    const portal = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:portal", {})).body;
    expect(portal.url).toStartWith("https://customer-portal.paddle.test/");
    const invoices = (await t.carol<Items<BillingInvoice>>("GET", "/v1/orgs/acme/billing/invoices")).body.items;
    expect(invoices).toEqual([{ id: txn.id, billedAt: expect.any(String), total: "18.00", currency: "USD", status: "paid" }]);
    expect((await t.carol<BillingRedirect>("GET", `/v1/orgs/acme/billing/invoices/${txn.id}`)).body.url).toContain("/invoices/");
    expect((await t.carol("GET", "/v1/orgs/acme/billing/invoices/txn_01notours")).status).toBe(404);
    const actions = readAudit(t.dataDir).filter((e) => e.action.startsWith("orgs.billing"));
    expect(actions.map((e) => [e.action, e.result])).toEqual([
      ["orgs.billing.checkout:acme", "ok"],
      ["orgs.billing.checkout:acme", "conflict"],
      ["orgs.billing.portal:acme", "ok"],
    ]);
  });

  it("move the seats with the members, once the change has settled, prorated", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    // A new subscription is checked against the members at the next sync: it matches, so nothing is sent.
    t.advance(1000);
    expect(await t.sync()).toMatchObject({ ran: true, counts: { seats: 0 } });
    expect(t.fake.requests.filter((r) => r.method === "PATCH")).toEqual([]);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "dave" })).status).toBe(200);
    t.advance(30_000);
    expect(await t.sync()).toMatchObject({ ran: true, counts: { seats: 0 } });
    t.advance(31_000);
    expect(await t.sync()).toMatchObject({ ran: true, counts: { seats: 1 } });
    expect(t.fake.subscriptions.get(sub.id)!.items[0]!.quantity).toBe(4);
    expect(t.fake.requests.findLast((r) => r.method === "PATCH")).toMatchObject({ path: `/subscriptions/${sub.id}`, body: { proration_billing_mode: "prorated_immediately" } });
    expect((await t.view()).seats).toEqual({ members: 4, billed: 4 });
    // Two leave in quick succession: one change.
    await t.carol("DELETE", "/v1/orgs/acme/members/dave");
    await t.carol("DELETE", "/v1/orgs/acme/members/bob");
    t.advance(61_000);
    expect(await t.sync()).toMatchObject({ counts: { seats: 1 } });
    expect(t.fake.subscriptions.get(sub.id)!.items[0]!.quantity).toBe(2);
    expect(t.fake.requests.filter((r) => r.method === "PATCH").length).toBe(2);
  });

  it("take webhooks only signed, once each, and in the order they happened", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    const created = t.fake.events.find((e) => e.event_type === "subscription.created")!;
    // A replay is answered, and changes nothing.
    expect(await t.fake.send(created)).toEqual({ status: 200, body: JSON.stringify({ ok: true, duplicate: true }) });
    // Unsigned, signed with another secret, or signed too long ago: refused, and nothing recorded.
    const forged = { ...created, event_id: "evt_01forged", event_type: "subscription.canceled", data: { ...created.data, status: "canceled" } };
    expect((await fetch(`${t.url}/v1/billing/paddle`, { method: "POST", body: JSON.stringify(forged) })).status).toBe(401);
    expect((await t.fake.send(forged, { secret: "not-the-secret" })).status).toBe(401);
    expect((await t.fake.send(forged, { ts: Math.floor(t.now() / 1000) - 3600 })).status).toBe(401);
    expect((await t.view()).status).toBe("active");
    const { rows } = await t.broker.store.db.query("select count(*)::int as n from billing_webhook_events where event_id = 'evt_01forged'");
    expect(rows[0]!.n).toBe(0);
    // Too big a body is refused before anything reads it.
    expect((await fetch(`${t.url}/v1/billing/paddle`, { method: "POST", body: "x".repeat(300 * 1024) })).status).toBe(413);

    // Out of order: an update made before the cancel arrives after it, and does not bring the subscription back.
    t.fake.deliver = false;
    t.advance(60_000);
    await t.fake.cancel(sub.id, { scheduled: true });
    const stale = t.fake.events.at(-1)!;
    t.fake.deliver = true;
    t.advance(60_000);
    await t.fake.cancel(sub.id);
    const status = async () => (await t.broker.store.db.query("select status, cancel_at_period_end from subscriptions")).rows;
    expect(await status()).toEqual([{ status: "canceled", cancel_at_period_end: false }]);
    expect((await t.fake.send(stale)).status).toBe(200);
    expect(await status()).toEqual([{ status: "canceled", cancel_at_period_end: false }]);
    // Canceled during the notice: the notice's Team, and a checkout to subscribe again.
    expect(await t.view()).toMatchObject({ status: "notice", actions: { checkout: true } });
  });

  it("keep Team through a failed payment's grace, then go read-only until it is paid", async () => {
    const t = await setup();
    await acme(t);
    t.advance(31 * DAY);
    const sub = await t.subscribe();
    const env = await t.shared();
    t.advance(DAY);
    await t.fake.failPayment(sub.id);
    const grace = await t.view();
    expect(grace).toMatchObject({ plan: "team", status: "grace", subscription: { graceUntil: new Date(t.now() + 7 * DAY).toISOString() } });
    // Another failure does not move grace on.
    t.advance(3 * DAY);
    await t.fake.failPayment(sub.id);
    expect((await t.view()).subscription?.graceUntil).toBe(grace.subscription!.graceUntil);
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
    // Grace runs out: read-only. The owner keeps it; the share gives nothing; nothing new is shared.
    t.advance(4 * DAY + 1000);
    expect(await t.view()).toMatchObject({ plan: "personal", status: "lapsed" });
    expect((await t.alice("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(404);
    const refused = await t.alice("POST", `/v1/environments/${env.envId}/shares`, { with: "bob", role: "viewer" });
    expect([refused.status, refused.body.error?.message]).toEqual([402, expect.stringContaining("acme's last payment did not go through")]);
    // Paid: all of it back, grace gone.
    await t.fake.recoverPayment(sub.id);
    expect(await t.view()).toMatchObject({ plan: "team", status: "active" });
    expect((await t.view()).subscription?.graceUntil).toBeUndefined();
    expect((await t.bob("GET", `/v1/environments/${env.envId}`)).status).toBe(200);
  });

  it("find what lost webhooks would have said, at the next billing sync", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    t.advance(1000);
    await t.sync();
    t.fake.deliver = false;
    t.advance(60_000);
    await t.fake.cancel(sub.id);
    // The webhook never came: still active, until the sync asks Paddle.
    expect((await t.view()).status).toBe("active");
    t.advance(2000);
    const tick = await t.sync();
    expect(tick).toMatchObject({ ran: true, counts: { reconciled: 1 } });
    expect(await t.view()).toMatchObject({ status: "notice", actions: { checkout: true } });
    const { rows } = await t.broker.store.db.query("select status from subscriptions");
    expect(rows).toEqual([{ status: "canceled" }]);
    // The next pass starts where this one did: nothing more to say.
    t.advance(2000);
    expect(await t.sync()).toMatchObject({ counts: { reconciled: 0 } });
  });

  it("keep an org with a subscription from being deleted, and an Enterprise org off the checkout", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe();
    const refused = await t.carol("DELETE", "/v1/orgs/acme");
    expect([refused.status, refused.body.error?.message]).toEqual([409, expect.stringContaining("still has a subscription")]);
    await t.fake.cancel(sub.id);
    expect((await t.carol("DELETE", "/v1/orgs/acme")).status).toBe(200);

    expect((await t.carol("POST", "/v1/orgs", { slug: "bigco", name: "Big Co" })).status).toBe(201);
    expect((await t.carol<BillingView>("GET", "/v1/orgs/bigco/billing")).body).toMatchObject({ plan: "enterprise", status: "enterprise", quotas: { hostedStorageBytes: null, webhookEndpoints: null }, actions: { checkout: false } });
    expect((await t.carol("POST", "/v1/orgs/bigco/billing:checkout", {})).body.error?.message).toContain("Enterprise agreement");
  });

  it("remember when they were first on, so a restart does not start the notice again", async () => {
    const t = await setup();
    await acme(t);
    const first = (await t.view()).requiredFrom;
    const { rows } = await t.broker.store.db.query("select payment_provider, first_seen_at from billing_switches");
    expect(rows.length).toBe(1);
    expect(new Date(rows[0]!.first_seen_at as string).getTime() + 30 * DAY).toBe(Date.parse(first!));
  });
});
