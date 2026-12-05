import { expect } from "bun:test";
import { Policy, type BillingRedirect, type BillingView, type Environment, type Template, type VerbRequest } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import type { Logger } from "@islet/telemetry";
import type { Db } from "../broker/db.ts";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { FakePaddle, type Subscription } from "./paddle-fake.ts";

/**
 * A cloud-mode broker against the fake of Paddle, for the billing suites (billing.test.ts, binding.test.ts and the
 * Postgres one): carol, dave, alice and bob signed in, `now` under the test's hand. Call `cleanup` after each test.
 */

export const CAROL = "carol-token-0123456789a";
export const DAVE = "dave-token-0123456789ab";
export const KEY = "pdl_sdbx_apikey_billing0test0key0123";
export const SECRET = "pdl_ntfset_billing0test0secret0123";
export const PRICES = { month: "pri_01teammonth", year: "pri_01teamyear" };
/** Another product's price in the same Paddle account: not Team's. */
export const OTHER_PRICE = "pri_01otherproduct";
export const DAY = 86_400_000;
export type Items<T> = { items: T[] };

let running: RunningBroker[] = [];
let fakes: FakePaddle[] = [];

/** Closes every broker and fake the test started. */
export async function cleanup(): Promise<void> {
  // Webhooks a fake still has to send for API calls it answered (a cancel, a refund) go before the brokers close,
  // so none lands as an unhandled error in the next test. One the broker refuses is the test's own business.
  await Promise.all(fakes.map((f) => f.settled().catch(() => undefined)));
  await Promise.all(running.map((r) => r.close()));
  await Promise.all(fakes.map((f) => f.close()));
  running = [];
  fakes = [];
}

export interface Setup {
  payments?: boolean;
  billing?: Record<string, unknown>;
  /** A database other than a fresh PGlite one (a real Postgres server). */
  db?: Db;
  logger?: Logger;
  /** Previews on their own hostnames, and a control runtime: share links work. */
  links?: boolean;
  /** Snapshots on in policy (an environment can upload one). */
  snapshots?: boolean;
}

export async function setup(options: Setup = {}) {
  const dataDir = tempDir();
  let now = Date.parse("2027-02-01T09:00:00Z");
  const fake = new FakePaddle({ apiKey: KEY, webhookSecret: SECRET, prices: { [PRICES.month]: { interval: "month", unitCents: 500 }, [PRICES.year]: { interval: "year", unitCents: 4800 }, [OTHER_PRICE]: { interval: "month", unitCents: 1 } }, now: () => now });
  await fake.listen();
  fakes.push(fake);
  const memory = memoryProvider({ readyAfterMs: 0 });
  const provider = spyClient(
    inProcessClient(
      options.links
        ? {
            ...memory,
            // A control runtime to preview ports through (nothing listens: the broker only signs tokens for it).
            async connect(request: Parameters<typeof memory.connect>[0]) {
              const { endpoints } = await memory.connect(request);
              return { endpoints: [...endpoints.filter((e) => e.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: "http://127.0.0.1:7022" }] };
            },
          }
        : memory,
    ),
  );
  const policy = Policy.parse({
    ...testPolicy({ running: 10, total: 20 }),
    ...(options.snapshots ? { snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } } : {}),
    zones: {
      approvers: ["root"],
      rules: [{ name: "perf", match: { templates: ["perf"] }, targets: [{ mode: "dynamic", maxPerEnv: 3, quota: { cpus: 8, memory: "16gb" } }], maxLifetime: "90d", onMaxLifetime: { agentResponse: "15m", approvalResponse: "4h" } }],
    },
  });
  const templates = new Map<string, Template>([
    ...testTemplates(),
    ["perf", { name: "perf", spec: { image: "registry.internal/base:1", customizations: { islet: { zones: { kinds: ["namespace"], max: { cpus: 32, memory: "64gb", count: 3 } } } } } }],
  ]);
  const config = testConfig(dataDir, {
    mode: "cloud",
    agents: { custody: "broker" },
    ...(options.links ? { gatewayHostSuffix: "envs.test" } : {}),
    auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [DAVE]: { user: "dave" }, [TOKENS.root]: { user: "root", admin: true } } },
    billing: {
      ...(options.payments === false ? {} : { payments: { provider: "paddle", paddle: { apiUrl: fake.url, prices: PRICES, allowPrivate: ["127.0.0.1/32"] } } }),
      syncSeconds: 1,
      enterpriseOrgs: ["bigco"],
      ...options.billing,
    },
  });
  const broker = await startBroker(config, {
    db: options.db ?? testDb(),
    providers: { local: provider },
    policy,
    templates,
    eventPollMs: 20,
    reaper: false,
    now: () => now,
    env: { PADDLE_API_KEY: KEY, PADDLE_WEBHOOK_SECRET: SECRET },
    ...(options.logger ? { logger: options.logger } : {}),
  });
  running.push(broker);
  fake.options.webhookUrl = `${broker.url}/v1/billing/paddle`;
  const [alice, bob, carol, dave, root] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL), api(broker.url, DAVE), api(broker.url, TOKENS.root)];
  for (const as of [alice, bob, carol, dave]) await as("GET", "/v1/me");
  const advance = (ms: number) => (now += ms);
  const view = async (slug = "acme") => (await carol<BillingView>("GET", `/v1/orgs/${slug}/billing`)).body;
  const sync = () => broker.broker.jobs.tick("billing-sync");
  /** Carol subscribes acme (yearly unless said), and pays at Paddle's checkout. */
  const subscribe = async (interval: "month" | "year" = "year", slug = "acme"): Promise<Subscription> => {
    const checkout = await carol<BillingRedirect>("POST", `/v1/orgs/${slug}/billing:checkout`, { interval });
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
  const query = async (sql: string, params: unknown[] = []) => (await broker.broker.store.db.query(sql, params)).rows;
  return { ...broker, dataDir, fake, alice, bob, carol, dave, root, advance, now: () => now, view, sync, subscribe, shared, creates, query };
}

