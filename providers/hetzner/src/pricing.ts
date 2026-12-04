import { bundledSheet, type LivePricing, type PriceSheet } from "@hangar/pricing";
import { HangarError } from "@hangar/protocol";
import type { HcloudApi, HcloudPricing, HcloudServerType } from "./api.ts";

/** Hetzner's architectures in Hangar's words. */
export const archOf = (type: Pick<HcloudServerType, "architecture">): "amd64" | "arm64" => (type.architecture === "arm" ? "arm64" : "amd64");

/**
 * Live prices from Hetzner's own API, net of VAT, in its currency (euros): GET /pricing for each server type's
 * hourly and monthly price per location, Volumes per GB-month and the primary IPv4 address; GET /server_types
 * for what each size is. Read at most once an hour per process (two calls), so estimates never weigh on the
 * project's rate limit. Object Storage (the snapshot bucket) has no price in the API: the bundled one is used.
 */
export function hetznerLivePricing(options: { api: HcloudApi; now?: () => number; ttlMs?: number }): LivePricing {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? 3600_000;
  let held: { at: number; pricing: HcloudPricing; types: HcloudServerType[] } | undefined;
  let inFlight: Promise<NonNullable<typeof held>> | undefined;
  const read = async () => {
    if (held && now() - held.at < ttl) return held;
    inFlight ??= (async () => {
      try {
        const [pricing, types] = await Promise.all([options.api.pricing(), options.api.serverTypes()]);
        held = { at: now(), pricing, types };
        return held;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
  return {
    name: "Hetzner's pricing API",
    async sheet(cloud, location) {
      if (cloud !== "hetzner") throw new HangarError("unsupported", `Hetzner prices only its own servers, not ${cloud}`);
      const { pricing, types, at } = await read();
      return sheetFrom(pricing, types, location, new Date(at).toISOString());
    },
  };
}

/** One location's sheet from GET /pricing and GET /server_types. Deprecated types are left out. */
export function sheetFrom(pricing: HcloudPricing, types: readonly HcloudServerType[], location: string, asOf: string): PriceSheet {
  const byName = new Map(types.map((type) => [type.name, type]));
  const compute: PriceSheet["compute"] = {};
  const skus: NonNullable<PriceSheet["skus"]> = {};
  for (const priced of pricing.server_types) {
    const type = byName.get(priced.name);
    const price = priced.prices.find((p) => p.location === location);
    if (!type || !price || type.deprecated || type.deprecation) continue;
    compute[priced.name] = { onDemand: Number(price.price_hourly.net), monthly: Number(price.price_monthly.net) };
    skus[priced.name] = { cpus: type.cores, memoryGb: type.memory, arch: archOf(type) };
  }
  if (!Object.keys(compute).length) throw new HangarError("backend_unavailable", `Hetzner lists no server prices for ${location}`, { retryable: false });
  const ipv4 = pricing.primary_ips.find((ip) => ip.type === "ipv4")?.prices.find((p) => p.location === location);
  return {
    cloud: "hetzner",
    region: location,
    currency: pricing.currency,
    asOf,
    compute,
    skus,
    diskGbMonthly: Number(pricing.volume.price_per_gb_month.net),
    ...(bundledSheet("hetzner", location)?.snapshotGbMonthly !== undefined ? { snapshotGbMonthly: bundledSheet("hetzner", location)!.snapshotGbMonthly } : {}),
    ...(ipv4 ? { addressHourly: Number(ipv4.price_hourly.net), addressMonthly: Number(ipv4.price_monthly.net) } : {}),
  };
}
