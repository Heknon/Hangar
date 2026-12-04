import { BUNDLED, BUNDLED_AS_OF, BUNDLED_LABEL, cloudEstimate } from "@hangar/pricing";
import type { Spec } from "@hangar/protocol";
import { rateKey, type PriceTable } from "./calc.ts";

export { month, rateKey, type MonthInput, type PriceTable, type Rate } from "./calc.ts";

/**
 * The landing page's calculator data: the `bundled` price sheets run through the same `cloudEstimate` the AWS and
 * Hetzner providers price environments with, for each size the calculator offers. The page's script only
 * multiplies by hours and gigabytes; every rate comes from here.
 */

export const SIZES = [
  { cpus: 2, memoryGb: 4 },
  { cpus: 2, memoryGb: 8 },
  { cpus: 4, memoryGb: 8 },
  { cpus: 4, memoryGb: 16 },
  { cpus: 8, memoryGb: 16 },
  { cpus: 8, memoryGb: 32 },
  { cpus: 16, memoryGb: 32 },
  { cpus: 16, memoryGb: 64 },
] as const;

const STOP = [{ level: "stop" as const, billing: "storage" as const, survives: "disk" as const }];

export async function priceTable(): Promise<PriceTable> {
  const rates: PriceTable["rates"] = {};
  for (const sheet of BUNDLED) {
    const cloud = (rates[sheet.cloud] ??= {});
    const region = (cloud[sheet.region] ??= {});
    for (const size of SIZES) {
      for (const arch of ["amd64", "arm64"] as const) {
        for (const spot of sheet.cloud === "aws" ? [false, true] : [false]) {
          const spec = { image: "x", hostRequirements: { cpus: size.cpus, memory: `${size.memoryGb}gb`, storage: "1gb" }, customizations: { hangar: { arch, ...(spot ? { capacity: "spot" } : {}) } } } as unknown as Spec;
          try {
            const estimate = await cloudEstimate({ cloud: sheet.cloud, region: sheet.region, spec, sources: ["bundled"], levels: STOP, address: sheet.cloud === "hetzner" });
            region[rateKey(size.cpus, size.memoryGb, arch, spot)] = {
              sku: estimate.size?.sku ?? "",
              computeHourly: estimate.computeHourly,
              ...(estimate.computeMonthlyCap !== undefined ? { computeMonthlyCap: estimate.computeMonthlyCap } : {}),
              diskGbMonthly: estimate.storageGbMonthly ?? 0,
              currency: estimate.currency,
            };
          } catch {
            // No size there fits (Hetzner's Arm sizes outside the EU): the calculator says so.
          }
        }
      }
    }
  }
  return { asOf: BUNDLED_AS_OF, label: BUNDLED_LABEL, rates };
}
