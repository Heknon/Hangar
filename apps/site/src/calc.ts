/**
 * The calculator's arithmetic, shared by the build (the page's default numbers) and the page's script: kept free
 * of imports so the script stays small.
 */

export interface Rate {
  /** The size it prices: the cheapest that fits. */
  sku: string;
  computeHourly: number;
  /** Hetzner: a month of running costs at most this. */
  computeMonthlyCap?: number;
  diskGbMonthly: number;
  currency: string;
}

export interface PriceTable {
  asOf: string;
  label: string;
  /** `aws`/`hetzner` → region → `<cpus>x<memoryGb>-<arch>[-spot]` → rate. */
  rates: Record<string, Record<string, Record<string, Rate>>>;
}

export const rateKey = (cpus: number, memoryGb: number, arch: string, spot = false) => `${cpus}x${memoryGb}-${arch}${spot ? "-spot" : ""}`;

export interface MonthInput {
  hoursPerDay: number;
  daysPerMonth: number;
  diskGb: number;
}

/** A month: compute for the hours it runs (up to a cap), and its disk all month, paused or not. */
export function month(rate: Rate, input: MonthInput): { compute: number; disk: number; total: number; hours: number } {
  const hours = input.hoursPerDay * input.daysPerMonth;
  const raw = rate.computeHourly * hours;
  const compute = rate.computeMonthlyCap !== undefined ? Math.min(raw, rate.computeMonthlyCap) : raw;
  const disk = rate.diskGbMonthly * input.diskGb;
  return { compute, disk, total: compute + disk, hours };
}
