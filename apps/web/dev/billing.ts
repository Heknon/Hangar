/**
 * dev-real in cloud mode (HANGAR_DEV_BILLING):
 * - `beta`: the free beta (no payment provider);
 * - `notice`: payments just turned on against the fake of Paddle's API, so owners are in their 30 days' notice;
 * - `paddle`: payments on for 40 days, so Team needs a subscription, with orgs in each state the Billing page shows.
 * Checkout and portal links point at the fake's made-up hosts, so following one goes nowhere; the seed pays for the
 * checkouts itself.
 */
import type { BrokerConfig } from "../../broker/src/config.ts";
import type { Broker } from "../../broker/src/broker/broker.ts";
import { FakePaddle } from "../../broker/src/billing/paddle-fake.ts";

const KEY = "pdl_sdbx_apikey_dev0fake0key";
const SECRET = "pdl_ntfset_dev0fake0secret";
const PRICES = { month: "pri_01devmonth", year: "pri_01devyear" };
const which = process.env.HANGAR_DEV_BILLING;
const payments = which === "paddle" || which === "notice";

export async function billingConfig(config: BrokerConfig, port: number): Promise<FakePaddle | undefined> {
  if (!which) return undefined;
  config.mode = "cloud";
  if (!payments) return undefined;
  const fake = new FakePaddle({ apiKey: KEY, webhookSecret: SECRET, prices: { [PRICES.month]: { interval: "month", unitCents: 500 }, [PRICES.year]: { interval: "year", unitCents: 4800 } }, webhookUrl: `http://127.0.0.1:${port}/v1/billing/paddle` });
  await fake.listen();
  process.env.PADDLE_API_KEY = KEY;
  process.env.PADDLE_WEBHOOK_SECRET = SECRET;
  config.billing = {
    ...config.billing,
    payments: { provider: "paddle", paddle: { environment: "sandbox", apiUrl: fake.url, apiKeyEnv: "PADDLE_API_KEY", webhookSecretEnv: "PADDLE_WEBHOOK_SECRET", prices: PRICES, toleranceSeconds: 30, allowPrivate: ["127.0.0.1/32"] } },
    enterpriseOrgs: ["bigco"],
    seatSyncDelaySeconds: 10,
    syncSeconds: 15,
  };
  console.log(`billing: payments on, Paddle fake on ${fake.url}`);
  return fake;
}

/**
 * acme (active, yearly, two invoices), studio (never subscribed), labs (a failed payment, in grace), oldco (grace
 * over: read-only), gone (canceled), pausedco (paused), bigco (Enterprise). With `beta`, acme alone; with
 * `notice`, acme and labs (subscribed, its payment failed).
 */
export async function seedBilling(b: Broker, fake: FakePaddle | undefined): Promise<void> {
  if (!which) return;
  // The orgs are the console's alice's: her password sign-in's user (the static token's "alice" is another user).
  const signIn = async (username: string) => (await b.accounts.login({ username, password: "hangar" }, "127.0.0.1")).user.id;
  const alice = { id: await signIn("alice"), admin: false, via: "session" } as never;
  const bob = await signIn("bob");
  for (const [id, name] of [["carol", "Carol Diaz"], ["dave", "Dave Okafor"], ["erin", "Erin Walsh"]] as const) {
    await b.store.upsertUser({ id, name, email: `${id}@example.test`, admin: false, source: "password" }, false);
  }
  const org = async (slug: string, name: string, members: string[]) => {
    // The cost seed (dev-real.ts) may have made acme already, as alice: kept, and given these members.
    await b.orgs.create(alice, { slug, name }).catch((error: { code?: string }) => {
      if (error.code !== "conflict") throw error;
    });
    for (const user of members) await b.orgs.putMember(alice, slug, { user: user === "bob" ? bob : user, role: user === "bob" ? "admin" : "member" });
  };
  await org("acme", "Acme", ["bob", "carol", "dave"]);
  if (!fake || !b.billing) return;
  const subscribe = async (slug: string, interval: "month" | "year") => {
    const { url } = await b.billing!.checkout(alice, slug, { interval });
    const sub = await fake.completeCheckout(url, { email: "billing@example.test", name: "Alice", cardholder: "Alice", address: { first_line: "1 Example Street", city: "Exampleton", postal_code: "00000", country_code: "US" } });
    await fake.settled();
    return sub;
  };
  if (which === "notice") {
    // labs subscribed, and its card failed: Team stays on through the notice, and the page says to fix the card.
    await org("labs", "Labs", ["carol"]);
    const labs = await subscribe("labs", "month");
    await fake.failPayment(labs.id);
    // Its grace ran out a day ago; the notice has not.
    await b.store.db.query("update subscriptions set grace_until = now() - interval '1 day' where subscription_ref = $1", [labs.id]);
    return;
  }
  // Once the rest of dev-real is seeded: this deployment saw payments on 40 days ago, so the notice is over (and
  // the day announced to owners goes with it: a real deployment never moves it earlier).
  await b.store.db.query("update billing_switches set first_seen_at = now() - interval '40 days', announced_required_from = null");
  await (b.billing as unknown as { init(): Promise<void> }).init();
  await org("studio", "North Studio", ["erin"]);
  // bob is a plain member here: the Billing page is not his to see.
  await b.orgs.putMember(alice, "studio", { user: bob, role: "member" });
  await org("labs", "Labs", ["carol"]);
  await org("oldco", "Old Co", []);
  await org("gone", "Gone Inc", ["dave"]);
  await org("bigco", "Big Co", ["bob", "carol", "dave", "erin"]);
  await org("pausedco", "Paused Co", ["erin"]);
  const acme = await subscribe("acme", "year");
  await fake.recoverPayment(acme.id);
  const labs = await subscribe("labs", "month");
  await fake.failPayment(labs.id);
  const oldco = await subscribe("oldco", "month");
  await fake.failPayment(oldco.id);
  // Its grace ran out a day ago.
  await b.store.db.query("update subscriptions set grace_until = now() - interval '1 day' where subscription_ref = $1", [oldco.id]);
  const gone = await subscribe("gone", "month");
  await fake.cancel(gone.id);
  await fake.pause((await subscribe("pausedco", "month")).id);
}
