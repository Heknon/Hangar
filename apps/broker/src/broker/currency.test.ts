import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type ApiToken, type CurrencyView, type Environment, type EnvironmentCostDetail } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

/**
 * Currencies (next.md section 10): amounts are kept in US dollars; Hetzner's euros are converted when its prices are
 * read, keeping what it said; a person or an org chooses a currency to see amounts in.
 */

const TOKEN = { ...TOKENS, frank: "frank-token-0123456789a" };
let running: RunningBroker[] = [];
const servers: { close(): void }[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
  for (const server of servers.splice(0)) server.close();
});

/** The ECB's daily file, as it is published: euros against other currencies. */
const ECB = `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope><Cube><Cube time="2026-12-03"><Cube currency="USD" rate="1.25"/><Cube currency="GBP" rate="0.85"/></Cube></Cube></gesmes:Envelope>`;

async function ecbServer(body = ECB) {
  let asked = 0;
  const server = createServer((_req, res) => (asked++, res.writeHead(200, { "content-type": "application/xml" }).end(body)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/eurofxref-daily.xml`, asked: () => asked };
}

async function setup(exchangeRates: Record<string, unknown>) {
  const tokens = Object.fromEntries(Object.entries(TOKEN).map(([user, token]) => [token, { user, ...(user === "root" ? { admin: true } : {}) }]));
  const broker = await startBroker(testConfig(tempDir(), { auth: { tokens }, cost: { exchangeRates } }), {
    db: testDb(),
    // A provider priced from Hetzner's bundled sheet, in euros.
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0, pricing: { cloud: "hetzner", region: "fsn1" } })) },
    policy: Policy.parse(testPolicy({ running: 10, total: 20 })),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
  });
  running.push(broker);
  const as = (who: keyof typeof TOKEN | string) => api(broker.url, TOKEN[who as keyof typeof TOKEN] ?? who);
  const create = async (name: string) => {
    const response = await as("alice")<Environment>("POST", "/v1/environments", { template: "default", name });
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    return response.body;
  };
  return { broker, as, create };
}

describe("currencies", () => {
  it("convert Hetzner's euros to dollars with the operator's rates, keeping what it said", async () => {
    const t = await setup({ source: "fixed", asOf: "2026-12-01", perUsd: { EUR: 0.8 } });
    const env = await t.create("euro");
    expect(env.cost).toMatchObject({ currency: "USD", pricingSource: "bundled" });
    const detail = (await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${env.envId}/cost`)).body;
    expect(detail.currency).toBe("USD");
    const original = detail.estimate!.original!;
    expect(original).toMatchObject({ currency: "EUR", rate: 0.8, ratesSource: "fixed", ratesAsOf: "2026-12-01" });
    expect(detail.estimate!.computeHourly).toBeCloseTo(original.computeHourly / 0.8, 5);
    expect(detail.estimate!.notes.map((n) => n.text).join(" ")).toContain("converted to USD at 0.8 EUR to the dollar");
  });

  it("fetch the ECB's rates through the outbound guard, once for many prices", async () => {
    const ecb = await ecbServer();
    const refused = await setup({ source: "ecb", url: ecb.url });
    // Loopback is not public: the guard refuses it unless broker.yaml allows it, and the price is asked again later.
    const unpriced = await refused.create("guarded");
    expect([unpriced.cost, unpriced.unpriced]).toEqual([undefined, undefined]);
    expect(ecb.asked()).toBe(0);

    const t = await setup({ source: "ecb", url: ecb.url, allowPrivate: ["127.0.0.1/32"] });
    const first = await t.create("first");
    await t.create("second");
    expect(first.cost).toMatchObject({ currency: "USD" });
    const detail = (await t.as("alice")<EnvironmentCostDetail>("GET", `/v1/environments/${first.envId}/cost`)).body;
    // 1.25 dollars and 1 euro buy the same: 0.8 euros a dollar.
    expect(detail.estimate!.original).toMatchObject({ currency: "EUR", rate: 0.8, ratesSource: "ecb", ratesAsOf: "2026-12-03" });
    expect(ecb.asked()).toBe(1);
  });

  it("serve anyone only the rates already held: an anonymous request never fetches them", async () => {
    const ecb = await ecbServer();
    const t = await setup({ source: "ecb", url: ecb.url, allowPrivate: ["127.0.0.1/32"] });
    const anonymous = async () => {
      const response = await fetch(`${t.broker.url}/v1/exchange-rates`);
      expect(response.status).toBe(200);
      return (await response.json()) as { rates?: { source: string; perUsd: Record<string, number> } };
    };
    // Nothing held yet (this test broker runs no timers): no rates, and the ECB was not asked.
    for (let i = 0; i < 3; i++) expect(await anonymous()).toEqual({});
    expect(ecb.asked()).toBe(0);
    // The broker's own refresh fetches them; from then on they are served, still without another fetch.
    const stop = t.broker.broker.currencies.startRefresh(60_000);
    try {
      for (let i = 0; i < 50 && !t.broker.broker.currencies.held(); i++) await Bun.sleep(20);
      expect(ecb.asked()).toBe(1);
      expect((await anonymous()).rates).toMatchObject({ source: "ecb", perUsd: { EUR: 0.8 } });
      await anonymous();
      expect(ecb.asked()).toBe(1);
    } finally {
      stop();
    }
  });

  it("leave euros unpriced when the broker has no rates at all", async () => {
    const t = await setup({ source: "none" });
    const env = await t.create("unconverted");
    expect(env.cost).toBeUndefined();
    expect(env.unpriced).toBe("priced in EUR; policy is USD");
  });

  it("show amounts in a person's or an org's currency, with the rates to convert dollars to it", async () => {
    const t = await setup({ source: "fixed", asOf: "2026-12-01", perUsd: { EUR: 0.8, GBP: 0.75 } });
    const view = async (who: string, query = "") => (await t.as(who)<CurrencyView & { error?: { code: string } }>("GET", `/v1/currency${query}`));
    expect((await view("alice")).body).toEqual({ base: "USD", display: "USD", displayFrom: "default", rates: { source: "fixed", asOf: "2026-12-01", perUsd: { EUR: 0.8, GBP: 0.75, USD: 1 } } });
    expect((await t.as("alice")<CurrencyView>("PUT", "/v1/me/currency", { currency: "EUR" })).body).toMatchObject({ display: "EUR", displayFrom: "user" });
    expect((await view("alice")).body).toMatchObject({ display: "EUR", displayFrom: "user" });
    // Only what Intl knows as a currency, written as ISO 4217 writes it.
    const unknown = await t.as("alice")<{ error: { path?: string } }>("PUT", "/v1/me/currency", { currency: "ZZZ" });
    expect([unknown.status, unknown.body.error.path]).toEqual([400, "currency"]);
    expect((await t.as("alice")("PUT", "/v1/me/currency", { currency: "eur" })).status).toBe(400);

    // An org's: chosen by its admins, read by its members for its amounts.
    await t.as("frank")("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
    await t.as("frank")("POST", "/v1/orgs/acme/members", { user: "alice" });
    expect((await t.as("alice")("PUT", "/v1/orgs/acme/currency", { currency: "GBP" })).status).toBe(403);
    expect((await t.as("bob")("PUT", "/v1/orgs/acme/currency", { currency: "GBP" })).status).toBe(404);
    expect((await t.as("frank")<CurrencyView>("PUT", "/v1/orgs/acme/currency", { currency: "GBP" })).body).toMatchObject({ display: "GBP", displayFrom: "org" });
    expect((await view("alice", "?org=acme")).body).toMatchObject({ display: "GBP", displayFrom: "org" });
    expect((await view("bob", "?org=acme")).status).toBe(404);
    // Unset: the org's choice goes, and the member's own is used.
    await t.as("frank")("PUT", "/v1/orgs/acme/currency", { currency: null });
    expect((await view("alice", "?org=acme")).body).toMatchObject({ display: "EUR", displayFrom: "user" });

    // A token that reads may read it; choosing one is the account's.
    const token = (await t.as("alice")<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "reader", scopes: ["envs:read"], expiresIn: "1d" })).body.token;
    expect((await t.as(token)("GET", "/v1/currency")).status).toBe(200);
    expect((await t.as(token)("PUT", "/v1/me/currency", { currency: "GBP" })).status).toBe(403);
  });
});
