import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { Policy, type CostReport } from "@hangar/protocol";
import { testBroker, testPolicy, TOKENS } from "../../../broker/src/testkit.ts";
import { cli } from "../test-helpers.ts";
import * as costCommand from "./cost.ts";

/** hangar cost, hangar budget, and the hourly rate in new, status and pause, against a real broker priced from the bundled sheet. */

let t: Awaited<ReturnType<typeof testBroker>>;
const as = (token: string) => ({ env: { HANGAR_URL: t.url, HANGAR_TOKEN: token } });
const age = () => t.broker.store.db.query("update cost_ledger set started_at = started_at - interval '1 hour' where ended_at is null");
const wide = (text: string) => text.split("\n").filter((line) => line.length > 80);

beforeAll(async () => {
  t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } })) } });
});
afterAll(() => t.close());

describe("the hourly rate", () => {
  it("is printed by new, status and pause, labelled an estimate with its source", async () => {
    const made = await cli(["new", "priced"], as(TOKENS.alice));
    expect(made.code).toBe(0);
    expect(made.out).toMatch(/\ncost: \$0\.\d{4}\/hr \(estimate, sample prices as of 2026-11-01\)\n/);
    const status = await cli(["status", "priced"], as(TOKENS.alice));
    expect(status.out).toMatch(/\ncost\s+\$0\.\d{4}\/hr \(estimate, sample prices as of 2026-11-01\)\nspent\s+\$0\.\d\d so far, \$0\.\d\d this month \(estimate\)\n/);
    expect(Math.max(...status.out.split("\n").map((line) => line.length))).toBeLessThanOrEqual(80);
    // The ledger merges changes less than a second apart; each interval here is made an hour old first.
    await age();
    const paused = await cli(["pause", "priced", "--level", "stop"], as(TOKENS.alice));
    expect(paused.code).toBe(0);
    expect(paused.out).toMatch(/^priced paused \(.+\) · .+ · billed for storage · \$0\.\d{4}\/hr\n/);
    expect(JSON.parse((await cli(["status", "priced", "--json"], as(TOKENS.alice))).out).cost).toMatchObject({ currency: "USD", pricingSource: "bundled" });
    await age();
    expect((await cli(["resume", "priced"], as(TOKENS.alice))).code).toBe(0);
  });
});

