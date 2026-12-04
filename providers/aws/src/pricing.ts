import { awsClient, type AwsClientOptions } from "@hangar/aws";
import { AWS_SKUS, type LivePricing, PriceSheet } from "@hangar/pricing";
import { awsApi } from "./api.ts";

/**
 * Live AWS prices (next.md section 10, `live`): the Price List API's GetProducts for on-demand Linux EC2 and EBS gp3
 * in the region, and DescribeSpotPriceHistory for spot, as a PriceSheet. The Price List API answers in us-east-1
 * (tried first) and ap-south-1. A sheet is kept a day here; the broker keeps the estimates made from it a day too.
 * Anything that fails throws, and the estimate falls back to bundled prices: the questions go out a few at a time
 * (`concurrency`), the whole sheet gets `deadlineMs` (4 s) before it gives up, and a failure is kept a minute so
 * estimates in that minute fall back at once instead of waiting again. Callers asking for a region at the same
 * time share one fetch.
 *
 * Assumptions from the Price List docs: each product is a JSON string with `product.attributes` and
 * `terms.OnDemand.<offer>.priceDimensions.<rate>.pricePerUnit.USD`; filters are TERM_MATCH on attribute names
 * (`regionCode`, `instanceType`, `operatingSystem`, `tenancy`, `preInstalledSw`, `capacitystatus`,
 * `volumeApiName`, `productFamily`).
 */
const DAY_MS = 24 * 3600_000;
/** How long a failed fetch is remembered: estimates in that time use bundled prices without asking again. */
export const PRICING_FAILURE_MS = 60_000;

type Product = { product?: { attributes?: Record<string, string> }; terms?: { OnDemand?: Record<string, { priceDimensions?: Record<string, { unit?: string; pricePerUnit?: { USD?: string } }> }> } };

/** The on-demand USD price of a product's one rate, or undefined. */
export function onDemandPrice(item: string | Product): number | undefined {
  const product = (typeof item === "string" ? JSON.parse(item) : item) as Product;
  for (const offer of Object.values(product.terms?.OnDemand ?? {})) {
    for (const rate of Object.values(offer.priceDimensions ?? {})) {
      const usd = Number(rate.pricePerUnit?.USD);
      if (Number.isFinite(usd) && usd > 0) return usd;
    }
  }
  return undefined;
}

export interface AwsLivePricingOptions {
  credentials: AwsClientOptions["credentials"];
  transport?: AwsClientOptions["transport"];
  /** Endpoint overrides (a fake's): `pricing` and `ec2`. */
  endpoints?: Record<string, string>;
  /** The skus priced; default every AWS size Hangar picks from. */
  types?: readonly string[];
  /** How many Price List questions are in flight at once (default 6). */
  concurrency?: number;
  /** How long a whole sheet may take before the estimate falls back to bundled prices (default 4000 ms). */
  deadlineMs?: number;
  now?: () => number;
}

