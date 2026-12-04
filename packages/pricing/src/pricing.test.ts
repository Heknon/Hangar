import { describe, expect, it } from "bun:test";
import { Estimate, RateCard, type PauseDescriptor, type Spec } from "@hangar/protocol";
import { accrued, BUNDLED, BUNDLED_LABEL, bundledSheet, cloudEstimate, convert, ECB_DAILY_URL, ecbRates, estimateInBase, fakeLivePricing, fixedRates, httpLivePricing, intervalAmount, levelCosts, monthBounds, parseEcbRates, rateCardEstimate, sizeOf } from "./index.ts";
import { startPriceServer } from "./testing.ts";

const LEVELS: Pick<PauseDescriptor, "level" | "billing" | "survives">[] = [
  { level: "suspend", billing: "storage", survives: "memory" },
  { level: "stop", billing: "compute", survives: "disk" },
  { level: "park", billing: "none", survives: "disk" },
];
const spec = (extra: Partial<Spec> = {}): Spec => ({ image: "ubuntu", hostRequirements: { cpus: 4, memory: "16gb", storage: "100gb" }, ...extra }) as Spec;

describe("bundled prices", () => {
  it("ship a sheet per region, each parsing as a price sheet with on-demand above spot", () => {
    expect(BUNDLED.length).toBeGreaterThanOrEqual(5);
    for (const sheet of BUNDLED.filter((each) => each.cloud === "aws")) {
      for (const price of Object.values(sheet.compute)) expect(price.spot!).toBeLessThan(price.onDemand);
    }
    expect(bundledSheet("aws", "us-east-1")!.compute["t3.xlarge"]!.onDemand).toBe(0.1664);
  });

  it("price the cheapest size that fits, with each pause level, labelled as samples", async () => {
    const estimate = Estimate.parse(await cloudEstimate({ cloud: "aws", spec: spec(), region: "us-east-1", sources: ["live", "bundled"], levels: LEVELS }));
    expect(estimate.pricingSource).toBe("bundled");
    expect(estimate.label).toBe(BUNDLED_LABEL);
    expect(estimate.size).toMatchObject({ cpus: 4, memoryGb: 16, diskGb: 100, sku: "t3.xlarge", region: "us-east-1" });
    expect(estimate.computeHourly).toBe(0.1664);
    expect(estimate.storageMonthly).toBe(8);
    expect(estimate.estimatedMonthly).toBe(Math.round((0.1664 * 730 + 8) * 1e4) / 1e4);
    // stop bills compute (as some clouds do for powered-off servers), suspend only the disk, park nothing.
    expect(estimate.levels).toEqual([
      { level: "suspend", computeHourly: 0, diskGb: 100, costHourly: Math.round((8 / 730) * 1e6) / 1e6 },
      { level: "stop", computeHourly: 0.1664, diskGb: 100, costHourly: Math.round((0.1664 + 8 / 730) * 1e6) / 1e6 },
      { level: "park", computeHourly: 0, diskGb: 0, costHourly: 0 },
    ]);
  });

  it("read portable regions and architectures, and price spot", async () => {
    const eu = await cloudEstimate({ cloud: "aws", spec: spec({ customizations: { hangar: { region: "eu", arch: "arm64", capacity: "spot" } } } as Partial<Spec>), region: "us-east-1", sources: ["bundled"], levels: [] });
    expect(eu.size).toMatchObject({ region: "eu-central-1", sku: "t4g.xlarge", capacity: "spot" });
    expect(eu.computeHourly).toBe(eu.spotHourly!);
  });

  it("say what they assumed when the spec names no size", () => {
    const { size, notes } = sizeOf({}, { cpus: 2, memory: "4gb", disk: "10gb" });
    expect(size).toEqual({ cpus: 2, memoryGb: 4, diskGb: 10 });
    expect(notes[0]!.text).toBe("The spec names no size, so this prices 2 CPUs, 4gb memory, 10gb disk.");
  });
});

