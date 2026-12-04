import { awsClient, type AwsClientOptions } from "@hangar/aws";
import { AWS_SKUS, type LivePricing, PriceSheet } from "@hangar/pricing";
import { awsApi } from "./api.ts";

/**
 * Live AWS prices (next.md section 10, `live`): the Price List API's GetProducts for on-demand Linux EC2 and EBS gp3
 * in the region, and DescribeSpotPriceHistory for spot, as a PriceSheet. The Price List API answers in us-east-1
 * (tried first) and ap-south-1. A sheet is kept a day here; the broker keeps the estimates made from it a day too.
 * Anything that fails throws, and the estimate falls back to bundled prices.
 *
 * Assumptions from the Price List docs: each product is a JSON string with `product.attributes` and
 * `terms.OnDemand.<offer>.priceDimensions.<rate>.pricePerUnit.USD`; filters are TERM_MATCH on attribute names
 * (`regionCode`, `instanceType`, `operatingSystem`, `tenancy`, `preInstalledSw`, `capacitystatus`,
 * `volumeApiName`, `productFamily`).
 */
const DAY_MS = 24 * 3600_000;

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
  now?: () => number;
}

export function awsLivePricing(options: AwsLivePricingOptions): LivePricing {
  const now = options.now ?? Date.now;
  const types = options.types ?? AWS_SKUS.map((sku) => sku.name);
  const held = new Map<string, { sheet: PriceSheet; at: number }>();
  const client = (region: string, pricingRegion: string) =>
    awsClient({
      region,
      credentials: options.credentials,
      ...(options.transport ? { transport: options.transport } : {}),
      endpoints: { ...(pricingRegion === "us-east-1" ? {} : { pricing: `https://api.pricing.${pricingRegion}.amazonaws.com` }), ...options.endpoints },
      signingRegions: { pricing: pricingRegion },
      backoffMs: [500],
      timeoutMs: 10_000,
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

  return {
    name: "AWS Price List",
    async sheet(cloud, region) {
      if (cloud !== "aws") throw new Error(`no live prices for ${cloud}`);
      const cached = held.get(region);
      if (cached && now() - cached.at < DAY_MS) return cached.sheet;
      const compute: PriceSheet["compute"] = {};
      for (const type of types) {
        const found = await products(region, { instanceType: type, operatingSystem: "Linux", tenancy: "Shared", preInstalledSw: "NA", capacitystatus: "Used" });
        const price = found.map(onDemandPrice).find((p) => p !== undefined);
        if (price !== undefined) compute[type] = { onDemand: price };
      }
      if (!Object.keys(compute).length) throw new Error(`the Price List API has no EC2 prices for ${region}`);
      const gp3 = (await products(region, { productFamily: "Storage", volumeApiName: "gp3" })).map(onDemandPrice).find((p) => p !== undefined);
      if (gp3 === undefined) throw new Error(`the Price List API has no gp3 price for ${region}`);
      const snapshot = (await products(region, { productFamily: "Storage Snapshot" }))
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
      const sheet = PriceSheet.parse({ cloud: "aws", region, currency: "USD", asOf: new Date(now()).toISOString(), compute, diskGbMonthly: gp3, ...(snapshot !== undefined ? { snapshotGbMonthly: snapshot } : {}) });
      held.set(region, { sheet, at: now() });
      return sheet;
    },
  };
}
