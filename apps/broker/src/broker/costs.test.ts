import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type ApiToken, type BudgetStatus, type CostReport, type Environment, type EnvironmentCostDetail, type ResolvedSpec, type SpecCheckResponse } from "@hangar/protocol";
import { accrued, BUNDLED_LABEL, bundledSheet, httpLivePricing } from "@hangar/pricing";
import { startPriceServer } from "@hangar/pricing/testing";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { capturingLogger } from "@hangar/telemetry/testing";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, shareEnv, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import type { BudgetAlert } from "./costs.ts";
import type { Db } from "./db.ts";

const TOKEN = { ...TOKENS, frank: "frank-token-0123456789a", erin: "erin-token-0123456789ab" };
/** us-east-1's bundled sample prices for what the default template asks for: 2 CPUs, 4 GB, 10 GB (t3.medium). */
const COMPUTE = 0.0416;
const DISK_GB_HOUR = 0.08 / 730;
const RUNNING = COMPUTE + 10 * DISK_GB_HOUR;

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(
  options: {
    policy?: Record<string, unknown>;
    live?: ReturnType<typeof httpLivePricing>;
    pricing?: boolean;
    config?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
    notify?: (alert: BudgetAlert) => Promise<void>;
    providers?: Record<string, ReturnType<typeof inProcessClient>>;
    logger?: ReturnType<typeof capturingLogger>;
    memory?: Parameters<typeof memoryProvider>[0];
    /** Another broker's database and data directory (its keys), as several brokers share them. */
    database?: Db;
    dataDir?: string;
  } = {},
) {
  const dataDir = options.dataDir ?? tempDir();
  const memory = memoryProvider({ readyAfterMs: 0, ...options.memory, ...(options.pricing === false ? {} : { pricing: { cloud: "aws", region: "us-east-1", ...(options.live ? { live: options.live } : {}) } }) });
  const tokens = Object.fromEntries(Object.entries(TOKEN).map(([user, token]) => [token, { user, ...(user === "root" ? { admin: true } : {}) }]));
  const broker = await startBroker(testConfig(dataDir, { auth: { tokens }, ...options.config }), {
    db: options.database ?? testDb(),
    providers: { local: inProcessClient(memory), ...options.providers },
    policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" }, ...options.policy }),
    templates: testTemplates(),
    reaper: false,
    logger: options.logger ?? silentLogger,
    ...(options.env ? { env: options.env } : {}),
    ...(options.notify ? { budgetNotifier: options.notify } : {}),
  });
  running.push(broker);
  const as = (who: keyof typeof TOKEN | string) => api(broker.url, TOKEN[who as keyof typeof TOKEN] ?? who);
  const db = broker.broker.store.db;
  /** Moves an environment's whole ledger `hours` into the past, as if that much time had gone by. */
  const age = async (envId: string, hours: number) => {
    await db.query("update cost_ledger set started_at = started_at - make_interval(secs => $2), ended_at = ended_at - make_interval(secs => $2) where env_id = $1", [envId, hours * 3600]);
  };
  const create = async (who = "alice", body: Record<string, unknown> = {}) => {
    const response = await as(who)<Environment>("POST", "/v1/environments", { template: "default", ...body });
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    return response.body;
  };
  return { broker, as, db, age, create };
}