/** `work` over `items`, at most `limit` at a time, in order. */
async function bounded<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export function awsLivePricing(options: AwsLivePricingOptions): LivePricing {
  const now = options.now ?? Date.now;
  const types = options.types ?? AWS_SKUS.map((sku) => sku.name);
  const held = new Map<string, { sheet: PriceSheet; at: number }>();
  const failed = new Map<string, { error: Error; at: number }>();
  const fetching = new Map<string, Promise<PriceSheet>>();
  const deadlineMs = options.deadlineMs ?? 4000;
  const concurrency = options.concurrency ?? 6;
  const client = (region: string, pricingRegion: string) =>
    awsClient({
      region,
      credentials: options.credentials,
      ...(options.transport ? { transport: options.transport } : {}),
      endpoints: { ...(pricingRegion === "us-east-1" ? {} : { pricing: `https://api.pricing.${pricingRegion}.amazonaws.com` }), ...options.endpoints },
      signingRegions: { pricing: pricingRegion },
      backoffMs: [250],
      timeoutMs: deadlineMs,
    });

  const products = async (region: string, filters: Record<string, string>) => {
    let lastError: unknown;
    for (const pricingRegion of ["us-east-1", "ap-south-1"]) {
      try {
        const api = client(region, pricingRegion);
        const out: string[] = [];
        let token: string | undefined;
        do {
          const answer = await api.json<{ PriceList?: string[]; NextToken?: string }>("pricing", "GetProducts", {
            ServiceCode: "AmazonEC2",
            FormatVersion: "aws_v1",
            Filters: Object.entries({ regionCode: region, ...filters }).map(([Field, Value]) => ({ Type: "TERM_MATCH", Field, Value })),
            MaxResults: 100,
            ...(token ? { NextToken: token } : {}),
          });
          out.push(...(answer.PriceList ?? []));
          token = answer.NextToken;
        } while (token && out.length < 1000);
        return out;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  };

  const fetchSheet = async (region: string): Promise<PriceSheet> => {
    const compute: PriceSheet["compute"] = {};
    // Every instance type, the gp3 rate and the snapshot rate, a few at a time.
    const questions: Record<string, string>[] = [
      ...types.map((type) => ({ instanceType: type, operatingSystem: "Linux", tenancy: "Shared", preInstalledSw: "NA", capacitystatus: "Used" })),
      { productFamily: "Storage", volumeApiName: "gp3" },
      { productFamily: "Storage Snapshot" },
    ];
    const answers = await bounded(questions, concurrency, (filters) => products(region, filters));
    types.forEach((type, i) => {
      const price = answers[i]!.map(onDemandPrice).find((p) => p !== undefined);
      if (price !== undefined) compute[type] = { onDemand: price };
    });
    if (!Object.keys(compute).length) throw new Error(`the Price List API has no EC2 prices for ${region}`);
    const gp3 = answers[types.length]!.map(onDemandPrice).find((p) => p !== undefined);
    if (gp3 === undefined) throw new Error(`the Price List API has no gp3 price for ${region}`);
    const snapshot = answers[types.length + 1]!
      .filter((item) => /EBS:SnapshotUsage$/.test((JSON.parse(item) as Product).product?.attributes?.usagetype ?? ""))
      .map(onDemandPrice)
      .find((p) => p !== undefined);
    // Spot: the latest price in each zone over the last hours, the lowest zone's (where a spot launch goes first).
    try {
      const history = await awsApi(client(region, "us-east-1")).spotPrices(Object.keys(compute), new Date(now() - 6 * 3600_000));
      const latest = new Map<string, { price: number; at: string }>();
      for (const entry of history) {
        const key = `${entry.type} ${entry.az}`;
        if (!Number.isFinite(entry.price)) continue;
        if (!latest.has(key) || latest.get(key)!.at < entry.at) latest.set(key, entry);
      }
      for (const [key, entry] of latest) {
        const type = key.split(" ")[0]!;
        const sku = compute[type];
        if (sku && (sku.spot === undefined || entry.price < sku.spot)) sku.spot = entry.price;
      }
    } catch {
      // No spot prices (no permission, or none): the sheet still prices on-demand.
    }
    return PriceSheet.parse({ cloud: "aws", region, currency: "USD", asOf: new Date(now()).toISOString(), compute, diskGbMonthly: gp3, ...(snapshot !== undefined ? { snapshotGbMonthly: snapshot } : {}) });
  };

  return {
    name: "AWS Price List",
    async sheet(cloud, region) {
      if (cloud !== "aws") throw new Error(`no live prices for ${cloud}`);
      const cached = held.get(region);
      if (cached && now() - cached.at < DAY_MS) return cached.sheet;
      const failure = failed.get(region);
      if (failure && now() - failure.at < PRICING_FAILURE_MS) throw failure.error;
      let running = fetching.get(region);
      if (!running) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the Price List API did not answer within ${deadlineMs} ms`)), deadlineMs);
        });
        running = Promise.race([fetchSheet(region), deadline])
          .then(
            (sheet) => {
              held.set(region, { sheet, at: now() });
              failed.delete(region);
              return sheet;
            },
            (error: unknown) => {
              const reason = error instanceof Error ? error : new Error(String(error));
              failed.set(region, { error: reason, at: now() });
              throw reason;
            },
          )
          .finally(() => {
            clearTimeout(timer);
            fetching.delete(region);
          });
        fetching.set(region, running);
      }
      return running;
    },
  };
}
