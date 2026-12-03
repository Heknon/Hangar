import { PriceSheet } from "./sheet.ts";

/**
 * A live pricing source (next.md section 10, `live`): a cloud's pricing API, asked by the provider that runs
 * on that cloud with that provider's own credentials, and turned into a `PriceSheet`. AWS's (the Price List
 * API and spot price history) comes with the AWS provider in phase 6b; until then the fake below stands in.
 * A source that cannot answer (no network, an air-gapped broker, a throttled API) throws, and the estimate
 * falls back to the next source in the broker's order.
 */
export interface LivePricing {
  readonly name: string;
  sheet(cloud: string, region: string): Promise<PriceSheet>;
}

/**
 * A live source that reads sheets from an HTTP endpoint (`<url>/<cloud>/<region>.json`): the shape a cloud
 * adapter's cache or a test's price server answers in. Bounded by `timeoutMs`, so an air-gapped broker falls
 * back to bundled prices quickly instead of waiting on a connection that never comes.
 */
export function httpLivePricing(options: { url: string; fetch?: typeof fetch; timeoutMs?: number; name?: string }): LivePricing {
  const get = options.fetch ?? fetch;
  return {
    name: options.name ?? "http",
    async sheet(cloud, region) {
      const url = `${options.url.replace(/\/+$/, "")}/${encodeURIComponent(cloud)}/${encodeURIComponent(region)}.json`;
      const response = await get(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 3000), redirect: "error" });
      if (!response.ok) throw new Error(`the pricing source answered ${response.status}`);
      return PriceSheet.parse(await response.json());
    },
  };
}

/** A live source answering from sheets held in memory, or failing as an unreachable API does. For tests. */
export function fakeLivePricing(sheets: PriceSheet[] = []): LivePricing & { sheets: PriceSheet[]; failing: string | undefined; asked: number } {
  const fake = {
    name: "fake",
    sheets,
    failing: undefined as string | undefined,
    asked: 0,
    async sheet(cloud: string, region: string) {
      fake.asked++;
      if (fake.failing) throw new Error(fake.failing);
      const found = fake.sheets.find((sheet) => sheet.cloud === cloud && sheet.region === region);
      if (!found) throw new Error(`no live prices for ${cloud} ${region}`);
      return found;
    },
  };
  return fake;
}