export type Billed = Awaited<ReturnType<typeof setup>>;

/** acme: carol owns it, alice and bob are members. */
export async function acme(t: Billed): Promise<void> {
  expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
  for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/acme/members", { user })).status).toBe(200);
}

/**
 * Round 3's blocker (R1): carol deletes acme while its checkout is being paid, then one billing-sync. Whichever wins,
 * nobody is left paying for an org that is gone: either the delete is refused and acme has its subscription, or acme
 * is gone and its purchase is canceled and refunded at Paddle, a deleted-org conflict kept. Says which happened.
 */
export async function raceDeleteAndPay(t: Billed): Promise<"refused" | "deleted-unpaid" | "deleted-refunded"> {
  await acme(t);
  const url = (await t.carol<BillingRedirect>("POST", "/v1/orgs/acme/billing:checkout", { interval: "month" })).body.url;
  const [deleted, paid] = await Promise.allSettled([t.carol("DELETE", "/v1/orgs/acme"), t.fake.completeCheckout(url)]);
  await t.fake.settled();
  t.advance(5000);
  await t.sync();
  await t.fake.settled();
  expect(deleted.status).toBe("fulfilled");
  const status = deleted.status === "fulfilled" ? deleted.value.status : 0;
  const orgDeleted = (await t.query("select deleted_at is not null as d from orgs where slug = 'acme'"))[0]!.d as boolean;
  const live = await t.query("select o.deleted_at is not null as org_deleted from subscriptions s join orgs o on o.id = s.org_id where s.status <> 'canceled'");
  const atPaddle = [...t.fake.subscriptions.values()];
  const state = JSON.stringify({ status, orgDeleted, live, paddle: atPaddle.map((s) => s.status), adjustments: t.fake.adjustments.length });
  // Never a live subscription for a deleted org, here or at Paddle.
  expect(live.filter((row) => row.org_deleted), state).toEqual([]);
  if (status === 409) {
    expect([orgDeleted, live.length, atPaddle.map((s) => s.status)], state).toEqual([false, 1, ["active"]]);
    return "refused";
  }
  expect([status, orgDeleted], state).toEqual([200, true]);
  if (paid.status === "rejected" || !atPaddle.length) {
    // The checkout was canceled before it could be paid.
    expect(atPaddle, state).toEqual([]);
    return "deleted-unpaid";
  }
  expect(atPaddle.map((s) => s.status), state).toEqual(["canceled"]);
  expect(t.fake.adjustments.map((a) => a.subscription_id), state).toEqual([atPaddle[0]!.id]);
  const conflicts = await t.query("select kind, refund from billing_conflicts");
  expect(conflicts.map((c) => c.kind), state).toEqual(["deleted-org"]);
  expect(conflicts[0]!.refund as string, state).toStartWith("refund requested, awaiting the provider's approval: 1 payment");
  return "deleted-refunded";
}