describe("hangar cost", () => {
  it("reports the month by environment, and an environment's ledger", async () => {
    const report = await cli(["cost"], as(TOKENS.alice));
    expect(report.code).toBe(0);
    expect(report.out).toMatch(/^\d{4}-\d\d for alice \(estimate, bundled prices\)\naccrued\s+\$\d+\.\d\d\nforecast\s+\$\d+\.\d\d by the end of the month at today's rates\n\nENVIRONMENT\s+STATE\s+HOURLY\s+ACCRUED\s+FORECAST\npriced\s+ready\s+\$0\.\d{4}\s+\$\d+\.\d\d\s+\$\d+\.\d\d\n$/);
    expect(wide(report.out)).toEqual([]);
    const parsed = JSON.parse((await cli(["cost", "--json"], as(TOKENS.alice))).out);
    expect(parsed).toMatchObject({ owner: "alice", currency: "USD", sources: ["bundled"], byEnvironment: [{ name: "priced", pricingSource: "bundled" }] });

    const ledger = await cli(["cost", "priced"], as(TOKENS.alice));
    expect(ledger.code).toBe(0);
    expect(ledger.out).toContain("so far       $");
    // Newest first: running again, paused at stop (storage only), and the first run.
    expect(ledger.out).toMatch(/\nFROM \(UTC\)\s+TO\s+STATE\s+RATE\s+AMOUNT\n\d{4}-\d\d-\d\d \d\d:\d\d\s+now\s+\S+\s+\$0\.\d{4}\/hr\s+\$\d\.\d{4}\n(.+\n)*.+paused \(stop\)\s+\$0\.\d{4}\/hr/);
    expect(wide(ledger.out)).toEqual([]);
    const detail = JSON.parse((await cli(["cost", "priced", "--json"], as(TOKENS.alice))).out);
    expect(detail.soFar).toBeCloseTo(detail.intervals.reduce((sum: number, each: { amount: number }) => sum + each.amount, 0), 6);

    // Someone else's month: not found unless an operator admin (whether they have one is not said); bob has nothing yet.
    expect(await cli(["cost", "--owner", "alice"], as(TOKENS.bob))).toMatchObject({ code: 3, err: "error not_found: no cost report for alice\n" });
    expect((await cli(["cost"], as(TOKENS.bob))).err).toMatch(/^no priced environments in \d{4}-\d\d\nnext: hangar new <name>\n$/);
    expect(await cli(["cost", "--month", "2026-13"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("--month is a month like 2026-11") });
    expect(await cli(["cost", "priced", "--month", "2026-11"], as(TOKENS.alice))).toMatchObject({ code: 2 });
  });
});

describe("hangar budget", () => {
  it("sets, lists and removes a budget; a reached hard cap refuses a create, naming the next steps", async () => {
    expect((await cli(["budget", "list"], as(TOKENS.alice))).err).toBe("you have no budgets\nnext: hangar budget set user <amount>\n");
    const set = await cli(["budget", "set", "user", "50", "--thresholds", "50,90"], as(TOKENS.alice));
    expect(set.code).toBe(0);
    expect(set.out).toMatch(/^user:alice has a budget of \$50\.00 a month \(warns at 50, 90%\)\n\d{4}-\d\d: \$\d+\.\d\d spent, \d+% used\nnext: hangar budget list\n$/);
    const listed = await cli(["budget", "list"], as(TOKENS.alice));
    expect(listed.out).toMatch(/^BUDGET\s+AMOUNT\s+SPENT\s+USED\s+FORECAST\s+CAP\nuser:alice\s+\$50\.00\s+\$\d+\.\d\d\s+\d+%\s+\$\d+\.\d\d\s+warn only\n$/);
    expect(JSON.parse((await cli(["budget", "list", "--json"], as(TOKENS.alice))).out).items).toMatchObject([{ kind: "user", subject: "alice", amount: 50, thresholds: [50, 90] }]);
    expect((await cli(["cost"], as(TOKENS.alice))).out).toMatch(/\nbudget\s+\$50\.00 a month · \d+% used\n/);

    // Bob may not set alice's; usage errors before any call.
    expect(await cli(["budget", "set", "user:alice", "5"], as(TOKENS.bob))).toMatchObject({ code: 4 });
    expect(await cli(["budget", "set", "team:x", "5"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("team:x is not a scope") });
    expect(await cli(["budget", "set", "user", "-5"], as(TOKENS.alice))).toMatchObject({ code: 2 });
    expect(await cli(["budget", "set", "user", "5", "--thresholds", "50,abc"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("--thresholds") });

    // A tiny hard cap that this month's spend has passed: the next create is refused with the amounts and what to do.
    await t.broker.store.db.query("update cost_ledger set compute_rate = 1000, started_at = greatest(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC', now() - interval '1 minute') where ended_at is null");
    const capped = await cli(["budget", "set", "user", "0.01", "--hard-cap", "--json"], as(TOKENS.alice));
    expect(JSON.parse(capped.out)).toMatchObject({ hardCap: true, capped: true });
    const refused = await cli(["new", "another"], as(TOKENS.alice));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("your monthly budget of $0.01 is used up");
    expect(refused.err).toContain("hangar budget set user <amount>");

    expect(await cli(["budget", "remove", "user"], as(TOKENS.alice))).toMatchObject({ code: 2 });
    await cli(["budget", "set", "org:nowhere", "5"], as(TOKENS.alice)).then((refused) => expect(refused.code).not.toBe(0));
    await cli(["budget", "set", "user", "7", "--json"], as(TOKENS.alice));
    expect(JSON.parse((await cli(["budget", "remove", "user", "--yes", "--json"], as(TOKENS.alice))).out)).toEqual({ kind: "user", subject: "alice", removed: true });
    await cli(["budget", "set", "user", "0.01", "--hard-cap"], as(TOKENS.alice));
    expect((await cli(["budget", "remove", "user", "--yes"], as(TOKENS.alice))).out).toBe("the budget for user:alice is removed\nnext: hangar budget list\n");
    expect((await cli(["new", "another", "--no-wait"], as(TOKENS.alice))).code).toBe(0);
  });
});


/** Review round 1: a broker with a priced provider (local) and one nothing prices (rack). */
describe("review round 1", () => {
  let r: Awaited<ReturnType<typeof testBroker>>;
  const on = (token: string) => ({ env: { HANGAR_URL: r.url, HANGAR_TOKEN: token } });
  beforeAll(async () => {
    r = await testBroker({
      providers: {
        local: inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } })),
        rack: inProcessClient(memoryProvider({ readyAfterMs: 0 })),
      },
    });
  });
  afterAll(() => r.close());
  const ageAll = () => r.broker.store.db.query("update cost_ledger set started_at = started_at - interval '1 hour', ended_at = ended_at - interval '1 hour'");

  it("shows the rate before anything bills: spec per provider, new before it creates, resume after (S8)", async () => {
    const spec = await cli(["spec", "--template", "default"], on(TOKENS.alice));
    expect(spec.out).toMatch(/\nPROVIDER\s+RUNS IT\s+ESTIMATE\s+WHY NOT\n/);
    expect(spec.out).toMatch(/\nlocal\s+yes\s+\$0\.\d{4}\/hr\s/);
    expect(spec.out).toMatch(/\nrack\s+yes\s+not priced\s/);
    expect(spec.out).toContain("estimates: sample prices as of 2026-11-01");
    expect((await cli(["new", "--help"], on(TOKENS.alice))).out).toContain("hangar spec");
    const made = await cli(["new", "early", "--provider", "local"], on(TOKENS.alice));
    expect(made.code).toBe(0);
    // Before the create, on stderr, ahead of the progress lines.
    expect(made.err).toMatch(/^estimate: \$0\.\d{4}\/hr on local \(sample prices as of 2026-11-01\)\n/);
    await ageAll();
    expect((await cli(["pause", "early"], on(TOKENS.alice))).code).toBe(0);
    await ageAll();
    const resumed = await cli(["resume", "early"], on(TOKENS.alice));
    expect(resumed.out).toMatch(/^early is running again, same files\ncost: \$0\.\d{4}\/hr \(estimate, sample prices as of 2026-11-01\) · so far \$0\.\d\d\n/);
    const unpriced = await cli(["new", "bare", "--provider", "rack"], on(TOKENS.alice));
    expect(unpriced.code).toBe(0);
    expect(unpriced.err).not.toContain("estimate:");
  });

  it("prints so far after a pause, as next.md section 2 says (S10)", async () => {
    expect((await cli(["new", "spender", "--provider", "local"], on(TOKENS.root))).code).toBe(0);
    await ageAll();
    const paused = await cli(["pause", "spender"], on(TOKENS.root));
    expect(paused.out).toMatch(/^spender paused \(.+\) · .+ · \$0\.\d{4}\/hr\nso far \$0\.\d\d \(estimate\)\n/);
  });

  it("says an unpriced environment is not priced, rather than $0.00 (S9)", async () => {
    await cli(["new", "unp", "--provider", "rack"], on(TOKENS.bob));
    const detail = await cli(["cost", "unp"], on(TOKENS.bob));
    expect(detail).toMatchObject({ code: 0, out: "unp is not priced (its provider does not price environments)\n" });
    expect((await cli(["status", "unp"], on(TOKENS.bob))).out).toMatch(/\ncost\s+not priced \(its provider does not price environments\)\n/);
    // Bob has nothing priced: the month says so, and names what is not priced.
    const month = await cli(["cost"], on(TOKENS.bob));
    expect(month.err).toMatch(/^no priced environments in \d{4}-\d\d\nnot priced: unp \(its provider does not price environments\)\n/);
    await cli(["new", "pri", "--provider", "local"], on(TOKENS.bob));
    await ageAll();
    expect((await cli(["cost"], on(TOKENS.bob))).out).toMatch(/\nnot priced: unp \(its provider does not price environments\)\n$/);
  });

  it("raises a budget without dropping its hard cap, and drops it only when asked (S3)", async () => {
    await cli(["budget", "set", "user", "5", "--hard-cap", "--thresholds", "90"], on(TOKENS.root));
    const raised = JSON.parse((await cli(["budget", "set", "user", "6", "--json"], on(TOKENS.root))).out);
    expect(raised).toMatchObject({ amount: 6, hardCap: true, thresholds: [90] });
    const dropped = JSON.parse((await cli(["budget", "set", "user", "6", "--no-hard-cap", "--thresholds", "", "--json"], on(TOKENS.root))).out);
    expect(dropped).toMatchObject({ hardCap: false, thresholds: [] });
  });

  it("refuses amounts that are not amounts before asking the broker, in words (nits)", async () => {
    expect(await cli(["budget", "set", "user", "-5"], on(TOKENS.root))).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: -5 is not an amount: give a positive number like 50\n/) });
    expect(await cli(["budget", "set", "user", "99999999999"], on(TOKENS.root))).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: 99999999999 is more than a budget can be \(at most 1000000000\)\n/) });
    expect((await cli(["budget", "set", "--help"], on(TOKENS.root))).out).toContain("--no-hard-cap");
  });

  it("shows no budget for a past month (S7), and amounts in one format with no (at budget)", async () => {
    // Nothing of hers runs, so the running limit does not refuse it first.
    for (const name of ["early", "bare"]) expect((await cli(["pause", name], on(TOKENS.alice))).code).toBe(0);
    await cli(["budget", "set", "user", "0.01", "--hard-cap"], on(TOKENS.alice));
    expect((await cli(["cost"], on(TOKENS.alice))).out).toMatch(/\nbudget\s+\$0\.01 a month/);
    const past = await cli(["cost", "--month", "2020-01"], on(TOKENS.alice));
    expect(past.out + past.err).not.toContain("budget");
    const refused = await cli(["new", "over", "--provider", "local"], on(TOKENS.alice));
    expect(refused.err).toContain("your monthly budget of $0.01 is used up");
    expect(refused.err).not.toContain("(at budget)");
  });
});