describe("live prices", () => {
  it("come first when the source answers, and fall back to bundled when it cannot", async () => {
    const sheet = { ...bundledSheet("aws", "us-east-1")!, asOf: "2026-12-01T00:00:00Z", compute: { "t3.xlarge": { onDemand: 0.2 } } };
    const live = fakeLivePricing([sheet]);
    const fresh = await cloudEstimate({ cloud: "aws", spec: spec(), region: "us-east-1", sources: ["live", "bundled"], live, levels: [] });
    expect(fresh).toMatchObject({ pricingSource: "live", computeHourly: 0.2, label: "live prices from fake" });
    live.failing = "getaddrinfo ENOTFOUND pricing.us-east-1.amazonaws.com";
    const fallback = await cloudEstimate({ cloud: "aws", spec: spec(), region: "us-east-1", sources: ["live", "bundled"], live, levels: [] });
    expect(fallback).toMatchObject({ pricingSource: "bundled", computeHourly: 0.1664 });
    // Bundled left out of the order: nothing can price it, and the error says why.
    await expect(cloudEstimate({ cloud: "aws", spec: spec(), region: "us-east-1", sources: ["live"], live, levels: [] })).rejects.toThrow(/live prices could not be read \(getaddrinfo ENOTFOUND/);
  });

  it("fall back to the next source when one sells no size that fits", async () => {
    // A live sheet that lists only a small size: the bundled sheet prices it instead of the estimate failing.
    const small = { ...bundledSheet("aws", "us-east-1")!, compute: { "t3.micro": { onDemand: 0.0104 } } };
    const fallback = await cloudEstimate({ cloud: "aws", spec: spec(), region: "us-east-1", sources: ["live", "bundled"], live: fakeLivePricing([small]), levels: [] });
    expect(fallback).toMatchObject({ pricingSource: "bundled", size: { sku: "t3.xlarge" } });
    // When no source has one, it says so, as before.
    await expect(cloudEstimate({ cloud: "aws", spec: spec({ hostRequirements: { cpus: 512, memory: "16gb" } }), region: "us-east-1", sources: ["live", "bundled"], live: fakeLivePricing([small]), levels: [] })).rejects.toMatchObject({ code: "unsupported_field" });
  });

  it("read a sheet over HTTP, and give up within the timeout when nothing answers", async () => {
    const server = await startPriceServer([{ ...bundledSheet("aws", "eu-west-1")!, asOf: "2026-12-02T00:00:00Z" }]);
    try {
      const live = httpLivePricing({ url: server.url });
      expect((await live.sheet("aws", "eu-west-1")).region).toBe("eu-west-1");
      await expect(live.sheet("aws", "us-east-1")).rejects.toThrow(/answered 404/);
      expect(server.asked).toEqual(["/aws/eu-west-1.json", "/aws/us-east-1.json"]);
    } finally {
      await server.close();
    }
    // A blackholed address (TEST-NET-1): the timeout ends the wait.
    const started = Date.now();
    await expect(httpLivePricing({ url: "http://192.0.2.1:9", timeoutMs: 200 }).sheet("aws", "us-east-1")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("rate cards", () => {
  it("price CPUs, memory and disk for on-prem providers", () => {
    const card = RateCard.parse({ providers: ["local"], name: "Platform chargeback", cpuHourly: 0.01, memoryGbHourly: 0.005, diskGbMonthly: 0.1 });
    const estimate = rateCardEstimate(card, spec(), [{ level: "stop", billing: "storage", survives: "disk" }], "EUR", undefined, "2026-12-01T00:00:00Z");
    expect(estimate).toMatchObject({ currency: "EUR", pricingSource: "ratecard", label: "Platform chargeback", computeHourly: 0.12, storageMonthly: 10 });
    expect(estimate.levels).toEqual(levelCosts([{ level: "stop", billing: "storage", survives: "disk" }], 0.12, 0.1, 100));
  });
});

describe("the ledger's arithmetic", () => {
  it("sums each interval's rates over its hours, clipped to a month", () => {
    const rows = [
      { startedAt: "2026-10-31T23:00:00Z", endedAt: "2026-11-01T01:00:00Z", computeRate: 1, storageRate: 0.01, diskGb: 10 },
      { startedAt: "2026-11-01T01:00:00Z", computeRate: 0, storageRate: 0.01, diskGb: 10 },
    ];
    const now = Date.parse("2026-11-01T03:00:00Z");
    expect(intervalAmount(rows[0]!, now)).toBeCloseTo(2.2, 10);
    expect(accrued(rows, now)).toBeCloseTo(2.2 + 0.2, 10);
    const { from } = monthBounds("2026-11");
    expect(accrued(rows, now, from)).toBeCloseTo(1.1 + 0.2, 10);
  });
});

describe("Hetzner's prices", () => {
  it("sell each size only where Hetzner does, billed by the hour up to a monthly price", async () => {
    expect(bundledSheet("hetzner", "fsn1")!.compute.cx22).toEqual({ onDemand: 0.006, monthly: 3.79 });
    // The shared Intel and Arm sizes are EU only: in Ashburn a 2 CPU, 4 GB server is the shared AMD one.
    expect(bundledSheet("hetzner", "ash")!.compute.cx22).toBeUndefined();
    const small = { hostRequirements: { cpus: 2, memory: "4gb", storage: "20gb" } } as Partial<Spec>;
    const ash = await cloudEstimate({ cloud: "hetzner", spec: spec(small), region: "ash", sources: ["bundled"], levels: [] });
    expect(ash.size.sku).toBe("cpx21");
    const fsn = await cloudEstimate({ cloud: "hetzner", spec: spec(small), region: "fsn1", sources: ["bundled"], levels: LEVELS, address: true });
    expect(fsn).toMatchObject({ currency: "EUR", size: { sku: "cx22" } });
    // The server and its IPv4 address each cost the lesser of 730 hours and their monthly price.
    expect(fsn.computeHourly).toBe(0.0068);
    expect(fsn.computeMonthlyCap).toBe(3.79 + 0.5);
    expect(fsn.estimatedMonthly).toBe(Math.round((3.79 + 0.5 + 0.044 * 20) * 1e4) / 1e4);
    expect(fsn.notes.map((note) => note.text)).toContain("Billed by the hour up to EUR 4.29 a month for the server, so a whole month costs less than 730 hours at the hourly rate.");
    // Powered off, a Hetzner server bills as if it ran: the stop level carries compute.
    expect(fsn.levels.find((level) => level.level === "stop")!.computeHourly).toBe(0.0068);
  });

  it("read a portable region, and price a size a live sheet describes itself", async () => {
    const eu = await cloudEstimate({ cloud: "hetzner", spec: spec({ customizations: { hangar: { region: "eu-fi", arch: "arm64" } } } as Partial<Spec>), region: "fsn1", sources: ["bundled"], levels: [] });
    expect(eu.size).toMatchObject({ region: "hel1", sku: "cax31" });
    const sheet = { ...bundledSheet("hetzner", "fsn1")!, compute: { cx99: { onDemand: 0.001, monthly: 0.5 } }, skus: { cx99: { cpus: 64, memoryGb: 256, arch: "amd64" as const } } };
    const live = await cloudEstimate({ cloud: "hetzner", spec: spec(), region: "fsn1", sources: ["live"], live: fakeLivePricing([sheet]), levels: [] });
    expect(live.size.sku).toBe("cx99");
  });
});

describe("currencies", () => {
  const ECB = `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope><Cube><Cube time='2026-12-03'><Cube currency='USD' rate='1.0500'/><Cube currency='GBP' rate='0.8400'/><Cube currency='JPY' rate='160.00'/></Cube></Cube></gesmes:Envelope>`;

  it("read the ECB's file as rates per US dollar", () => {
    const rates = parseEcbRates(ECB);
    expect(rates).toMatchObject({ source: "ecb", asOf: "2026-12-03" });
    expect(rates.perUsd.USD).toBe(1);
    expect(rates.perUsd.EUR).toBeCloseTo(1 / 1.05, 8);
    expect(convert(105, "USD", "EUR", rates)).toBeCloseTo(100, 6);
    expect(convert(100, "EUR", "GBP", rates)).toBeCloseTo(84, 6);
    expect(convert(1, "EUR", "XXX", rates)).toBeUndefined();
    expect(() => parseEcbRates("<html>maintenance</html>")).toThrow(/could not be read/);
  });

  it("convert an estimate to dollars, keeping what it said", async () => {
    const eur = await cloudEstimate({ cloud: "hetzner", spec: spec({ hostRequirements: { cpus: 2, memory: "4gb", storage: "20gb" } } as Partial<Spec>), region: "fsn1", sources: ["bundled"], levels: LEVELS });
    const usd = Estimate.parse(estimateInBase(eur, fixedRates({ EUR: 0.9 }, "2026-12-01"))!);
    expect(usd.currency).toBe("USD");
    expect(usd.computeHourly).toBeCloseTo(0.006 / 0.9, 6);
    expect(usd.estimatedMonthly).toBeCloseTo(eur.estimatedMonthly / 0.9, 3);
    expect(usd.original).toMatchObject({ currency: "EUR", computeHourly: 0.006, rate: 0.9, ratesSource: "fixed", ratesAsOf: "2026-12-01" });
    expect(usd.levels.find((level) => level.level === "stop")!.costHourly).toBeCloseTo(eur.levels.find((level) => level.level === "stop")!.costHourly / 0.9, 6);
    // Already dollars: as it was. A currency the rates do not know: no conversion, rather than a wrong one.
    expect(estimateInBase(usd, undefined)).toBe(usd);
    expect(estimateInBase(eur, undefined)).toBeUndefined();
    expect(estimateInBase(eur, fixedRates({ GBP: 0.8 }, "2026-12-01"))).toBeUndefined();
  });

  it("fetch the ECB's rates at most once a day, and keep the last ones while it cannot be reached", async () => {
    let at = 0;
    let answer = { status: 200, body: ECB };
    const asked: string[] = [];
    const source = ecbRates({ get: async (url) => (asked.push(url), answer), now: () => at });
    const [a, b] = await Promise.all([source.rates(), source.rates()]);
    expect(a).toEqual(b!);
    expect(asked).toEqual([ECB_DAILY_URL]);
    at += 23 * 3600_000;
    await source.rates();
    expect(asked).toHaveLength(1);
    at += 2 * 3600_000;
    answer = { status: 503, body: "" };
    expect((await source.rates())!.asOf).toBe("2026-12-03");
    expect(asked).toHaveLength(2);
    // A failed fetch waits a minute before the next try; past a week, stale rates are not used.
    await source.rates();
    expect(asked).toHaveLength(2);
    at += 8 * 24 * 3600_000;
    expect(await source.rates()).toBeUndefined();
  });
});
