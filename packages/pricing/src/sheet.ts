import { z } from "zod";

/**
 * One cloud region's prices, the shape every pricing source answers in: the bundled data shipped with a
 * release, and a live source (a cloud's pricing API, turned into this shape by its provider). Amounts are in
 * `currency`: compute per hour, disk and snapshot storage per GB-month.
 */
export const PriceSheet = z.object({
  cloud: z.string().min(1).max(32),
  region: z.string().min(1).max(64),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** When these prices were current (a date for bundled ones, the fetch time for live ones). */
  asOf: z.string(),
  compute: z.record(
    z.string(),
    z.object({
      onDemand: z.number().nonnegative(),
      spot: z.number().nonnegative().optional(),
      /** Billed by the hour up to this much a month (Hetzner): a month's running costs the lesser of the two. */
      monthly: z.number().nonnegative().optional(),
    }),
  ),
  diskGbMonthly: z.number().nonnegative(),
  snapshotGbMonthly: z.number().nonnegative().optional(),
  /**
   * What the sizes are, where the source says (a live sheet can list sizes newer than the bundled table): by
   * name, with CPUs, memory and architecture. Unset: the cloud's bundled table (`SKUS`).
   */
  skus: z.record(z.string(), z.object({ cpus: z.number().positive(), memoryGb: z.number().positive(), arch: z.enum(["amd64", "arm64"]) })).optional(),
  /** A public IPv4 address, billed while its server exists (Hetzner's primary IP): per hour, up to `addressMonthly`. */
  addressHourly: z.number().nonnegative().optional(),
  addressMonthly: z.number().nonnegative().optional(),
});
export type PriceSheet = z.infer<typeof PriceSheet>;

/** What a cloud sells: each size by name, with its CPUs, memory and architecture. */
export interface Sku {
  name: string;
  cpus: number;
  memoryGb: number;
  arch: "amd64" | "arm64";
}

/** Hours in a billing month, as the clouds count them. */
export const HOURS_PER_MONTH = 730;