describe("review round 2", () => {
  let r: Awaited<ReturnType<typeof testBroker>>;
  let euro: Awaited<ReturnType<typeof testBroker>>;
  const on = (token: string) => ({ env: { HANGAR_URL: r.url, HANGAR_TOKEN: token } });
  const inEuro = (token: string) => ({ env: { HANGAR_URL: euro.url, HANGAR_TOKEN: token } });
  beforeAll(async () => {
    // A create that names no provider goes to rack, which nothing prices, though local is listed first.
    r = await testBroker({
      config: { defaultProvider: "rack" },
      providers: {
        local: inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } })),
        rack: inProcessClient(memoryProvider({ readyAfterMs: 0 })),
      },
    });
    euro = await testBroker({ policy: Policy.parse({ ...testPolicy(), cost: { currency: "EUR" } }), providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } })) } });
  });
  afterAll(async () => {
    await r.close();
    await euro.close();
  });

  it("estimates the provider a create without --provider uses (8)", async () => {
    const made = await cli(["new", "where"], on(TOKENS.alice));
    expect(made.code).toBe(0);
    expect(made.out).toContain("where is ready on rack");
    expect(made.err).not.toContain("estimate:");
    const named = await cli(["new", "there", "--provider", "local"], on(TOKENS.alice));
    expect(named.err).toMatch(/^estimate: \$0\.\d{4}\/hr on local \(sample prices as of 2026-11-01\)\n/);
  });

  it("estimates the provider a token with limits creates on (follow-up, L1b)", async () => {
    const res = await fetch(`${r.url}/v1/me/tokens`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.bob}`, "content-type": "application/json" }, body: JSON.stringify({ name: "ci", scopes: ["envs:read", "envs:create"], expiresIn: "1d", limits: { provider: "local" } }) });
    const { token } = (await res.json()) as { token: string };
    const made = await cli(["new", "limited"], on(token));
    expect(made.out).toContain("limited is ready on local");
    expect(made.err).toMatch(/^estimate: \$0\.\d{4}\/hr on local \(sample prices as of 2026-11-01\)\n/);
  });

  it("prints no estimate for a create the broker refuses (nits)", async () => {
    expect((await cli(["new", "spent", "--provider", "local"], on(TOKENS.root))).code).toBe(0);
    await r.broker.store.db.query("update cost_ledger set started_at = started_at - interval '2 hours' where ended_at is null");
    expect((await cli(["budget", "set", "user", "0.01", "--hard-cap"], on(TOKENS.root))).code).toBe(0);
    const refused = await cli(["new", "more", "--provider", "local"], on(TOKENS.root));
    expect(refused.code).toBe(4);
    expect(refused.err).toContain("error quota_exceeded:");
    expect(refused.err).not.toContain("estimate:");
  });

  it("checks for a negative number only where the amount goes (nits)", async () => {
    expect((await cli(["budget", "set", "user", "-5"], on(TOKENS.bob))).err).toContain("-5 is not an amount");
    expect((await cli(["budget", "set", "user", "--", "-5"], on(TOKENS.bob))).err).toContain("-5 is not an amount");
    const thresholds = await cli(["budget", "set", "user", "5", "--thresholds", "-5"], on(TOKENS.bob));
    expect(thresholds.code).toBe(2);
    expect(thresholds.err).not.toContain("is not an amount");
    expect(thresholds.err).toContain("--thresholds");
  });

  it("says why an environment is not priced: a source in another currency (6)", async () => {
    expect((await cli(["new", "eu", "--provider", "local"], inEuro(TOKENS.alice))).code).toBe(0);
    expect((await cli(["status", "eu"], inEuro(TOKENS.alice))).out).toMatch(/\ncost\s+not priced \(priced in USD; policy is EUR\)\n/);
    expect((await cli(["cost", "eu"], inEuro(TOKENS.alice))).out).toBe("eu is not priced (priced in USD; policy is EUR)\n");
    expect((await cli(["cost"], inEuro(TOKENS.alice))).err).toContain("not priced: eu (priced in USD; policy is EUR)\n");
  });

  it("drops the field from a refused pause level (nits)", async () => {
    expect((await cli(["new", "lvl", "--provider", "local"], on(TOKENS.bob))).code).toBe(0);
    const refused = await cli(["pause", "lvl", "--level", "park"], on(TOKENS.bob));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("cannot pause at level park");
    expect(refused.err).not.toContain("(at level)");
  });

  it("forecasts billing at the rates of whose month it is, and shows billed in another currency apart (3, nits)", () => {
    const base: CostReport = { owner: "org:acme", month: "2026-12", currency: "EUR", accrued: 1, forecast: 2, sources: ["ratecard"], byEnvironment: [], byProvider: [], byTemplate: [], byUser: [], billed: { amount: 1, forecast: 3, through: "2026-12-02", sources: ["aws-cost-explorer"] } };
    expect(costCommand.renderReport(base, "org")).toMatch(/\nbilled by\s+€3\.00 by the end of the month at the org's rates\n/);
    expect(costCommand.renderReport(base, "own")).toContain("at your rates");
    expect(costCommand.renderReport(base, "other")).toContain("at their rates");
    const usd = costCommand.renderReport({ ...base, billed: undefined, otherCurrencies: [{ currency: "USD", accrued: 0, forecast: 0, billed: 100 }] }, "own");
    expect(usd).toMatch(/\nin USD\s+\$100\.00 billed, not added in\n/);
  });
});

describe("hangar currency", () => {
  it("chooses the currency amounts are shown in, and hangar cost converts to it, marked ≈", async () => {
    const rated = await testBroker({
      config: { cost: { exchangeRates: { source: "fixed", asOf: "2026-12-01", perUsd: { EUR: 0.5 } } } },
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } })) },
    });
    try {
      const env = { env: { HANGAR_URL: rated.url, HANGAR_TOKEN: TOKENS.alice } };
      expect((await cli(["new", "euro-view"], env)).code).toBe(0);
      const shown = await cli(["currency"], env);
      expect(shown.out).toMatch(/^shown in\s+USD \(the default\)\nkept in\s+USD\nrates\s+the operator's rates of 2026-12-01\nnext: hangar currency set EUR\n$/);
      const set = await cli(["currency", "set", "eur", "--json"], env);
      expect(JSON.parse(set.out)).toMatchObject({ display: "EUR", displayFrom: "user" });
      const report = await cli(["cost"], env);
      expect(report.out).toMatch(/\neuro-view\s+ready\s+≈€0\.\d{4}\s+≈€\d+\.\d\d/);
      expect(report.out).toContain("≈ converted from USD to EUR at the operator's rates of 2026-12-01\n");
      // The API's answer stays in dollars; --currency USD shows them as they are.
      expect(JSON.parse((await cli(["cost", "--json"], env)).out)).toMatchObject({ currency: "USD" });
      expect((await cli(["cost", "--currency", "USD"], env)).out).not.toContain("≈");
      expect((await cli(["cost", "--currency", "JPY"], env)).out).toContain("amounts are in USD: the broker has no exchange rate for JPY\n");
      expect((await cli(["currency", "set", "ZZZ"], env)).err).toMatch(/ZZZ is not a currency code/);
      expect(JSON.parse((await cli(["currency", "unset", "--json"], env)).out)).toMatchObject({ display: "USD", displayFrom: "default" });
    } finally {
      await rated.close();
    }
  });
});
