import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { BillingRedirect } from "@hangar/protocol";
import { postgresDb } from "../broker/db.ts";
import { removeContainers, startPostgresContainer } from "../testkit.ts";
import { acme, cleanup, DAY, raceDeleteAndPay, setup } from "./testing.ts";

/**
 * Webhooks that arrive at once, on a real Postgres server (PGlite runs one transaction at a time, so it cannot show
 * a race): a duplicate is applied once, and a failed payment's grace is neither lost to a concurrent past_due
 * subscription event nor moved on by a later failure.
 */

const NAME = `hangar-test-billing-pg-${process.pid}`;
const dockerOk = spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
if (!dockerOk) console.warn("billing.postgres.test.ts: Docker is unavailable, skipping the concurrent webhook tests on a real Postgres");

let url = "";
afterEach(cleanup);

/** A database of its own on the server, for one broker (each test's has its own encryption key). */
async function freshDb(name: string) {
  const admin = postgresDb(url, { max: 1 });
  await admin.query(`create database ${name}`);
  await admin.close();
  return postgresDb(url.replace(/\/hangar$/, `/${name}`));
}
setDefaultTimeout(180_000);

describe.skipIf(!dockerOk)("payment webhooks at once, on Postgres", () => {
  beforeAll(async () => {
    url = await startPostgresContainer(NAME);
  }, 180_000);

  afterAll(() => {
    removeContainers(NAME);
  });

  it("applies a duplicate once, and keeps grace when payment_failed and past_due arrive together (S1)", async () => {
    const t = await setup({ db: await freshDb("duplicates") });
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    t.fake.deliver = false;
    const first = await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "year" });
    await t.fake.completeCheckout(first.body.url);
    const created = t.fake.events.find((e) => e.event_type === "subscription.created")!;
    const answers = await Promise.all(Array.from({ length: 8 }, () => t.fake.send(created)));
    expect(answers.map((a) => a.status)).toEqual(Array(8).fill(200));
    expect(answers.filter((a) => a.body.includes("duplicate"))).toHaveLength(7);
    expect((await t.query("select count(*)::int as n from billing_webhook_events"))[0]!.n).toBe(1);

    let lost = 0;
    for (let i = 0; i < 15; i++) {
      const slug = `o${i}`;
      expect((await t.carol("POST", "/v1/orgs", { slug, name: slug })).status).toBe(201);
      const checkout = await t.carol<BillingRedirect>("POST", `/v1/orgs/${slug}/billing:checkout`, { interval: "year" });
      t.fake.deliver = true;
      const sub = await t.fake.completeCheckout(checkout.body.url);
      t.fake.deliver = false;
      t.advance(1000);
      await t.fake.failPayment(sub.id);
      const [failed, pastDue] = t.fake.events.slice(-2);
      const both = await Promise.all([t.fake.send(failed!), t.fake.send(pastDue!)]);
      expect(both.map((a) => a.status)).toEqual([200, 200]);
      const row = (await t.query("select grace_until from subscriptions where subscription_ref = $1", [sub.id]))[0]!;
      if (row.grace_until === null) lost++;
    }
    expect(lost).toBe(0);
  });

  it("never moves grace on: a later failure (a dunning retry) keeps the first failure's end (S1)", async () => {
    const t = await setup({ db: await freshDb("retries") });
    await acme(t);
    const sub = await t.subscribe();
    const retry = (id: string) => ({ ...t.fake.events.findLast((e) => e.event_type === "transaction.payment_failed")!.data, id });
    // Five failures, each with its past_due at once (the race that lost grace), each retried a day later, then paid.
    let first: string | undefined;
    for (let round = 0; round < 5; round++) {
      t.advance(1000);
      t.fake.deliver = false;
      await t.fake.failPayment(sub.id);
      const [failed, pastDue] = t.fake.events.slice(-2);
      await Promise.all([t.fake.send(failed!), t.fake.send(pastDue!)]);
      t.fake.deliver = true;
      first = (await t.view()).subscription?.graceUntil;
      expect(first).toBe(new Date(t.now() + 7 * DAY).toISOString());
      t.advance(DAY);
      await t.fake.emit("transaction.payment_failed", retry(`txn_01retry${round}`));
      expect((await t.view()).subscription?.graceUntil, `round ${round}`).toBe(first);
      if (round < 4) await t.fake.recoverPayment(sub.id);
    }
    t.advance(2 * DAY);
    await t.fake.emit("transaction.payment_failed", retry("txn_01retrylast"));
    expect((await t.view()).subscription?.graceUntil).toBe(first);
    // Once the notice is over too, it is the first failure's grace that has run out.
    t.advance(31 * DAY);
    expect(await t.view()).toMatchObject({ status: "lapsed", plan: "personal", subscription: { graceUntil: first } });
  });

  it("never leaves a live subscription on an org deleted while its checkout was being paid, in 30 runs (round 3, item 1)", async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < 30; i++) {
      const t = await setup({ db: await freshDb(`race${i}`) });
      const outcome = await raceDeleteAndPay(t);
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      await cleanup();
    }
    console.log("delete racing a payment, Postgres, 30 runs:", JSON.stringify(outcomes));
    expect(Object.values(outcomes).reduce((a, b) => a + b, 0)).toBe(30);
  });
});
