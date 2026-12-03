import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { BillingConflict, BillingRedirect } from "@hangar/protocol";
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
    expect(await conflictOf(t)).toMatchObject([{ kind: "deleted-org", subscription: sub.id, refund: expect.stringMatching(/^refunded in full: 1 payment/) }]);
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
    await t.query("insert into billing_checkout_locks (org_id, at) values ($1, $2)", [id, new Date(t.now()).toISOString()]);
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

describe("a deleted org's refund (round 3, item 2)", () => {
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
    expect((await conflictOf(t))[0]!.refund).toBe(`refunded in full: 1 payment (${txns[0]})`);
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
    expect((await conflictOf(t))[0]!.refund).toStartWith("refunded in full: 1 payment");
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
    expect((await conflictOf(t))[0]!.refund).toStartWith("refunded in full: 2 payments");
  });

  it("a refusal of one payment is kept for it, and the others are refunded", async () => {
    const t = await setup();
    t.fake.failures.push({ match: /^POST \/adjustments$/, status: 400, error: { type: "request_error", code: "adjustment_transaction_not_refundable", detail: "card scheme" } });
    const { txns } = await unboundThenDeleted(t, 1);
    await t.sync();
    const refund = (await conflictOf(t))[0]!.refund!;
    const refused = posts(t)[0]!;
    const other = txns.find((id) => id !== refused)!;
    expect(refund).toBe(`refunded in full: 1 payment (${other}); refused by the provider: ${refused} (adjustment_transaction_not_refundable); refund it by hand`);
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
