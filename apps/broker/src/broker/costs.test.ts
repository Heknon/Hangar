import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type ApiToken, type BudgetStatus, type CostReport, type Environment, type EnvironmentCostDetail, type SpecCheckResponse } from "@hangar/protocol";
import { accrued, BUNDLED_LABEL, bundledSheet, httpLivePricing } from "@hangar/pricing";
import { startPriceServer } from "@hangar/pricing/testing";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import type { BudgetAlert } from "./costs.ts";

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

async function setup(options: { policy?: Record<string, unknown>; live?: ReturnType<typeof httpLivePricing>; pricing?: boolean; config?: Record<string, unknown>; env?: NodeJS.ProcessEnv; notify?: (alert: BudgetAlert) => Promise<void> } = {}) {
  const dataDir = tempDir();
  const memory = memoryProvider({ readyAfterMs: 0, ...(options.pricing === false ? {} : { pricing: { cloud: "aws", region: "us-east-1", ...(options.live ? { live: options.live } : {}) } }) });
  const tokens = Object.fromEntries(Object.entries(TOKEN).map(([user, token]) => [token, { user, ...(user === "root" ? { admin: true } : {}) }]));
  const broker = await startBroker(testConfig(dataDir, { auth: { tokens }, ...options.config }), {
    db: testDb(),
    providers: { local: inProcessClient(memory) },
    policy: Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" }, ...options.policy }),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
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
    expect(refused.body.error!.message).toMatch(/^your monthly budget of USD 1\.00 is used up \(USD 1\.\d\d spent in \d{4}-\d\d\): raise it \(hangar budget set user <amount>\), or pause environments and wait for next month$/);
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
      expect(seen.map((each) => each.target)).toEqual(["AWSInsightsIndexService.GetCostAndUsage", "AWSInsightsIndexService.GetCostAndUsage", "AWSInsightsIndexService.GetCostForecast"]);
      expect(seen[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/ce\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/);
      expect(seen[0]!.body).toMatchObject({ Granularity: "DAILY", Metrics: ["UnblendedCost"], GroupBy: [{ Type: "TAG", Key: "hangar-env" }], Filter: { Tags: { Key: "hangar-managed", Values: ["true"] } } });
      const report = (await t.as("alice")<CostReport>("GET", "/v1/costs")).body;
      expect(report.byEnvironment[0]!.billed).toBe(1);
      expect(report.billed).toMatchObject({ amount: 1, forecast: 12.5, sources: ["aws-cost-explorer"] });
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
