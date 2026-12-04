import { HangarError, type Estimate, type LevelCost, type Note, type PauseDescriptor, type PricedSize, type ProviderPricingSource, type RateCard, type Spec } from "@hangar/protocol";
import { parseSize } from "@hangar/core";
import { BUNDLED_LABEL, bundledSheet, cloudRegion, SKUS } from "./bundled.ts";
import type { LivePricing } from "./live.ts";
import { HOURS_PER_MONTH, type PriceSheet, type Sku } from "./sheet.ts";

/** What a spec names nothing for: policy's `cost.defaultSize`. */
export interface DefaultSize {
  cpus: number;
  memory: string;
  disk: string;
}

export const DEFAULT_SIZE: DefaultSize = { cpus: 2, memory: "4gb", disk: "10gb" };

const GB = 1e9;
const round = (value: number, places = 6) => Math.round(value * 10 ** places) / 10 ** places;

/** The size a spec asks for, filling what it leaves out from `defaults`, and a note naming what was assumed. */
export function sizeOf(spec: Pick<Spec, "hostRequirements">, defaults: DefaultSize = DEFAULT_SIZE): { size: Pick<PricedSize, "cpus" | "memoryGb" | "diskGb">; notes: Note[] } {
  const host = spec.hostRequirements ?? {};
  const assumed: string[] = [];
  const cpus = host.cpus ?? (assumed.push(`${defaults.cpus} CPUs`), defaults.cpus);
  const memoryGb = parseSize(host.memory ?? (assumed.push(`${defaults.memory} memory`), defaults.memory)) / GB;
  const diskGb = parseSize(host.storage ?? (assumed.push(`${defaults.disk} disk`), defaults.disk)) / GB;
  const notes: Note[] = assumed.length ? [{ severity: "info", text: `The spec names no size, so this prices ${assumed.join(", ")}.` }] : [];
  return { size: { cpus, memoryGb, diskGb }, notes };
}

/**
 * What each pause level costs for this size, from how the provider says it bills (next.md section 5): `compute`
 * still bills the full hourly rate, `storage` bills the disk it keeps, `none` nothing; a level that keeps only a
 * snapshot keeps no disk.
 */
export function levelCosts(levels: readonly Pick<PauseDescriptor, "level" | "billing" | "survives">[], computeHourly: number, storageGbMonthly: number, diskGb: number): LevelCost[] {
  return levels.map((level) => {
    const compute = level.billing === "compute" ? computeHourly : 0;
    const disk = level.billing === "none" || level.survives === "snapshot" ? 0 : diskGb;
    return { level: level.level, computeHourly: round(compute), diskGb: disk, costHourly: round(compute + (storageGbMonthly / HOURS_PER_MONTH) * disk) };
  });
}

/** What a sheet sells: the sizes it describes itself, else the cloud's bundled table. */
export function skusOf(cloud: string, sheet: Pick<PriceSheet, "skus">): readonly Sku[] {
  return sheet.skus ? Object.entries(sheet.skus).map(([name, sku]) => ({ name, ...sku })) : (SKUS[cloud] ?? []);
}

/** A month of a price billed by the hour, up to `monthly` where the cloud caps it. */
export const cappedMonth = (hourly: number, monthly?: number) => (monthly === undefined ? hourly * HOURS_PER_MONTH : Math.min(hourly * HOURS_PER_MONTH, monthly));

/** The cheapest size a cloud sells with at least the CPUs and memory asked for, on the architecture asked for. */
export function pickSku(cloud: string, size: Pick<PricedSize, "cpus" | "memoryGb">, arch: "amd64" | "arm64" | undefined, sheet: PriceSheet): Sku {
  const fits = skusOf(cloud, sheet)
    .filter((sku) => sku.cpus >= size.cpus && sku.memoryGb >= size.memoryGb && sku.arch === (arch ?? "amd64") && sheet.compute[sku.name])
    .sort((a, b) => sheet.compute[a.name]!.onDemand - sheet.compute[b.name]!.onDemand);
  if (!fits[0]) throw new HangarError("unsupported_field", `${cloud} sells no ${arch ?? "amd64"} size with ${size.cpus} CPUs and ${size.memoryGb} GB of memory in ${sheet.region}`, { path: "hostRequirements" });
  return fits[0];
}

export interface CloudEstimateInput {
  cloud: string;
  spec: Spec;
  /** The provider's own region when the spec names none. */
  region: string;
  sources: readonly ProviderPricingSource[];
  live?: LivePricing | undefined;
  /** The provider's pause levels, to price each. */
  levels: readonly Pick<PauseDescriptor, "level" | "billing" | "survives">[];
  defaults?: DefaultSize;
  now?: () => number;
  /** The server has a public IPv4 address billed while it exists (the sheet's `addressHourly`): priced into compute. */
  address?: boolean;
  /** Prices the size the provider runs instead of the cheapest that fits (one a location offers). */
  sku?: (sheet: PriceSheet) => Sku;
}

/**
 * A cloud provider's estimate (the `estimate` verb): the cheapest size that fits the spec, priced from the first
 * of `sources` that answers. `live` is skipped when the provider has no live source, and fails over to the next
 * when it cannot answer (no network); a cloud with no bundled sheet for the region fails over too.
 */
