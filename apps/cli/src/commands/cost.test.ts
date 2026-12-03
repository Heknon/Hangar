import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { testBroker, TOKENS } from "../../../broker/src/testkit.ts";
import { cli } from "../test-helpers.ts";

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
    expect((await cli(["cost"], as(TOKENS.bob))).err).toMatch(/^nothing cost anything in \d{4}-\d\d for bob\nnext: hangar new <name>\n$/);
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
    expect(refused.err).toContain("your monthly budget of USD 0.01 is used up");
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

