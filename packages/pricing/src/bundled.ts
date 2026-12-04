import type { PriceSheet, Sku } from "./sheet.ts";

/**
 * The prices shipped with this release (next.md section 10, `bundled`): sample prices, labelled as such with
 * their date wherever they are shown. They are used when no live source answers (an air-gapped broker, or one
 * whose provider has no live pricing yet) and by the public calculator. Only AWS is here, the one cloud built
 * (phase 6b); a cloud added later adds its own table.
 *
 * AWS: Linux on-demand list prices in us-east-1 for each size; other regions are those scaled by the region's
 * usual premium, spot is shown at a typical 65% discount, gp3 disk and S3 Standard per GB-month per region.
 * Real bills differ (savings plans, spot's hourly price, taxes): an estimate says so.
 */
export const BUNDLED_AS_OF = "2026-11-01";
export const BUNDLED_LABEL = `sample prices as of ${BUNDLED_AS_OF}`;

export const AWS_SKUS: readonly (Sku & { usEast1: number })[] = [
  { name: "t3.medium", cpus: 2, memoryGb: 4, arch: "amd64", usEast1: 0.0416 },
  { name: "t3.large", cpus: 2, memoryGb: 8, arch: "amd64", usEast1: 0.0832 },
  { name: "t3.xlarge", cpus: 4, memoryGb: 16, arch: "amd64", usEast1: 0.1664 },
  { name: "t3.2xlarge", cpus: 8, memoryGb: 32, arch: "amd64", usEast1: 0.3328 },
  { name: "c7i.large", cpus: 2, memoryGb: 4, arch: "amd64", usEast1: 0.0893 },
  { name: "c7i.xlarge", cpus: 4, memoryGb: 8, arch: "amd64", usEast1: 0.1785 },
  { name: "c7i.2xlarge", cpus: 8, memoryGb: 16, arch: "amd64", usEast1: 0.357 },
  { name: "c7i.4xlarge", cpus: 16, memoryGb: 32, arch: "amd64", usEast1: 0.714 },
  { name: "c6i.large", cpus: 2, memoryGb: 4, arch: "amd64", usEast1: 0.085 },
  { name: "c6i.xlarge", cpus: 4, memoryGb: 8, arch: "amd64", usEast1: 0.17 },
  { name: "c6i.2xlarge", cpus: 8, memoryGb: 16, arch: "amd64", usEast1: 0.34 },
  { name: "c6i.4xlarge", cpus: 16, memoryGb: 32, arch: "amd64", usEast1: 0.68 },
  { name: "m7i.large", cpus: 2, memoryGb: 8, arch: "amd64", usEast1: 0.1008 },
  { name: "m7i.xlarge", cpus: 4, memoryGb: 16, arch: "amd64", usEast1: 0.2016 },
  { name: "m7i.2xlarge", cpus: 8, memoryGb: 32, arch: "amd64", usEast1: 0.4032 },
  { name: "m7i.4xlarge", cpus: 16, memoryGb: 64, arch: "amd64", usEast1: 0.8064 },
  { name: "r7i.large", cpus: 2, memoryGb: 16, arch: "amd64", usEast1: 0.1323 },
  { name: "r7i.xlarge", cpus: 4, memoryGb: 32, arch: "amd64", usEast1: 0.2646 },
  { name: "r7i.2xlarge", cpus: 8, memoryGb: 64, arch: "amd64", usEast1: 0.5292 },
  { name: "t4g.medium", cpus: 2, memoryGb: 4, arch: "arm64", usEast1: 0.0336 },
  { name: "t4g.large", cpus: 2, memoryGb: 8, arch: "arm64", usEast1: 0.0672 },
  { name: "t4g.xlarge", cpus: 4, memoryGb: 16, arch: "arm64", usEast1: 0.1344 },
  { name: "c7g.large", cpus: 2, memoryGb: 4, arch: "arm64", usEast1: 0.0725 },
  { name: "c7g.xlarge", cpus: 4, memoryGb: 8, arch: "arm64", usEast1: 0.145 },
  { name: "c7g.2xlarge", cpus: 8, memoryGb: 16, arch: "arm64", usEast1: 0.29 },
  { name: "m7g.large", cpus: 2, memoryGb: 8, arch: "arm64", usEast1: 0.0816 },
  { name: "m7g.xlarge", cpus: 4, memoryGb: 16, arch: "arm64", usEast1: 0.1632 },
  { name: "m7g.2xlarge", cpus: 8, memoryGb: 32, arch: "arm64", usEast1: 0.3264 },
  { name: "m7g.4xlarge", cpus: 16, memoryGb: 64, arch: "arm64", usEast1: 0.6528 },
];

const AWS_REGIONS: Record<string, { premium: number; diskGbMonthly: number; snapshotGbMonthly: number }> = {
  "us-east-1": { premium: 1, diskGbMonthly: 0.08, snapshotGbMonthly: 0.023 },
  "us-west-2": { premium: 1, diskGbMonthly: 0.08, snapshotGbMonthly: 0.023 },
  "eu-west-1": { premium: 1.115, diskGbMonthly: 0.088, snapshotGbMonthly: 0.023 },
  "eu-central-1": { premium: 1.15, diskGbMonthly: 0.0952, snapshotGbMonthly: 0.0245 },
  "ap-southeast-1": { premium: 1.25, diskGbMonthly: 0.096, snapshotGbMonthly: 0.025 },
};

/** A typical spot discount, for the sample spot price. */
const SPOT_SHARE = 0.35;

const round = (value: number) => Math.round(value * 1e4) / 1e4;

/** Every bundled sheet, by cloud and region. */
export const BUNDLED: readonly PriceSheet[] = Object.entries(AWS_REGIONS).map(([region, r]) => ({
  cloud: "aws",
  region,
  currency: "USD",
  asOf: BUNDLED_AS_OF,
  compute: Object.fromEntries(AWS_SKUS.map((sku) => [sku.name, { onDemand: round(sku.usEast1 * r.premium), spot: round(sku.usEast1 * r.premium * SPOT_SHARE) }])),
  diskGbMonthly: r.diskGbMonthly,
  snapshotGbMonthly: r.snapshotGbMonthly,
}));

export function bundledSheet(cloud: string, region: string): PriceSheet | undefined {
  return BUNDLED.find((sheet) => sheet.cloud === cloud && sheet.region === region);
}

/** What each cloud sells. */
export const SKUS: Record<string, readonly Sku[]> = { aws: AWS_SKUS };

/**
 * A portable region (`eu`, `us-west`) in a cloud's own words, for pricing. A provider's own region name passes
 * through. The provider that places environments (phase 6b for AWS) decides where they run; this only says
 * which price list to read.
 */
const PORTABLE: Record<string, Record<string, string>> = {
  aws: { eu: "eu-central-1", "eu-de": "eu-central-1", "eu-ie": "eu-west-1", us: "us-east-1", "us-east": "us-east-1", "us-west": "us-west-2", asia: "ap-southeast-1", "asia-sg": "ap-southeast-1" },
};

export function cloudRegion(cloud: string, region: string | undefined, fallback: string): string {
  if (!region) return fallback;
  return PORTABLE[cloud]?.[region] ?? region;
}