export async function cloudEstimate(input: CloudEstimateInput): Promise<Estimate> {
  const hangar = (input.spec.customizations as { hangar?: { region?: string; arch?: "amd64" | "arm64"; capacity?: PricedSize["capacity"] } } | undefined)?.hangar ?? {};
  const region = cloudRegion(input.cloud, hangar.region, input.region);
  const { size, notes } = sizeOf(input.spec, input.defaults);
  const failures: string[] = [];
  let noFit: unknown;
  let noFits = 0;
  for (const source of input.sources) {
    let sheet: PriceSheet | undefined;
    if (source === "live") {
      if (!input.live) continue;
      try {
        sheet = await input.live.sheet(input.cloud, region);
      } catch (error) {
        failures.push(`live prices could not be read (${error instanceof Error ? error.message : String(error)})`);
        continue;
      }
    } else {
      sheet = bundledSheet(input.cloud, region);
      if (!sheet) {
        failures.push(`no bundled prices for ${input.cloud} ${region}`);
        continue;
      }
    }
    let sku: Sku;
    try {
      sku = input.sku ? input.sku(sheet) : pickSku(input.cloud, size, hangar.arch, sheet);
    } catch (error) {
      // This source sells no size that fits (a live sheet that lists fewer): the next source may.
      noFit ??= error;
      noFits++;
      failures.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const price = sheet.compute[sku.name]!;
    const spot = hangar.capacity === "spot" || hangar.capacity === "spot-with-fallback";
    const address = input.address && sheet.addressHourly !== undefined ? sheet.addressHourly : 0;
    const computeHourly = (spot && price.spot !== undefined ? price.spot : price.onDemand) + address;
    const storageMonthly = sheet.diskGbMonthly * size.diskGb;
    // Billed by the hour up to a monthly price (Hetzner): a month of running costs the lesser.
    const capped = price.monthly !== undefined ? cappedMonth(price.onDemand, price.monthly) + (address ? cappedMonth(address, sheet.addressMonthly) : 0) : undefined;
    const computeMonthly = capped ?? computeHourly * HOURS_PER_MONTH;
    const extra: Note[] = [];
    if (capped !== undefined && capped < computeHourly * HOURS_PER_MONTH) extra.push({ severity: "info", text: `Billed by the hour up to ${sheet.currency} ${capped.toFixed(2)} a month for the server, so a whole month costs less than 730 hours at the hourly rate.` });
    if (address) extra.push({ severity: "info", text: `Includes the server's public IPv4 address, ${sheet.currency} ${address.toFixed(4)}/hr while the server exists.` });
    if (hangar.capacity === "spot-with-fallback" && price.spot !== undefined) extra.push({ severity: "info", text: `Priced as spot; when spot is not there it runs on-demand at ${sheet.currency} ${price.onDemand.toFixed(4)}/hr.` });
    if (source === "bundled") extra.push({ severity: "info", text: `These are ${BUNDLED_LABEL}, shipped with this release; your bill can differ.` });
    return {
      currency: sheet.currency,
      computeHourly: round(computeHourly),
      ...(price.spot !== undefined ? { spotHourly: price.spot } : {}),
      storageGbMonthly: sheet.diskGbMonthly,
      storageMonthly: round(storageMonthly),
      ...(sheet.snapshotGbMonthly !== undefined ? { snapshotGbMonthly: sheet.snapshotGbMonthly } : {}),
      estimatedMonthly: round(computeMonthly + storageMonthly, 4),
      ...(capped !== undefined ? { computeMonthlyCap: round(capped, 4) } : {}),
      costHourly: round(computeHourly + storageMonthly / HOURS_PER_MONTH),
      pricingSource: source,
      ...(source === "bundled" ? { label: BUNDLED_LABEL } : { label: `live prices from ${input.live!.name}` }),
      updatedAt: source === "bundled" ? sheet.asOf : new Date(input.now?.() ?? Date.now()).toISOString(),
      size: { ...size, region, ...(hangar.capacity ? { capacity: hangar.capacity } : {}), sku: sku.name },
      levels: levelCosts(input.levels, computeHourly, sheet.diskGbMonthly, size.diskGb),
      notes: [...notes, ...extra],
    };
  }
  // No source sells a size that fits: that, rather than an outage.
  if (noFit && noFits === failures.length) throw noFit;
  throw new HangarError("backend_unavailable", `no pricing source could price this: ${failures.join("; ") || "none was tried"}`, { retryable: true });
}

/** An estimate from a rate card (policy.yaml), for on-prem providers: CPUs and memory per hour, disk per GB-month. */
export function rateCardEstimate(card: RateCard, spec: Spec, levels: readonly Pick<PauseDescriptor, "level" | "billing" | "survives">[], currency: string, defaults?: DefaultSize, updatedAt = new Date().toISOString()): Estimate {
  const { size, notes } = sizeOf(spec, defaults);
  const computeHourly = card.cpuHourly * size.cpus + card.memoryGbHourly * size.memoryGb;
  const storageMonthly = card.diskGbMonthly * size.diskGb;
  return {
    currency,
    computeHourly: round(computeHourly),
    storageGbMonthly: card.diskGbMonthly,
    storageMonthly: round(storageMonthly),
    ...(card.snapshotGbMonthly ? { snapshotGbMonthly: card.snapshotGbMonthly } : {}),
    estimatedMonthly: round(computeHourly * HOURS_PER_MONTH + storageMonthly, 4),
    costHourly: round(computeHourly + storageMonthly / HOURS_PER_MONTH),
    pricingSource: "ratecard",
    label: card.name,
    updatedAt,
    size,
    levels: levelCosts(levels, computeHourly, card.diskGbMonthly, size.diskGb),
    notes,
  };
}