describe("cost", () => {
  it("prices a new environment from bundled samples, labelled, with each pause level's rate", async () => {
    const t = await setup();
    const env = await t.create();
    expect(env.cost).toMatchObject({ currency: "USD", pricingSource: "bundled", label: BUNDLED_LABEL, hourly: Math.round(RUNNING * 1e6) / 1e6 });
    expect(env.pauseLevels.map((level) => [level.level, level.costHourly])).toEqual([
      // The memory provider's stop keeps the disk and bills it; archive keeps a snapshot of it in S3 at its rate.
      ["stop", Math.round(10 * DISK_GB_HOUR * 1e6) / 1e6],
      ["archive", Math.round((10 * 0.023 / 730) * 1e6) / 1e6],
    ]);
    // New Environment's estimate, per provider, from the same source.
    const check = await t.as("alice")<SpecCheckResponse>("POST", "/v1/specs:check", { template: "default" });
    expect(check.body.providers[0]!.estimate).toMatchObject({ pricingSource: "bundled", computeHourly: COMPUTE, size: { sku: "t3.medium" }, label: BUNDLED_LABEL });
  });

  it("keeps `so far` equal to the ledger, interval by interval, across a pause and a resume", async () => {
    const t = await setup();
    const env = await t.create();
    await t.age(env.envId, 2);
    const paused = await t.as("alice")<Environment>("POST", `/v1/environments/${env.envId}:pause`, {});
    expect(paused.body.pause).toMatchObject({ level: "stop", costHourly: Math.round(10 * DISK_GB_HOUR * 1e6) / 1e6 });
    expect(paused.body.cost!.hourly).toBe(Math.round(10 * DISK_GB_HOUR * 1e6) / 1e6);
    await t.age(env.envId, 3);
    expect((await t.as("alice")("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(202);
    await t.age(env.envId, 1);

    const detail = (await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body;
    // Newest first. It was still `pending` when the clock moved on (the memory provider is ready at once, which
    // the broker sees at its next look); pausing wrote its state, then its level, which became one interval.
    expect(detail.intervals.map((each) => [each.state, each.level ?? null])).toEqual([
      ["ready", null],
      ["paused", "stop"],
      ["pending", null],
    ]);
    // Up 2 h, stopped 3 h (disk only), running 1 h: what each interval says, and what they add up to.
    const expected = 3 * RUNNING + 3 * 10 * DISK_GB_HOUR;
    expect(detail.soFar).toBeCloseTo(expected, 4);
    expect(detail.soFar).toBeCloseTo(detail.intervals.reduce((sum, each) => sum + each.amount, 0), 5);
    const at = Date.parse(detail.asOf);
    expect(accrued(detail.intervals, at)).toBeCloseTo(detail.soFar, 5);
    // The environment's own `so far` is the ledger's.
    const shown = (await t.as("alice")<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(shown.cost!.soFar).toBeCloseTo(detail.soFar, 4);
    const listed = (await t.as("alice")<{ items: Environment[] }>("GET", "/v1/environments")).body.items.find((each) => each.envId === env.envId)!;
    expect(listed.cost!.soFar).toBeCloseTo(detail.soFar, 4);

    // Deleting ends the last interval: nothing accrues after.
    expect((await t.as("alice")("DELETE", `/v1/environments/${env.envId}`)).status).toBe(200);
    const { rows } = await t.db.query<{ open: number }>("select count(*)::int as open from cost_ledger where env_id = $1 and ended_at is null", [env.envId]);
    expect(rows[0]!.open).toBe(0);
  });

  it("works offline: an unreachable live source falls back to bundled sample prices, and says so", async () => {
    const asked: string[] = [];
    // No network: every request fails as an air-gapped install's would.
    const live = httpLivePricing({
      url: "https://pricing.example.invalid",
      timeoutMs: 200,
      fetch: (async (input: string | URL | Request) => {
        asked.push(String(input));
        throw new TypeError("fetch failed: getaddrinfo ENOTFOUND pricing.example.invalid");
      }) as unknown as typeof fetch,
    });
    const t = await setup({ live });
    const env = await t.create();
    expect(asked).toEqual(["https://pricing.example.invalid/aws/us-east-1.json"]);
    expect(env.cost).toMatchObject({ pricingSource: "bundled", label: "sample prices as of 2026-11-01" });
    const detail = (await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body;
    expect(detail.estimate!.notes.map((note) => note.text)).toContain(`These are ${BUNDLED_LABEL}, shipped with this release; your bill can differ.`);
  });

  it("uses live prices when they answer, cached a day in Postgres", async () => {
    const sheet = { ...bundledSheet("aws", "us-east-1")!, asOf: "2026-12-01T00:00:00Z", compute: { "t3.medium": { onDemand: 0.05 } } };
    const server = await startPriceServer([sheet]);
    try {
      const t = await setup({ live: httpLivePricing({ url: server.url, name: "test prices" }) });
      const first = await t.create();
      const second = await t.create();
      for (const env of [first, second]) expect(env.cost).toMatchObject({ pricingSource: "live", label: "live prices from test prices", hourly: Math.round((0.05 + 10 * DISK_GB_HOUR) * 1e6) / 1e6 });
      expect(server.asked).toEqual(["/aws/us-east-1.json"]);
      const { rows } = await t.db.query<{ n: number }>("select count(*)::int as n from price_cache where source = 'live'");
      expect(rows[0]!.n).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("prices providers with no estimate from policy's rate card, and shows no cost where nothing prices it", async () => {
    const card = { providers: ["loc*"], name: "Platform chargeback", cpuHourly: 0.01, memoryGbHourly: 0.002, diskGbMonthly: 0.1 };
    const priced = await setup({ pricing: false, policy: { cost: { ratecards: [card] } } });
    const env = await priced.create();
    expect(env.cost).toMatchObject({ pricingSource: "ratecard", label: "Platform chargeback", hourly: Math.round((0.02 + 0.008 + 1 / 730) * 1e6) / 1e6 });
    const unpriced = await setup({ pricing: false });
    expect((await unpriced.create()).cost).toBeUndefined();
  });

  it("reports an owner's month by environment, provider and template, and forecasts it", async () => {
    const t = await setup();
    const a = await t.create("alice", { name: "first" });
    await t.create("alice", { name: "second" });
    await t.age(a.envId, 10);
    const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
    expect(report).toMatchObject({ owner: "alice", currency: "USD", sources: ["bundled"], byUser: [] });
    expect(report.byEnvironment.map((line) => line.name)).toEqual(["first", "second"]);
    expect(report.byEnvironment[0]!.accrued).toBeCloseTo(10 * RUNNING, 3);
    expect(report.byProvider).toEqual([{ key: "local", accrued: report.accrued, forecast: report.forecast }]);
    expect(report.byTemplate[0]!.key).toBe("default");
    expect(report.byEnvironment[0]).toMatchObject({ label: BUNDLED_LABEL, currency: "USD" });
    expect(report.forecast).toBeGreaterThan(report.accrued);
    // A past month holds nothing, and forecasts nothing more.
    const past = (await t.as("alice")<CostReport>("GET", "/v1/costs?month=2020-01")).body;
    expect([past.accrued, past.forecast, past.byEnvironment]).toEqual([0, 0, []]);
    expect((await t.as("alice")("GET", "/v1/costs?month=2026-13")).status).toBe(400);
  });

  it("shows an org's cost to its owners and admins only, and a person's to them and operator admins", async () => {
    const t = await setup();
    await t.as("frank")("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    for (const user of ["alice", "erin"]) await t.as("frank")("POST", "/v1/orgs/acme/members", { user });
    const org = await t.create("alice", { org: "acme", name: "org-made" });
    await t.create("alice", { name: "own" });
    const orgReport = await t.as("frank")<CostReport>("GET", "/v1/costs?org=acme");
    expect(orgReport.status).toBe(200);
    expect(orgReport.body.byEnvironment.map((line) => [line.name, line.createdBy])).toEqual([["org-made", "alice"]]);
    expect(orgReport.body.byUser.map((line) => line.key)).toEqual(["alice"]);
    // A member (even the one who made it) does not see the org's cost; an outsider learns nothing.
    expect((await t.as("erin")("GET", "/v1/costs?org=acme")).body).toMatchObject({ error: { code: "forbidden" } });
    expect((await t.as("alice")("GET", "/v1/costs?org=acme")).status).toBe(403);
    expect((await t.as("bob")("GET", "/v1/costs?org=acme")).status).toBe(404);
    // Her own report holds her own environments, not the org's.
    expect((await t.as("alice")<CostReport>("GET", "/v1/costs")).body.byEnvironment.map((line) => line.name)).toEqual(["own"]);
    expect((await t.as("bob")("GET", "/v1/costs?owner=alice")).status).toBe(404);
    expect((await t.as("root")<CostReport>("GET", "/v1/costs?owner=alice")).body.byEnvironment).toHaveLength(1);
    // The org environment's own cost: by role on it, as every environment route is.
    expect((await t.as("alice")("GET", `/v1/environments/${org.envId}/cost`)).status).toBe(200);
    expect((await t.as("erin")("GET", `/v1/environments/${org.envId}/cost`)).status).toBe(404);
  });

  it("gives a scoped token only what its scope and limits allow", async () => {
    const t = await setup();
    await t.create("alice", { name: "ci-one" });
    await t.create("alice", { name: "other" });
    const mint = async (scopes: string[], limits?: Record<string, string>) =>
      (await t.as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: `t${Math.random().toString(36).slice(2, 7)}`, scopes, expiresIn: "1d", ...(limits ? { limits } : {}) })).body.token;
    const limited = await mint(["envs:read"], { name: "ci-*" });
    expect((await t.as(limited)<CostReport>("GET", "/v1/costs")).body.byEnvironment.map((line) => line.name)).toEqual(["ci-one"]);
    // Setting a budget needs a token that may do everything its user may.
    expect((await t.as(limited)("PUT", "/v1/budgets/user/alice", { amount: 10 })).status).toBe(403);
    expect((await t.as(await mint(["envs:create"]))("GET", "/v1/budgets")).status).toBe(200);
    expect((await t.as(await mint(["zones:request"]))("PUT", "/v1/budgets/user/alice", { amount: 10 })).status).toBe(403);
    expect((await t.as(await mint(["admin"]))("PUT", "/v1/budgets/user/alice", { amount: 10 })).status).toBe(200);
  });
});

describe("budgets", () => {
  it("are set by whom they cover: a person, an org's admins, an operator admin for templates", async () => {
    const t = await setup();
    await t.as("frank")("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    await t.as("frank")("POST", "/v1/orgs/acme/members", { user: "alice" });
    expect((await t.as("alice")<BudgetStatus>("PUT", "/v1/budgets/user/alice", { amount: 50 })).body).toMatchObject({ kind: "user", subject: "alice", amount: 50, thresholds: [50, 80, 100], hardCap: false, spent: 0, percent: 0, reached: [], capped: false });
    expect((await t.as("alice")("PUT", "/v1/budgets/user/bob", { amount: 50 })).status).toBe(403);
    expect((await t.as("alice")("PUT", "/v1/budgets/org/acme", { amount: 50 })).status).toBe(403);
    expect((await t.as("bob")("PUT", "/v1/budgets/org/acme", { amount: 50 })).status).toBe(404);
    expect((await t.as("frank")("PUT", "/v1/budgets/org/acme", { amount: 500, hardCap: true })).status).toBe(200);
    expect((await t.as("alice")("PUT", "/v1/budgets/template/default", { amount: 50 })).status).toBe(403);
    expect((await t.as("root")("PUT", "/v1/budgets/template/default", { amount: 50 })).status).toBe(200);
    expect((await t.as("root")("PUT", "/v1/budgets/team/default", { amount: 50 })).status).toBe(400);
    expect((await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: -1 })).status).toBe(400);
    // Each sees their own, and their orgs' where they are an admin; an operator admin sees all.
    expect((await t.as("alice")<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items.map((b) => `${b.kind}:${b.subject}`)).toEqual(["user:alice"]);
    expect((await t.as("frank")<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items.map((b) => `${b.kind}:${b.subject}`)).toEqual(["org:acme"]);
    expect((await t.as("root")<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items).toHaveLength(3);
    expect((await t.as("alice")("DELETE", "/v1/budgets/user/alice")).status).toBe(200);
    expect((await t.as("alice")("DELETE", "/v1/budgets/user/alice")).status).toBe(404);
  });

  it("warn once per threshold a month, and a hard cap refuses creates and resumes but stops nothing", async () => {
    const alerts: BudgetAlert[] = [];
    const t = await setup({ notify: async (alert) => void alerts.push(alert) });
    const env = await t.create();
    const paused = await t.create("alice", { name: "resting" });
    expect((await t.as("alice")("POST", `/v1/environments/${paused.envId}:pause`, {})).status).toBe(202);
    expect((await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1, thresholds: [50, 100], hardCap: true })).status).toBe(200);
    expect(await t.broker.broker.budgetTick()).toEqual({ alerts: 0, paused: 0 });
    // 20 hours at about $0.0427/h: past 50%, not yet 100%.
    await t.age(env.envId, 20);
    expect(await t.broker.broker.budgetTick()).toEqual({ alerts: 1, paused: 0 });
    expect(await t.broker.broker.budgetTick()).toEqual({ alerts: 0, paused: 0 });
    await t.age(env.envId, 10);
    expect(await t.broker.broker.budgetTick()).toEqual({ alerts: 1, paused: 0 });
    expect(alerts.map((alert) => [alert.event, alert.threshold, alert.budget.capped])).toEqual([
      ["budget.warning", 50, false],
      ["budget.exceeded", 100, true],
    ]);
    const status = (await t.as("alice")<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items[0]!;
    expect(status).toMatchObject({ reached: [50, 100], capped: true });
    // Capped: no new environment, no resume; the one running goes on.
    const refused = await t.as("alice")("POST", "/v1/environments", { template: "default" });
    expect(refused.status).toBe(429);
    expect(refused.body.error!.message).toMatch(/^your monthly budget of \$1\.00 is used up \(\$1\.\d\d spent in \d{4}-\d\d\): raise it \(hangar budget set user <amount>\), or pause environments and wait for next month$/);
    expect((await t.as("alice")("POST", `/v1/environments/${paused.envId}:resume`, {})).status).toBe(429);
    expect((await t.as("alice")<Environment>("GET", `/v1/environments/${env.envId}`)).body.state).toBe("ready");
    // Someone else's environments are not hers to spend.
    expect((await t.as("bob")("POST", "/v1/environments", { template: "default" })).status).toBe(202);
    // Raised, it works again.
    expect((await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 100, hardCap: true })).status).toBe(200);
    expect((await t.as("alice")("POST", `/v1/environments/${paused.envId}:resume`, {})).status).toBe(202);
  });

  it("pause what runs at a hard cap only when policy says so", async () => {
    const t = await setup({ policy: { cost: { budgets: { pauseAtCap: true } } } });
    const env = await t.create();
    expect((await t.as("root")("PUT", "/v1/budgets/template/default", { amount: 0.5, hardCap: true })).status).toBe(200);
    await t.age(env.envId, 24);
    expect(await t.broker.broker.budgetTick()).toEqual({ alerts: 3, paused: 1 });
    expect((await t.as("alice")<Environment>("GET", `/v1/environments/${env.envId}`)).body.state).toBe("paused");
  });

  it("is pruned by each owner's ledger retention", async () => {
    const t = await setup();
    const env = await t.create();
    await t.age(env.envId, 1);
    await t.as("alice")("POST", `/v1/environments/${env.envId}:pause`, {});
    await t.age(env.envId, 24 * 500);
    expect((await t.as("alice")("PUT", "/v1/me/retention", { costLedgerDays: 30 })).status).toBe(200);
    const { rows: before } = await t.db.query<{ n: number }>("select count(*)::int as n from cost_ledger where env_id = $1 and ended_at is not null", [env.envId]);
    expect(before[0]!.n).toBeGreaterThan(0);
    expect((await t.broker.broker.prune()).ledger).toBe(before[0]!.n);
    // The interval still open (paused, its disk kept) is never pruned: it is still accruing.
    const { rows } = await t.db.query<{ state: string; ended_at: unknown }>("select state, ended_at from cost_ledger where env_id = $1", [env.envId]);
    expect(rows).toEqual([{ state: "paused", ended_at: null }]);
  });
});

describe("billed cost", () => {
  it("syncs what Cost Explorer billed per environment, signed for `ce`, page by page, next to the estimate", async () => {
    const seen: { target: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
    let envId = "";
    const server = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk: Buffer) => (text += chunk.toString()));
      req.on("end", () => {
        const body = JSON.parse(text) as Record<string, unknown>;
        const target = String(req.headers["x-amz-target"]);
        seen.push({ target, headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
        if (target.endsWith("GetCostForecast")) return res.end(JSON.stringify({ Total: { Amount: "12.5", Unit: "USD" } }));
        const day = new Date().toISOString().slice(0, 10);
        const group = (key: string, amount: string) => ({ Keys: [key], Metrics: { UnblendedCost: { Amount: amount, Unit: "USD" } } });
        if (!body.NextPageToken) return res.end(JSON.stringify({ ResultsByTime: [{ TimePeriod: { Start: day }, Groups: [group(`hangar-env$${envId}`, "0.75"), group("hangar-env$", "9.99")] }], NextPageToken: "page-2" }));
        res.end(JSON.stringify({ ResultsByTime: [{ TimePeriod: { Start: day }, Groups: [group(`hangar-env$${envId}`, "0.25")] }] }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const t = await setup({
        config: { cost: { billed: [{ provider: "local", kind: "aws-cost-explorer", endpoint, allowPrivate: ["127.0.0.1/32"] }] } },
        env: { ...process.env, AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      });
      envId = (await t.create()).envId;
      expect(await t.broker.broker.jobs.tick("cost-sync")).toMatchObject({ ran: true, counts: { days: 1, failed: 0 } });
      expect(seen.map((each) => each.target)).toEqual(["AWSInsightsIndexService.GetCostAndUsage", "AWSInsightsIndexService.GetCostAndUsage"]);
      expect(seen[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/ce\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/);
      expect(seen[0]!.body).toMatchObject({ Granularity: "DAILY", Metrics: ["UnblendedCost"], GroupBy: [{ Type: "TAG", Key: "hangar-env" }], Filter: { Tags: { Key: "hangar-managed", Values: ["true"] } } });
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.byEnvironment[0]!.billed).toBe(1);
      expect(report.billed).toMatchObject({ amount: 1, sources: ["aws-cost-explorer"] });
      expect(report.billed!.forecast).toBeCloseTo(1 + report.byEnvironment[0]!.hourly * hoursLeft(), 3);
      expect((await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${envId}/cost`)).body.billed).toMatchObject({ amount: 1, source: "aws-cost-explorer" });
    } finally {
      server.close();
    }
  });

  it("refuses a Cost Explorer address that is not public unless broker.yaml allows it", async () => {
    const t = await setup({
      config: { cost: { billed: [{ provider: "local", kind: "aws-cost-explorer", endpoint: "http://127.0.0.1:9" }] } },
      env: { ...process.env, AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" },
    });
    expect(await t.broker.broker.costs.sync(Date.now())).toEqual({ days: 0, failed: 1 });
  });
});

/** A fake Cost Explorer: each environment's billed amount today (by envId), and what it answers first, if not 200. */
/** Hours from now to the first of next month (UTC): what billing has not covered yet, as Cost Explorer bills today in part. */
const hoursLeft = () => {
  const now = new Date();
  return (Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - Date.now()) / 3_600_000;
};

async function fakeCostExplorer(billed: () => Record<string, number>, first?: { status: number; body: string }) {
  const targets: string[] = [];
  let pending = first;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const target = String(req.headers["x-amz-target"]);
      targets.push(target);
      if (pending) {
        const answer = pending;
        pending = undefined;
        res.writeHead(answer.status, { "content-type": "application/x-amz-json-1.1" });
        return res.end(answer.body);
      }
      res.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
      // The whole account's forecast, should anything ask: never one person's.
      if (target.endsWith("GetCostForecast")) return res.end(JSON.stringify({ Total: { Amount: "500.00", Unit: "USD" } }));
      const day = new Date().toISOString().slice(0, 10);
      const groups = Object.entries(billed()).map(([envId, amount]) => ({ Keys: [`hangar-env$${envId}`], Metrics: { UnblendedCost: { Amount: String(amount), Unit: "USD" } } }));
      res.end(JSON.stringify({ ResultsByTime: [{ TimePeriod: { Start: day }, Groups: groups }] }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    targets,
    close: () => server.close(),
    options: {
      config: { cost: { billed: [{ provider: "local", kind: "aws-cost-explorer", endpoint, allowPrivate: ["127.0.0.1/32"] }] } },
      env: { ...process.env, AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" },
    },
  };
}

describe("review round 1", () => {
  it("forecasts what was billed per owner, from their billed days and their ledger's rate, never the account's forecast (B1, S6)", async () => {
    const ids: string[] = [];
    const ce = await fakeCostExplorer(() => ({ [ids[0]!]: 480, [ids[1]!]: 0.01 }));
    try {
      const t = await setup(ce.options);
      ids.push((await t.create("alice")).envId, (await t.create("bob")).envId);
      expect(await t.broker.broker.jobs.tick("cost-sync")).toMatchObject({ counts: { failed: 0 } });
      const bob = (await t.as("bob")<CostReport>("GET", "/v1/costs")).body;
      const hourly = bob.byEnvironment[0]!.hourly;
      expect(bob.billed!.amount).toBe(0.01);
      expect(bob.billed!.forecast).toBeCloseTo(0.01 + hourly * hoursLeft(), 3);
      const alice = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(alice.billed!.forecast).toBeCloseTo(480 + hourly * hoursLeft(), 3);
      // Cost Explorer's forecast is the whole account's (its Filter takes no tags): it is not asked for.
      expect(ce.targets.filter((target) => target.endsWith("GetCostForecast"))).toEqual([]);
    } finally {
      ce.close();
    }
  });

  it("retries a throttled Cost Explorer call, so a sync does not lose its days (S6)", async () => {
    let envId = "";
    const ce = await fakeCostExplorer(() => ({ [envId]: 0.5 }), { status: 400, body: JSON.stringify({ __type: "com.amazonaws.ce#LimitExceededException", message: "Rate exceeded" }) });
    try {
      const t = await setup(ce.options);
      envId = (await t.create()).envId;
      expect(await t.broker.broker.costs.sync(Date.now())).toEqual({ days: 1, failed: 0 });
      expect(ce.targets).toEqual(["AWSInsightsIndexService.GetCostAndUsage", "AWSInsightsIndexService.GetCostAndUsage"]);
    } finally {
      ce.close();
    }
  });

  it("names a capped budget's amounts only to who may read that budget (B2)", async () => {
    const t = await setup();
    await t.as("frank")("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    for (const user of ["alice", "erin"]) await t.as("frank")("POST", "/v1/orgs/acme/members", { user });
    const org = await t.create("alice", { org: "acme", name: "big" });
    await t.age(org.envId, 48);
    expect((await t.as("frank")("PUT", "/v1/budgets/org/acme", { amount: 1.25, hardCap: true })).status).toBe(200);
    // A member may not read the org's budget: told it is reached and who can raise it, not how much.
    const member = await t.as("erin")("POST", "/v1/environments", { template: "default", org: "acme" });
    expect(member.status).toBe(429);
    expect(member.body.error!.message).toBe("org acme's monthly budget is used up: an org admin can raise it, or pause environments to stop spending");
    expect(member.body.error!.message).not.toMatch(/\d\.\d\d/);
    // Its admin may: the amounts, and the command that raises it.
    const admin = await t.as("frank")("POST", "/v1/environments", { template: "default", org: "acme" });
    expect(admin.body.error!.message).toMatch(/^org acme's monthly budget of \$1\.25 is used up \(\$\d+\.\d\d spent in \d{4}-\d\d\): raise it \(hangar budget set org:acme <amount>\), or pause environments to stop spending$/);
    // A template's budget covers everyone's spend on it: only an operator admin reads its amounts.
    expect((await t.as("root")("PUT", "/v1/budgets/template/default", { amount: 1.5, hardCap: true })).status).toBe(200);
    const bob = await t.as("bob")("POST", "/v1/environments", { template: "default" });
    expect(bob.body.error!.message).toBe("template default's monthly budget is used up: an operator admin can raise it");
    const root = await t.as("root")("POST", "/v1/environments", { template: "default" });
    expect(root.body.error!.message).toMatch(/^template default's monthly budget of \$1\.50 is used up \(\$\d+\.\d\d spent in \d{4}-\d\d\): raise it \(hangar budget set template:default <amount>\)$/);
  });

  it("lists no budget to a token with limits, as its report shows none (S1)", async () => {
    const t = await setup();
    await t.create("alice", { name: "ci-one" });
    const other = await t.create("alice", { name: "secret-project" });
    await t.age(other.envId, 100);
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1000 });
    const limited = (await t.as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:read"], expiresIn: "1d", limits: { name: "ci-*" } })).body.token;
    expect((await t.as(limited)<CostReport>("GET", "/v1/costs")).body.budget).toBeUndefined();
    expect((await t.as(limited)<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items).toEqual([]);
    expect((await t.as("alice")<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items).toHaveLength(1);
  });

  it("prices only in policy's currency, and never adds one currency to another (S2)", async () => {
    const t = await setup({
      policy: { cost: { currency: "EUR", ratecards: [{ providers: ["onprem"], name: "chargeback", cpuHourly: 1 }] } },
      providers: { onprem: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    });
    // The bundled sheet is in dollars: an environment there is not priced, rather than priced in the wrong money.
    const cloud = await t.create("alice", { name: "cloud", provider: "local" });
    expect(cloud.cost).toBeUndefined();
    const rack = await t.create("alice", { name: "rack", provider: "onprem" });
    expect(rack.cost).toMatchObject({ currency: "EUR", pricingSource: "ratecard" });
    await t.age(rack.envId, 10);
    // A row left in dollars (priced before policy changed currency) is reported apart, not added in.
    await t.db.query(
      "insert into cost_ledger (env_id, owner, created_by, provider, template, state, started_at, ended_at, compute_rate, storage_rate, disk_gb, source, currency) values ($1, 'alice', 'alice', 'local', 'default', 'ready', now() - interval '2 hours', now() - interval '1 hour', 1000, 0, 0, 'bundled', 'USD')",
      [cloud.envId],
    );
    const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
    expect(report.currency).toBe("EUR");
    expect(report.accrued).toBeLessThan(100);
    expect(report.byEnvironment.map((line) => [line.name, line.currency])).toEqual([["rack", "EUR"]]);
    expect(report.otherCurrencies).toEqual([{ currency: "USD", accrued: 1000, forecast: 1000 }]);
    const budget = (await t.as("alice")<BudgetStatus>("PUT", "/v1/budgets/user/alice", { amount: 100 })).body;
    expect(budget.currency).toBe("EUR");
    expect(budget.spent).toBeLessThan(100);
  });

  it("keeps a budget's hard cap and thresholds when only its amount changes (S3)", async () => {
    const t = await setup();
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1, thresholds: [90], hardCap: true });
    const raised = (await t.as("alice")<BudgetStatus>("PUT", "/v1/budgets/user/alice", { amount: 2 })).body;
    expect(raised).toMatchObject({ amount: 2, hardCap: true, thresholds: [90] });
    // Given, they change.
    expect((await t.as("alice")<BudgetStatus>("PUT", "/v1/budgets/user/alice", { amount: 2, hardCap: false, thresholds: [] })).body).toMatchObject({ hardCap: false, thresholds: [] });
    // A new budget takes the defaults.
    expect((await t.as("bob")<BudgetStatus>("PUT", "/v1/budgets/user/bob", { amount: 5 })).body).toMatchObject({ hardCap: false, thresholds: [50, 80, 100] });
  });

  it("alerts again when spend passes a threshold of a raised budget the same month (S4)", async () => {
    const alerts: BudgetAlert[] = [];
    const t = await setup({ notify: async (alert) => void alerts.push(alert) });
    const env = await t.create();
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 0.5, thresholds: [100] });
    await t.age(env.envId, 15);
    await t.broker.broker.budgetTick();
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1 });
    // Raised past what is spent: nothing to say yet.
    expect((await t.broker.broker.budgetTick()).alerts).toBe(0);
    await t.age(env.envId, 20);
    await t.broker.broker.budgetTick();
    expect(alerts.map((alert) => [alert.event, alert.budget.amount])).toEqual([
      ["budget.exceeded", 0.5],
      ["budget.exceeded", 1],
    ]);
  });

  it("keeps a short amount out of a failed alert's log line (S5)", async () => {
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ logger, notify: async (alert) => { throw new Error(`hook answered 400 to ${JSON.stringify({ amount: alert.budget.amount, spent: Number(alert.budget.spent.toFixed(2)) })}`); } });
    const env = await t.create();
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 250, thresholds: [1] });
    await t.age(env.envId, 24 * 90);
    await t.broker.broker.budgetTick();
    const line = logger.lines.find((each) => each.includes("could not be delivered"));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/amount\W+250/);
    expect(line).toContain("hook answered 400");
  });

  it("shows no budget in a past month's report (S7)", async () => {
    const t = await setup();
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 10 });
    expect((await t.as("alice")<CostReport>("GET", "/v1/costs")).body.budget).toBeDefined();
    expect((await t.as("alice")<CostReport>("GET", "/v1/costs?month=2020-01")).body.budget).toBeUndefined();
  });

  it("prices a fork in the fork's answer", async () => {
    const t = await setup({ memory: { disk: { methods: ["volume-clone"], snapshots: true } } });
    const env = await t.create();
    const fork = await t.as("alice")<{ environment?: Environment }>("POST", `/v1/environments/${env.envId}:fork`, { name: "forked" });
    expect(fork.status).toBe(202);
    expect(fork.body.environment!.cost).toMatchObject({ currency: "USD", pricingSource: "bundled" });
  });
});

/** A fake Cost Explorer that bills these days: `[day, envId, amount]`, in `unit`. */
async function fakeBilledDays(days: () => Array<[string, string, number]>, unit = "USD") {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
      const byDay = new Map<string, Array<[string, number]>>();
      for (const [day, envId, amount] of days()) byDay.set(day, [...(byDay.get(day) ?? []), [envId, amount]]);
      const results = [...byDay].map(([day, groups]) => ({ TimePeriod: { Start: day }, Groups: groups.map(([envId, amount]) => ({ Keys: [`hangar-env$${envId}`], Metrics: { UnblendedCost: { Amount: String(amount), Unit: unit } } })) }));
      res.end(JSON.stringify({ ResultsByTime: results }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    close: () => server.close(),
    options: {
      config: { cost: { billed: [{ provider: "local", kind: "aws-cost-explorer", endpoint, allowPrivate: ["127.0.0.1/32"] }] } },
      env: { ...process.env, AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" },
    },
  };
}

const DAY = 86_400_000;
const thisMonth = () => new Date().toISOString().slice(0, 7);
const lastMonth = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
};
/** Two days ago, as Cost Explorer lags, but never before this month began. */
const laggingDay = () => {
  const day = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
  return day.startsWith(thisMonth()) ? day : `${thisMonth()}-01`;
};
/** Hours from the start of the day after `day` to the end of this month. */
const hoursAfter = (day: string) => {
  const now = new Date();
  return (Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - (Date.parse(`${day}T00:00:00Z`) + DAY)) / 3_600_000;
};

/** A cost-refresh pass now, however recently the last one ran. */
async function reprice(t: Awaited<ReturnType<typeof setup>>) {
  await t.db.query("update jobs set last_started_at = null where name = 'cost-refresh'");
  return t.broker.broker.jobs.tick("cost-refresh");
}

describe("review round 2", () => {
  it("counts only a past month's own billed days, not the next month's (1)", async () => {
    const ids: string[] = [];
    const ce = await fakeBilledDays(() => [[`${lastMonth()}-20`, ids[0]!, 3], [`${thisMonth()}-01`, ids[0]!, 40]]);
    try {
      const t = await setup(ce.options);
      const env = await t.create();
      ids.push(env.envId);
      await t.age(env.envId, 24 * (new Date().getUTCDate() + 15));
      await t.broker.broker.jobs.tick("cost-sync");
      const past = (await t.as("alice")<CostReport>("GET", `/v1/costs?month=${lastMonth()}`)).body;
      expect(past.billed).toMatchObject({ amount: 3, through: `${lastMonth()}-20` });
      expect(past.byEnvironment[0]!.billed).toBe(3);
      expect((await t.as("alice")<CostReport>("GET", "/v1/costs")).body.billed).toMatchObject({ amount: 40 });
    } finally {
      ce.close();
    }
  });

  it("forecasts billing from the rates of environments a cloud bills, not those only a rate card prices (2)", async () => {
    const ids: string[] = [];
    const through = laggingDay();
    const ce = await fakeBilledDays(() => [[through, ids[0]!, 1]]);
    try {
      const t = await setup({ ...ce.options, policy: { cost: { ratecards: [{ providers: ["onprem"], name: "chargeback", cpuHourly: 1 }] } }, providers: { onprem: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
      const cloud = await t.create("alice", { name: "cloud", provider: "local" });
      const rack = await t.create("alice", { name: "rack", provider: "onprem" });
      ids.push(cloud.envId);
      await t.age(cloud.envId, 72);
      await t.age(rack.envId, 72);
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      const hourly = report.byEnvironment.find((line) => line.name === "cloud")!.hourly;
      expect(report.byEnvironment.find((line) => line.name === "rack")!.hourly).toBe(2);
      expect(report.billed!.forecast).toBeCloseTo(1 + hourly * hoursAfter(through), 1);
    } finally {
      ce.close();
    }
  });

  it("never adds billed dollars to a report in euros: billed amounts are per currency (3)", async () => {
    const ids: string[] = [];
    const ce = await fakeBilledDays(() => [[laggingDay(), ids[0]!, 100]], "USD");
    try {
      const t = await setup({ ...ce.options, policy: { cost: { currency: "EUR", ratecards: [{ providers: ["local"], name: "chargeback", cpuHourly: 1 }] } } });
      const env = await t.create();
      ids.push(env.envId);
      await t.age(env.envId, 48);
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.currency).toBe("EUR");
      expect(report.billed).toBeUndefined();
      expect(report.byEnvironment[0]!.billed).toBeUndefined();
      expect(report.otherCurrencies).toEqual([{ currency: "USD", accrued: 0, forecast: 0, billed: 100 }]);
      // The environment's own ledger says which currency its cloud billed in.
      const detail = (await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body;
      expect(detail.currency).toBe("EUR");
      expect(detail.billed).toMatchObject({ amount: 100, currency: "USD" });
    } finally {
      ce.close();
    }
  });

  it("forecasts the days between the last billed day and today from the ledger (4)", async () => {
    const ids: string[] = [];
    const through = laggingDay();
    const ce = await fakeBilledDays(() => [[through, ids[0]!, 1]]);
    try {
      const t = await setup(ce.options);
      const env = await t.create();
      ids.push(env.envId);
      await t.age(env.envId, 72);
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.billed!.through).toBe(through);
      // Billed through `through`; from the day after it to the month's end, at the environment's rate.
      expect(report.billed!.forecast).toBeCloseTo(1 + report.byEnvironment[0]!.hourly * hoursAfter(through), 1);
    } finally {
      ce.close();
    }
  });

  it("reprices every environment when policy's currency changes, and a hard cap refuses what it cannot compare (5)", async () => {
    const t = await setup();
    const env = await t.create();
    await t.age(env.envId, 48);
    Object.assign(t.broker.broker, { policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), cost: { currency: "EUR" } }) });
    expect(await reprice(t)).toMatchObject({ ran: true });
    // Nothing prices it in euros: it stops accruing dollars, and says why it is not priced.
    const got = (await t.as("alice")<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(got.cost).toBeUndefined();
    expect(got.unpriced).toBe("priced in USD; policy is EUR");
    const { rows } = await t.db.query<{ open: number }>("select count(*)::int as open from cost_ledger where env_id = $1 and ended_at is null", [env.envId]);
    expect(rows[0]!.open).toBe(0);
    // Its dollars this month cannot be counted against a budget in euros: a hard cap refuses, and says why.
    expect((await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1000, hardCap: true })).status).toBe(200);
    const refused = await t.as("alice")("POST", "/v1/environments", { template: "default", name: "another" });
    expect(refused.status).toBe(429);
    expect(refused.body.error!.message).toBe(
      "your monthly budget is in EUR, but this month's spend in its scope includes USD, which cannot be counted against it: new environments and resumes are refused until next month, or drop the hard cap (hangar budget set user <amount> --no-hard-cap)",
    );
    // Warn only: nothing refused.
    expect((await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1000, hardCap: false })).status).toBe(200);
    expect((await t.as("alice")("POST", "/v1/environments", { template: "default", name: "another" })).status).toBe(202);
  });

  it("says a source priced in another currency, warns once, and stops asking until policy changes (6)", async () => {
    let calls = 0;
    const inner = inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } }));
    const counting = { description: inner.description, call: ((verb: string, request: unknown) => (verb === "estimate" && calls++, (inner.call as (v: string, r: unknown) => Promise<unknown>)(verb, request))) as typeof inner.call };
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ logger, policy: { cost: { currency: "EUR" } }, providers: { euro: counting } });
    const env = await t.create("alice", { provider: "euro" });
    expect(env.cost).toBeUndefined();
    expect(env.unpriced).toBe("priced in USD; policy is EUR");
    const check = (await t.as("alice")<SpecCheckResponse>("POST", "/v1/specs:check", { template: "default", provider: "euro" })).body;
    expect(check.providers[0]).toMatchObject({ ok: true, unpriced: "priced in USD; policy is EUR" });
    expect(check.providers[0]!.estimate).toBeUndefined();
    const detail = (await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body;
    expect(detail.unpriced).toBe("priced in USD; policy is EUR");
    const before = calls;
    expect(await reprice(t)).toMatchObject({ ran: true });
    expect(await reprice(t)).toMatchObject({ ran: true });
    expect(calls - before).toBe(0);
    expect(logger.lines.filter((line) => line.includes("another currency"))).toHaveLength(1);
    expect(logger.lines.find((line) => line.includes("another currency"))).toContain('"level":"warn"');
    // A rate card in euros for it: the next pass prices it.
    Object.assign(t.broker.broker, { policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), cost: { currency: "EUR", ratecards: [{ providers: ["euro"], name: "chargeback", cpuHourly: 1 }] } }) });
    expect(await reprice(t)).toMatchObject({ ran: true, counts: { priced: 1 } });
    const priced = (await t.as("alice")<Environment>("GET", `/v1/environments/${env.envId}`)).body;
    expect(priced.cost).toMatchObject({ currency: "EUR", pricingSource: "ratecard" });
    expect(priced.unpriced).toBeUndefined();
  });

  it("sends an alert again only when the budget rises above the amount it was sent at (7)", async () => {
    const alerts: BudgetAlert[] = [];
    const t = await setup({ notify: async (alert) => void alerts.push(alert) });
    const env = await t.create();
    await t.age(env.envId, 20);
    for (let round = 0; round < 5; round++) {
      await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 0.1, thresholds: [50, 100] });
      await t.broker.broker.budgetTick();
      await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1000 });
    }
    expect(alerts.map((alert) => [alert.event, alert.threshold])).toEqual([
      ["budget.warning", 50],
      ["budget.exceeded", 100],
    ]);
    for (let round = 0; round < 3; round++) {
      await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 0.1, thresholds: [100] });
      await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 0.1, thresholds: [50, 100] });
      await t.broker.broker.budgetTick();
    }
    expect(alerts).toHaveLength(2);
  });

  it("marks the provider a create without one would use, for its estimate (8)", async () => {
    const t = await setup({ config: { defaultProvider: "rack" }, providers: { rack: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
    const check = (await t.as("alice")<SpecCheckResponse>("POST", "/v1/specs:check", { template: "default" })).body;
    expect(check.providers.filter((each) => each.default).map((each) => each.provider)).toEqual(["rack"]);
    expect((await t.create()).provider).toBe("rack");
  });

  it("names who can raise a used-up budget: its owner through a limited token, its owner to someone it was shared with (9)", async () => {
    const t = await setup();
    const env = await t.create("alice", { name: "ci-x" });
    await t.age(env.envId, 48);
    await t.as("alice")("POST", `/v1/environments/${env.envId}:pause`, {});
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 0.01, hardCap: true });
    const limited = (await t.as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:read", "envs:create", "envs:pause"], expiresIn: "1d", limits: { name: "ci-*" } })).body.token;
    const viaToken = await t.as(limited)("POST", "/v1/environments", { template: "default", name: "ci-y" });
    expect(viaToken.status).toBe(429);
    expect(viaToken.body.error!.message).toBe("your monthly budget is used up: you can raise it (hangar budget set user <amount>) signed in, or with a token without limits; or pause environments and wait for next month");
    await shareEnv(t.broker.broker.store, env.envId, ["bob"], "admin");
    const bob = await t.as("bob")("POST", `/v1/environments/${env.envId}:resume`, {});
    expect(bob.status).toBe(429);
    expect(bob.body.error!.message).toBe("alice's monthly budget is used up: alice can raise it (or an operator admin)");
  });

  it("says nothing of a field when a pause level is not offered (nits)", async () => {
    const t = await setup();
    const env = await t.create();
    const refused = await t.as("alice")("POST", `/v1/environments/${env.envId}:pause`, { level: "park" });
    expect(refused.status).toBe(400);
    expect(refused.body.error!.path).toBeUndefined();
  });
});

/** A provider pricing like `local`, counting what it is asked to estimate. */
function countingProvider(counter: { calls: number }) {
  const inner = inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } }));
  return { description: inner.description, call: ((verb: string, request: unknown) => (verb === "estimate" && counter.calls++, (inner.call as (v: string, r: unknown) => Promise<unknown>)(verb, request))) as typeof inner.call };
}

/** `offset` days from today, never before this month began. */
const dayInMonth = (offset: number) => {
  const day = new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
  return day.startsWith(thisMonth()) ? day : `${thisMonth()}-01`;
};
const EURO_POLICY = () => Policy.parse({ ...testPolicy({ running: 10, total: 20 }), cost: { currency: "EUR", ratecards: [{ providers: ["local"], name: "eur", cpuHourly: 0.01 }] } });

describe("follow-up", () => {
  it("asks no broker again about an environment nothing priced, however many brokers share the database (1)", async () => {
    const counter = { calls: 0 };
    const [database, dataDir] = [testDb(), tempDir()];
    const a = await setup({ database, dataDir, policy: { cost: { currency: "EUR" } }, providers: { euro: countingProvider(counter) } });
    for (let i = 0; i < 3; i++) expect((await a.create("alice", { provider: "euro", name: `e${i}` })).unpriced).toBe("priced in USD; policy is EUR");
    // Another broker on the same database (another process): the same policy and providers' config.
    const b = await setup({ database: { ...database, close: async () => undefined }, dataDir, policy: { cost: { currency: "EUR" } }, providers: { euro: countingProvider(counter) } });
    counter.calls = 0;
    for (let round = 0; round < 3; round++) {
      for (const t of [b, a]) expect(await reprice(t)).toMatchObject({ ran: true });
    }
    expect(counter.calls).toBe(0);
    // Its provider's config changed (a user's provider, updated): asked once again, then not.
    await a.broker.broker.store.forgetUnpriced("shared", "", "euro");
    expect(await reprice(b)).toMatchObject({ ran: true });
    expect(counter.calls).toBe(3);
    expect(await reprice(a)).toMatchObject({ ran: true });
    expect(counter.calls).toBe(3);
  });

  it("asks a budget in another currency than policy's to be set again, which moves it (2a)", async () => {
    const t = await setup();
    const env = await t.create("alice");
    expect((await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1_000_000, hardCap: true })).status).toBe(200);
    Object.assign(t.broker.broker, { policy: EURO_POLICY() });
    await t.age(env.envId, 1);
    expect(await reprice(t)).toMatchObject({ ran: true });
    // As if next month: no dollars spent this month, only euros; the budget is still in dollars.
    await t.db.query("update cost_ledger set started_at = date_trunc('month', now()) - interval '10 days', ended_at = date_trunc('month', now()) - interval '5 days' where currency = 'USD'");
    const refused = await t.as("alice")("POST", "/v1/environments", { template: "default", name: "next-month" });
    expect(refused.status).toBe(429);
    expect(refused.body.error!.message).toBe("your monthly budget is in USD, but policy prices in EUR now: set it again to move it to EUR (hangar budget set user <amount>)");
    // Doing what it says: the same amount, the cap kept.
    expect((await t.as("alice")<BudgetStatus>("PUT", "/v1/budgets/user/alice", { amount: 1_000_000 })).body).toMatchObject({ currency: "EUR", hardCap: true });
    expect((await t.as("alice")("POST", "/v1/environments", { template: "default", name: "next-month" })).status).toBe(202);
  });

  it("gives advice that unlocks a hard cap it cannot check: the real command, and no pausing (2b, 2c)", async () => {
    const t = await setup();
    await t.as("frank")("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    await t.as("frank")("POST", "/v1/orgs/acme/members", { user: "alice" });
    const mine = await t.create("alice", { name: "ci-x" });
    const theirs = await t.create("alice", { name: "team", org: "acme" });
    await t.age(mine.envId, 4);
    await t.age(theirs.envId, 4);
    Object.assign(t.broker.broker, { policy: EURO_POLICY() });
    expect(await reprice(t)).toMatchObject({ ran: true });
    // Set after the change: in euros, with this month's dollars it cannot count.
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1_000_000, hardCap: true });
    await t.as("frank")("PUT", "/v1/budgets/org/acme", { amount: 1_000_000, hardCap: true });
    const limited = (await t.as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:read", "envs:create"], expiresIn: "1d", limits: { name: "ci-*" } })).body.token;
    const viaToken = await t.as(limited)("POST", "/v1/environments", { template: "default", name: "ci-y" });
    expect(viaToken.status).toBe(429);
    expect(viaToken.body.error!.message).toBe(
      "your monthly budget cannot be checked this month (part of its spend is in another currency): you can drop its hard cap (hangar budget set user <amount> --no-hard-cap) signed in, or with a token without limits; or wait for next month",
    );
    const member = await t.as("alice")("POST", "/v1/environments", { template: "default", org: "acme", name: "x" });
    expect(member.status).toBe(429);
    expect(member.body.error!.message).toBe("org acme's monthly budget cannot be checked this month (part of its spend is in another currency): an org admin can drop its hard cap, or wait for next month");
    // Pausing does not unlock it (this month's dollars stay), which is why it is not advised.
    await t.as("alice")("POST", `/v1/environments/${mine.envId}:pause`, {});
    expect((await t.as(limited)("POST", "/v1/environments", { template: "default", name: "ci-z" })).status).toBe(429);
    // What it advises does: without the cap, signed in.
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1_000_000, hardCap: false });
    expect((await t.as(limited)("POST", "/v1/environments", { template: "default", name: "ci-z" })).status).toBe(202);
  });

  it("shows what a cloud billed for an environment nothing prices (3)", async () => {
    const ids: string[] = [];
    const day = laggingDay();
    const ce = await fakeBilledDays(() => [[day, ids[0]!, 7]]);
    try {
      const t = await setup({ ...ce.options, pricing: false });
      const env = await t.create("alice");
      expect(env.unpriced).toBe("its provider does not price environments");
      ids.push(env.envId);
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.billed).toMatchObject({ amount: 7, through: day });
      expect(report.byEnvironment).toHaveLength(1);
      expect(report.byEnvironment[0]).toMatchObject({ envId: env.envId, accrued: 0, hourly: 0, billed: 7 });
      expect(report.byEnvironment[0]!.pricingSource).toBeUndefined();
      expect(report.byProvider).toEqual([{ key: "local", accrued: 0, forecast: 0, billed: 7 }]);
      // A month it was not billed in shows nothing of it.
      expect((await t.as("alice")<CostReport>("GET", `/v1/costs?month=${lastMonth()}`)).body.byEnvironment).toEqual([]);
    } finally {
      ce.close();
    }
  });

  it("forecasts the rest of today when the cloud billed part of today (nit N1)", async () => {
    const ids: string[] = [];
    const today = new Date().toISOString().slice(0, 10);
    const ce = await fakeBilledDays(() => [[today, ids[0]!, 1]]);
    try {
      const t = await setup(ce.options);
      const env = await t.create();
      ids.push(env.envId);
      await t.age(env.envId, 72);
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.billed!.through).toBe(today);
      expect(report.billed!.forecast).toBeCloseTo(1 + report.byEnvironment[0]!.hourly * hoursLeft(), 3);
    } finally {
      ce.close();
    }
  });

  it("counts each environment's own days since it was last billed (nit N2)", async () => {
    const ids: string[] = [];
    const [early, late] = [dayInMonth(-2), dayInMonth(-1)];
    const ce = await fakeBilledDays(() => [[early, ids[0]!, 1], [late, ids[0]!, 1], [early, ids[1]!, 1]]);
    try {
      const t = await setup(ce.options);
      const a = await t.create("alice", { name: "a" });
      const b = await t.create("alice", { name: "b" });
      ids.push(a.envId, b.envId);
      await t.age(a.envId, 72);
      await t.age(b.envId, 72);
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      const rate = (name: string) => report.byEnvironment.find((line) => line.name === name)!.hourly;
      expect(report.billed!.through).toBe(late);
      expect(report.billed!.forecast).toBeCloseTo(3 + rate("a") * hoursAfter(late) + rate("b") * hoursAfter(early), 3);
    } finally {
      ce.close();
    }
  });

  it("sends nothing again when a budget lowered before a check is raised back (nit N8b)", async () => {
    const alerts: BudgetAlert[] = [];
    const t = await setup({ notify: async (alert) => void alerts.push(alert) });
    const env = await t.create();
    await t.age(env.envId, 20);
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1.2, thresholds: [50, 100] });
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 0.5 });
    await t.broker.broker.budgetTick();
    expect(alerts.map((alert) => [alert.event, alert.threshold])).toEqual([
      ["budget.warning", 50],
      ["budget.exceeded", 100],
    ]);
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1.2 });
    await t.broker.broker.budgetTick();
    // Half of 1.2 was already spent when it warned at half of 0.5: nothing new to say.
    expect(alerts).toHaveLength(2);
  });

  it("asks nothing to show an environment's cost when nothing priced it under these settings (nit)", async () => {
    const counter = { calls: 0 };
    const t = await setup({ policy: { cost: { currency: "EUR" } }, providers: { euro: countingProvider(counter) } });
    const env = await t.create("alice", { provider: "euro" });
    counter.calls = 0;
    for (let i = 0; i < 2; i++) expect((await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body.unpriced).toBe("priced in USD; policy is EUR");
    expect(counter.calls).toBe(0);
  });

  it("marks the provider a token with limits creates on, for its estimate (nit L1b)", async () => {
    const t = await setup({ config: { defaultProvider: "rack" }, providers: { rack: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
    const limited = (await t.as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:read", "envs:create"], expiresIn: "1d", limits: { provider: "local" } })).body.token;
    const check = (await t.as(limited)<SpecCheckResponse>("POST", "/v1/specs:check", { template: "default" })).body;
    expect(check.providers.filter((each) => each.default).map((each) => each.provider)).toEqual(["local"]);
    const made = await t.as(limited)<Environment>("POST", "/v1/environments", { template: "default" });
    expect(made.body.provider).toBe("local");
  });

  it("logs a source in another currency with its kind and a provider's name only when it is shared (nit)", async () => {
    const logger = capturingLogger("hangar-broker");
    const t = await setup({ logger, policy: { cost: { currency: "EUR" } } });
    const client = inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "aws", region: "us-east-1" } }));
    const capabilities = await t.broker.broker.providers.capabilities(client);
    const spec = (await t.as("alice")<SpecCheckResponse>("POST", "/v1/specs:check", { template: "default" })).body.resolved! as ResolvedSpec;
    await t.broker.broker.costs.price({ key: "user:alice:quiet-cluster", name: "quiet-cluster", client }, capabilities, spec, capabilities.pause);
    await t.broker.broker.costs.price({ key: "shared::local", name: "local", client }, capabilities, spec, capabilities.pause);
    const warned = logger.lines.filter((line) => line.includes("another currency")).map((line) => JSON.parse(line) as Record<string, unknown>);
    // The spec check warned about `local` already: once under this policy.
    expect(warned.map(({ provider, source }) => ({ provider, source }))).toEqual([
      { provider: "local", source: "bundled" },
      { provider: "user", source: "bundled" },
    ]);
    expect(logger.lines.join("\n")).not.toContain("quiet-cluster");
  });
});

describe("follow-up 2", () => {
  it("asks again after an upgrade in which a provider starts pricing, with nothing else changed (S1)", async () => {
    const [database, dataDir] = [testDb(), tempDir()];
    const before = await setup({ database: { ...database, close: async () => undefined }, dataDir, pricing: false });
    const env = await before.create("alice");
    expect(env.unpriced).toBe("its provider does not price environments");
    await before.broker.close();
    running = running.filter((each) => each !== before.broker);
    // The same broker.yaml and policy; its provider (a plugin upgraded under it) prices now.
    const counter = { calls: 0 };
    const after = await setup({ database, dataDir, providers: { local: countingProvider(counter) } });
    expect(await reprice(after)).toMatchObject({ ran: true, counts: { priced: 1 } });
    expect(counter.calls).toBe(1);
    expect((await after.as("alice")<Environment>("GET", `/v1/environments/${env.envId}`)).body.cost).toMatchObject({ pricingSource: "bundled" });
  });

  it("asks again about everything nothing priced when the operator raises policy's cost.repriceEpoch (S1)", async () => {
    const counter = { calls: 0 };
    const t = await setup({ policy: { cost: { currency: "EUR" } }, providers: { euro: countingProvider(counter) } });
    await t.create("alice", { provider: "euro", name: "a" });
    await t.create("alice", { provider: "euro", name: "b" });
    counter.calls = 0;
    expect(await reprice(t)).toMatchObject({ ran: true });
    expect(counter.calls).toBe(0);
    Object.assign(t.broker.broker, { policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), cost: { currency: "EUR", repriceEpoch: 1 } }) });
    expect(await reprice(t)).toMatchObject({ ran: true });
    expect(counter.calls).toBe(2);
    expect(await reprice(t)).toMatchObject({ ran: true });
    expect(counter.calls).toBe(2);
  });

  it("keeps providers' credentials out of what decides pricing: names, not values (nit N-d)", async () => {
    const { providerSettingsDigest } = (await import("./costs.ts")) as unknown as { providerSettingsDigest?: (providers: Record<string, unknown>) => string };
    expect(typeof providerSettingsDigest).toBe("function");
    const digest = providerSettingsDigest!;
    const http = (token: string) => ({ remote: { http: "https://provider.internal", token } });
    const cli = (env: Record<string, string>) => ({ local: { cli: ["hangar-provider-x"], env, inheritEnv: true } });
    expect(digest(http("token-one"))).toBe(digest(http("token-two")));
    expect(digest(cli({ API_KEY: "one" }))).toBe(digest(cli({ API_KEY: "two" })));
    expect(digest(cli({ API_KEY: "one" }))).not.toBe(digest(cli({ OTHER_KEY: "one" })));
    expect(digest(http("token-one"))).not.toBe(digest({ remote: { http: "https://other.internal", token: "token-one" } }));
  });

  it("gives a line to what was billed in the report's currency for an environment whose ledger is in another (S2)", async () => {
    const ids: string[] = [];
    const ce = await fakeBilledDays(() => [[laggingDay(), ids[0]!, 7]], "USD");
    try {
      const t = await setup({ ...ce.options, pricing: false, policy: { cost: { currency: "EUR", ratecards: [{ providers: ["local"], name: "eur", cpuHourly: 0.01 }] } } });
      const env = await t.create("alice", { name: "was-eur" });
      ids.push(env.envId);
      await t.age(env.envId, 24);
      // Policy back to dollars: nothing prices it in dollars, its euro interval ends.
      Object.assign(t.broker.broker, { policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), cost: { currency: "USD" } }) });
      expect(await reprice(t)).toMatchObject({ ran: true });
      await t.broker.broker.jobs.tick("cost-sync");
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.billed!.amount).toBe(7);
      expect(report.byEnvironment.map((line) => [line.name, line.accrued, line.billed])).toEqual([["was-eur", 0, 7]]);
      expect(report.byEnvironment.reduce((sum, line) => sum + (line.billed ?? 0), 0)).toBe(report.billed!.amount);
      expect(report.otherCurrencies!.map((other) => other.currency)).toEqual(["EUR"]);
    } finally {
      ce.close();
    }
  });

  it("reports an environment priced in two currencies this month once per currency, as its budget counts it (X1)", async () => {
    const t = await setup();
    const env = await t.create("alice");
    await t.age(env.envId, 24);
    Object.assign(t.broker.broker, { policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), cost: { currency: "EUR", ratecards: [{ providers: ["local"], name: "eur", cpuHourly: 100 }] } }) });
    expect(await reprice(t)).toMatchObject({ ran: true });
    await t.age(env.envId, 1);
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1_000_000 });
    const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
    const budget = (await t.as("alice")<{ items: BudgetStatus[] }>("GET", "/v1/budgets")).body.items[0]!;
    expect(report.currency).toBe("EUR");
    expect(report.byEnvironment).toHaveLength(1);
    // Its euro hour (2 CPUs at 100 an hour), not its dollar day added in.
    expect(report.byEnvironment[0]!.accrued).toBeCloseTo(200, 0);
    expect(report.accrued).toBeCloseTo(budget.spent, 2);
    // Its dollar day apart, as before.
    expect(report.otherCurrencies!.map((other) => other.currency)).toEqual(["USD"]);
    expect(report.otherCurrencies![0]!.accrued).toBeCloseTo(24 * RUNNING, 2);
  });

  it("tells a budget left in an old currency that this month's old spend needs the cap dropped too (nit N-a)", async () => {
    const t = await setup();
    const env = await t.create("alice");
    await t.age(env.envId, 2);
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1_000_000, hardCap: true });
    Object.assign(t.broker.broker, { policy: EURO_POLICY() });
    expect(await reprice(t)).toMatchObject({ ran: true });
    const refused = await t.as("alice")("POST", "/v1/environments", { template: "default", name: "more" });
    expect(refused.status).toBe(429);
    expect(refused.body.error!.message).toBe(
      "your monthly budget is in USD, but policy prices in EUR now, and this month's spend in its scope includes USD, which a budget in EUR cannot count: drop the hard cap (hangar budget set user <amount> --no-hard-cap), or wait for next month and set it again",
    );
    // Doing what it says.
    await t.as("alice")("PUT", "/v1/budgets/user/alice", { amount: 1_000_000, hardCap: false });
    expect((await t.as("alice")("POST", "/v1/environments", { template: "default", name: "more" })).status).toBe(202);
  });
});
