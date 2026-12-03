import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { BillingConflict, BillingRedirect } from "@hangar/protocol";
import { capturingLogger } from "@hangar/telemetry/testing";
import { acme, type Billed, cleanup, type Items, raceDeleteAndPay, setup } from "./testing.ts";

/**
 * What the third review of phase 8 proved about a deleted org's purchase, kept as regression tests: deleting an org
 * while its checkout is being paid never leaves anyone paying for an org that is gone, and its refund at Paddle
 * refunds each completed payment once, keeps going past a refusal and tries again after an outage. The race on a
 * real Postgres server is in billing.postgres.test.ts.
 */

afterEach(cleanup);
setDefaultTimeout(120_000);

const RUNS = 30;

const conflictOf = async (t: Billed) => (await t.root<Items<BillingConflict>>("GET", "/v1/billing/conflicts?all=true")).body.items;
const posts = (t: Billed) => t.fake.requests.filter((r) => r.method === "POST" && r.path === "/adjustments").map((r) => (r.body as { transaction_id: string }).transaction_id);

describe("deleting an org while its checkout is being paid (round 3, item 1)", () => {
  it(`never leaves a live subscription on a deleted org, in ${RUNS} runs`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < RUNS; i++) {
      const t = await setup();
      const outcome = await raceDeleteAndPay(t);
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      await cleanup();
    }
    console.log(`delete racing a payment, PGlite, ${RUNS} runs:`, JSON.stringify(outcomes));
    expect(Object.values(outcomes).reduce((a, b) => a + b, 0)).toBe(RUNS);
  });

  it("a subscription bound to an org in the moment it was deleted is canceled and refunded by the next billing-sync", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe("month");
    expect((await t.view()).status).toBe("active");
    // The payment's webhook bound it after the delete read the org's subscriptions, and the org is gone now.
    await t.query("update orgs set deleted_at = now() where slug = 'acme'");
    t.advance(5000);
    expect(await t.sync()).toMatchObject({ ran: true, counts: { deletedOrgs: 1 } });
    await t.fake.settled();
    expect(t.fake.subscriptions.get(sub.id)!.status).toBe("canceled");
    expect(t.fake.adjustments.map((a) => a.subscription_id)).toEqual([sub.id]);
    expect(await conflictOf(t)).toMatchObject([{ kind: "deleted-org", subscription: sub.id, refund: expect.stringMatching(/^refund requested, awaiting the provider's approval: 1 payment/) }]);
    expect(await t.query("select status from subscriptions")).toEqual([{ status: "canceled" }]);
    // Once.
    t.advance(5000);
    const again = await t.sync();
    expect(again).toMatchObject({ ran: true });
    expect(again).not.toMatchObject({ counts: { deletedOrgs: expect.anything() } });
    expect(t.fake.adjustments).toHaveLength(1);
  });

  it("the delete reads the subscription again once the checkouts are closed: one bound meanwhile refuses it", async () => {
    const t = await setup();
    await acme(t);
    const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
    // The delete has read acme's subscription (none) and waits for the checkout lock another broker holds; meanwhile
    // the checkout is paid and its webhook binds it, closing the checkout. Then the lock is let go.
    const id = (await t.query("select id from orgs where slug = 'acme'"))[0]!.id as string;
    await t.query("insert into billing_checkout_locks (org_id, at, holder) values ($1, $2, 'another broker')", [id, new Date(t.now()).toISOString()]);
    const deleting = t.carol<{ error?: { code: string; message: string } }>("DELETE", "/v1/orgs/acme");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await t.fake.completeCheckout(url);
    await t.fake.settled();
    expect((await t.query("select count(*)::int as n from billing_checkouts where closed_at is null"))[0]!.n).toBe(0);
    await t.query("delete from billing_checkout_locks");
    const refused = await deleting;
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect(refused.body.error?.message).toStartWith("acme's checkout has just been paid");
    expect((await t.view()).status).toBe("active");
  });
});

/** acme's checkout paid (and `renewals` more payments) while its webhooks are late, and acme deleted meanwhile. */
const unboundThenDeleted = async (t: Billed, renewals: number) => {
  await acme(t);
  const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
  t.fake.deliver = false;
  const sub = await t.fake.completeCheckout(url);
  for (let i = 0; i < renewals; i++) {
    t.advance(1000);
    await t.fake.recoverPayment(sub.id);
  }
  await t.query("update orgs set deleted_at = now() where slug = 'acme'");
  t.fake.deliver = true;
  t.advance(2000);
  const txns = [...t.fake.transactions.values()].filter((x) => x.subscription_id === sub.id).map((x) => x.id);
  return { sub, txns };
};

describe("a deleted org's refund (round 3, item 2)", () => {
  it("a Paddle outage (5xx) is tried again by billing-sync, not taken as a refusal", async () => {
    const t = await setup();
    t.fake.failures.push({ match: /^POST \/adjustments$/, status: 503, error: { type: "api_error", code: "service_unavailable", detail: "try later" } });
    const { sub, txns } = await unboundThenDeleted(t, 0);
    await t.sync();
    expect(t.fake.subscriptions.get(sub.id)!.status).toBe("canceled");
    expect((await conflictOf(t))[0]!.refund).toBeUndefined();
    expect(t.fake.adjustments).toEqual([]);
    t.advance(60_000);
    expect(await t.sync()).toMatchObject({ counts: { refunds: 1 } });
    expect((await conflictOf(t))[0]!.refund).toBe(`refund requested, awaiting the provider's approval: 1 payment (${txns[0]})`);
    expect(t.fake.adjustments.map((a) => a.transaction_id)).toEqual(txns);
  });

  it("a rate limit (429) likewise", async () => {
    const t = await setup();
    t.fake.failures.push({ match: /^POST \/adjustments$/, status: 429, error: { type: "request_error", code: "too_many_requests", detail: "slow down" } });
    await unboundThenDeleted(t, 0);
    await t.sync();
    expect((await conflictOf(t))[0]!.refund).toBeUndefined();
    t.advance(60_000);
    await t.sync();
    expect((await conflictOf(t))[0]!.refund).toStartWith("refund requested, awaiting the provider's approval: 1 payment");
  });

  it("each payment once: one refunded before an outage is not refunded again when billing-sync tries again", async () => {
    const t = await setup();
    const { txns } = await unboundThenDeleted(t, 1);
    expect(txns).toHaveLength(2);
    // The first payment's refund goes through; the second's meets an outage.
    let seen = 0;
    const handle = t.fake.adjustments.push.bind(t.fake.adjustments);
    (t.fake.adjustments as { push: (...items: never[]) => number }).push = (...items: never[]) => {
      if (++seen === 1) t.fake.failures.push({ match: /^POST \/adjustments$/, status: 502, error: { type: "api_error", code: "bad_gateway", detail: "upstream" } });
      return handle(...items);
    };
    await t.sync();
    expect((await conflictOf(t))[0]!.refund).toBeUndefined();
    expect(t.fake.adjustments).toHaveLength(1);
    const first = t.fake.adjustments[0]!.transaction_id;
    t.advance(60_000);
    await t.sync();
    expect(t.fake.adjustments.map((a) => a.transaction_id).sort()).toEqual([...txns].sort());
    // One POST per payment that was refunded, the failed one asked again: never a second refund of the first.
    expect(posts(t).filter((id) => id === first)).toHaveLength(1);
    expect((await conflictOf(t))[0]!.refund).toStartWith("refund requested, awaiting the provider's approval: 2 payments");
  });

  it("a refusal of one payment is kept for it, and the others are refunded", async () => {
    const t = await setup();
    t.fake.failures.push({ match: /^POST \/adjustments$/, status: 400, error: { type: "request_error", code: "adjustment_transaction_not_refundable", detail: "card scheme" } });
    const { txns } = await unboundThenDeleted(t, 1);
    await t.sync();
    const refund = (await conflictOf(t))[0]!.refund!;
    const refused = posts(t)[0]!;
    const other = txns.find((id) => id !== refused)!;
    expect(refund).toBe(`refund requested, awaiting the provider's approval: 1 payment (${other}); refused by the provider: ${refused} (adjustment_transaction_not_refundable); refund it by hand`);
    expect(t.fake.adjustments.map((a) => a.transaction_id)).toEqual([other]);
    // Recorded: billing-sync does not ask again.
    t.advance(60_000);
    await t.sync();
    expect(posts(t)).toHaveLength(2);
  });

  it("the fake refuses as Paddle does: a transaction not completed, and a second refund of one", async () => {
    const t = await setup();
    const { txns } = await unboundThenDeleted(t, 0);
    await t.sync();
    const ask = (transaction: string) =>
      fetch(`${t.fake.url}/adjustments`, {
        method: "POST",
        headers: { authorization: `Bearer ${t.fake.options.apiKey}`, "paddle-version": "1", "content-type": "application/json" },
        body: JSON.stringify({ action: "refund", type: "full", transaction_id: transaction, reason: "test" }),
      }).then(async (res) => [res.status, ((await res.json()) as { error?: { code: string } }).error?.code]);
    expect(await ask(txns[0]!)).toEqual([400, "adjustment_transaction_full_refund_already_exists"]);
    t.fake.transactions.get(txns[0]!)!.status = "billed";
    t.fake.adjustments.length = 0;
    expect(await ask(txns[0]!)).toEqual([400, "adjustment_transaction_invalid_status_for_refund"]);
  });
});

describe("the deletedOrgs sweep, row by row (round 4, item 1)", () => {
  it("a Paddle error on one subscription is logged without its id, and the next is still canceled", async () => {
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ logger });
    await acme(t);
    expect((await t.dave("POST", "/v1/orgs", { slug: "beta", name: "Beta" })).status).toBe(201);
    const a = await t.subscribe("month");
    const b = await t.fake.completeCheckout((await t.dave<BillingRedirect>("POST", "/v1/orgs/beta/billing:checkout", { interval: "month" })).body.url);
    await t.fake.settled();
    await t.query("update orgs set deleted_at = now() where slug in ('acme', 'beta')");
    t.fake.failures.push({ match: new RegExp(`^GET /subscriptions/${a.id}$`), status: 503, error: { type: "api_error", code: "service_unavailable", detail: "later" } });
    // And the reconcile cannot list (it would cancel them too): what is canceled is the sweep's doing alone.
    t.fake.failures.push({ match: /^GET \/subscriptions$/, status: 503, error: { type: "api_error", code: "service_unavailable", detail: "later" } });
    t.advance(5000);
    expect(await t.sync()).toMatchObject({ counts: { deletedOrgs: 1, failed: 2 } });
    await t.fake.settled();
    expect([t.fake.subscriptions.get(a.id)!.status, t.fake.subscriptions.get(b.id)!.status]).toEqual(["active", "canceled"]);
    expect(logger.lines.filter((l) => l.includes("A deleted org's subscription could not be canceled yet"))).toHaveLength(1);
    expect(logger.text()).not.toContain(a.id);
    expect(logger.text()).not.toContain(a.customer_id);
    // The next billing-sync cancels it.
    t.advance(5000);
    expect(await t.sync()).toMatchObject({ counts: { deletedOrgs: 1 } });
    await t.fake.settled();
    expect(t.fake.subscriptions.get(a.id)!.status).toBe("canceled");
  });

  it("the seats step leaves a deleted org's subscription alone (nit)", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe("month");
    await t.fake.settled();
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "dave" })).status).toBe(200);
    await t.query("update orgs set deleted_at = now() where slug = 'acme'");
    t.advance(120_000);
    await t.sync();
    expect(t.fake.requests.filter((r) => r.method === "PATCH" && r.path === `/subscriptions/${sub.id}`)).toEqual([]);
    // The sweep's cancel sends its webhooks after answering: delivered before the broker closes.
    await t.fake.settled();
  });
});

describe("a refund is requested until Paddle approves it (round 4, item 4)", () => {
  // The note as an operator reads it, then whether billing-sync still reads it again (refund_open).
  const refundOf = async (t: Billed) => (await conflictOf(t)).find((c) => c.kind === "deleted-org")?.refund;
  const open = async (t: Billed) => (await t.query("select refund_open from billing_conflicts where kind = 'deleted-org'"))[0]!.refund_open;

  it("one Paddle rejects is recorded for support, not reported refunded, and not asked again", async () => {
    const t = await setup();
    const { txns } = await unboundThenDeleted(t, 0);
    await t.sync();
    await t.fake.settled();
    expect(await refundOf(t)).toBe(`refund requested, awaiting the provider's approval: 1 payment (${txns[0]})`);
    expect(await open(t)).toBe(true);
    await t.fake.settleRefund(t.fake.adjustments[0]!.id, "rejected");
    expect(await refundOf(t)).toBe(`refund rejected by the provider: 1 payment (${txns[0]}); refund it by hand`);
    expect(await open(t)).toBe(false);
    for (let i = 0; i < 3; i++) {
      t.advance(60_000);
      await t.sync();
    }
    expect(posts(t)).toEqual(txns);
    expect(await refundOf(t)).toStartWith("refund rejected by the provider");
  });

  it("one Paddle approves reads refunded in full, from its adjustment.updated webhook", async () => {
    const t = await setup();
    const { txns } = await unboundThenDeleted(t, 0);
    await t.sync();
    await t.fake.settled();
    await t.fake.settleRefund(t.fake.adjustments[0]!.id, "approved");
    expect(await refundOf(t)).toBe(`refunded in full: 1 payment (${txns[0]})`);
    expect(await open(t)).toBe(false);
  });

  it("with its webhook lost, billing-sync reads it again, for a week", async () => {
    const t = await setup();
    const { txns } = await unboundThenDeleted(t, 1);
    await t.sync();
    await t.fake.settled();
    t.fake.deliver = false;
    await t.fake.settleRefund(t.fake.adjustments[0]!.id, "approved");
    t.advance(60_000);
    expect(await t.sync()).toMatchObject({ counts: { refunds: 1 } });
    const [approved, pending] = [t.fake.adjustments[0]!.transaction_id, t.fake.adjustments[1]!.transaction_id];
    expect(await refundOf(t)).toBe(`refunded in full: 1 payment (${approved}); refund requested, awaiting the provider's approval: 1 payment (${pending})`);
    expect(await open(t)).toBe(true);
    expect([...txns].sort()).toEqual([approved, pending].sort());
    // Still pending after a week: left as requested, for support.
    t.advance(8 * 86_400_000);
    expect(await t.sync()).not.toMatchObject({ counts: { refunds: expect.anything() } });
    expect(posts(t)).toHaveLength(2);
  });

  it("a payment support refunded in part before is noted for support, not asked in full (nit)", async () => {
    const t = await setup();
    const { sub, txns } = await unboundThenDeleted(t, 0);
    t.fake.adjustments.push({ id: "adj_01partial", action: "refund", type: "partial", transaction_id: txns[0]!, subscription_id: sub.id, status: "approved", reason: "goodwill" });
    await t.sync();
    expect(await refundOf(t)).toBe(`partly refunded by support before: 1 payment (${txns[0]}); refund the rest by hand`);
    expect(await open(t)).toBe(false);
    expect(posts(t)).toEqual([]);
  });

  it("every payment past Paddle's first page of 30 is found and refunded (nit)", async () => {
    const t = await setup();
    await acme(t);
    const sub = await t.subscribe("month");
    for (let i = 0; i < 31; i++) {
      t.advance(1000);
      await t.fake.recoverPayment(sub.id);
    }
    await t.fake.settled();
    await t.query("update orgs set deleted_at = now() where slug = 'acme'");
    t.advance(5000);
    await t.sync();
    expect(posts(t)).toHaveLength(32);
    expect(await refundOf(t)).toStartWith("refund requested, awaiting the provider's approval: 32 payments");
  });

  it("the fake lists transactions in the order asked, a page at a time (nit)", async () => {
    const t = await setup();
    const { txns } = await unboundThenDeleted(t, 2);
    const list = async (query: string) => {
      const res = await fetch(`${t.fake.url}/transactions?${query}`, { headers: { authorization: `Bearer ${t.fake.options.apiKey}`, "paddle-version": "1" } });
      return (await res.json()) as { data: { id: string }[]; meta: { pagination: { has_more: boolean } } };
    };
    expect((await list("order_by=created_at[ASC]")).data.map((x) => x.id)).toEqual(txns);
    expect((await list("order_by=created_at[DESC]")).data.map((x) => x.id)).toEqual([...txns].reverse());
    const first = await list("order_by=created_at[ASC]&per_page=2");
    expect([first.data.map((x) => x.id), first.meta.pagination.has_more]).toEqual([txns.slice(0, 2), true]);
    const second = await list(`order_by=created_at[ASC]&per_page=2&after=${txns[1]}`);
    expect([second.data.map((x) => x.id), second.meta.pagination.has_more]).toEqual([txns.slice(2), false]);
  });
});
