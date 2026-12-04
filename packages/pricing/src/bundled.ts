import type { PriceSheet, Sku } from "./sheet.ts";

/**
 * The prices shipped with this release (next.md section 10, `bundled`): sample prices, labelled as such with
 * their date wherever they are shown. They are used when no live source answers (an air-gapped broker, or one
 * whose provider has no live pricing yet) and by the public calculator. Each cloud built has its table: AWS
 * (phase 6b) and Hetzner Cloud (phase 6c).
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

/**
 * Hetzner Cloud (phase 6c): list prices in euros, without VAT, per location. Hetzner bills a server by the hour
 * up to its monthly price, so each size carries both. The shared Intel (cx) and Arm (cax) sizes are sold in the
 * EU locations only; shared AMD (cpx) and dedicated AMD (ccx) everywhere, dearer outside Germany and Finland.
 * Volumes per GB-month, the primary IPv4 address per hour (up to a monthly price), and Object Storage (the
 * snapshot bucket) per GB-month.
 */
export const HETZNER_SKUS: readonly (Sku & { hourly: number; monthly: number; eu: boolean })[] = [
  { name: "cx22", cpus: 2, memoryGb: 4, arch: "amd64", hourly: 0.006, monthly: 3.79, eu: true },
  { name: "cx32", cpus: 4, memoryGb: 8, arch: "amd64", hourly: 0.0109, monthly: 6.8, eu: true },
  { name: "cx42", cpus: 8, memoryGb: 16, arch: "amd64", hourly: 0.0263, monthly: 16.4, eu: true },
  { name: "cx52", cpus: 16, memoryGb: 32, arch: "amd64", hourly: 0.0519, monthly: 32.4, eu: true },
  { name: "cpx11", cpus: 2, memoryGb: 2, arch: "amd64", hourly: 0.007, monthly: 4.35, eu: false },
  { name: "cpx21", cpus: 3, memoryGb: 4, arch: "amd64", hourly: 0.0121, monthly: 7.55, eu: false },
  { name: "cpx31", cpus: 4, memoryGb: 8, arch: "amd64", hourly: 0.0218, monthly: 13.6, eu: false },
  { name: "cpx41", cpus: 8, memoryGb: 16, arch: "amd64", hourly: 0.0403, monthly: 25.15, eu: false },
  { name: "cpx51", cpus: 16, memoryGb: 32, arch: "amd64", hourly: 0.0879, monthly: 54.9, eu: false },
  { name: "cax11", cpus: 2, memoryGb: 4, arch: "arm64", hourly: 0.006, monthly: 3.79, eu: true },
  { name: "cax21", cpus: 4, memoryGb: 8, arch: "arm64", hourly: 0.0104, monthly: 6.49, eu: true },
  { name: "cax31", cpus: 8, memoryGb: 16, arch: "arm64", hourly: 0.02, monthly: 12.49, eu: true },
  { name: "cax41", cpus: 16, memoryGb: 32, arch: "arm64", hourly: 0.0392, monthly: 24.49, eu: true },
  { name: "ccx13", cpus: 2, memoryGb: 8, arch: "amd64", hourly: 0.02, monthly: 12.49, eu: false },
  { name: "ccx23", cpus: 4, memoryGb: 16, arch: "amd64", hourly: 0.0392, monthly: 24.49, eu: false },
  { name: "ccx33", cpus: 8, memoryGb: 32, arch: "amd64", hourly: 0.0777, monthly: 48.49, eu: false },
  { name: "ccx43", cpus: 16, memoryGb: 64, arch: "amd64", hourly: 0.1546, monthly: 96.49, eu: false },
  { name: "ccx53", cpus: 32, memoryGb: 128, arch: "amd64", hourly: 0.3085, monthly: 192.49, eu: false },
  { name: "ccx63", cpus: 48, memoryGb: 192, arch: "amd64", hourly: 0.4623, monthly: 288.49, eu: false },
];

/** Hetzner's locations: whether it is in the EU (every size sold) and its premium over Germany for the others. */
const HETZNER_LOCATIONS: Record<string, { eu: boolean; premium: number }> = {
  fsn1: { eu: true, premium: 1 },
  nbg1: { eu: true, premium: 1 },
  hel1: { eu: true, premium: 1 },
  ash: { eu: false, premium: 1.2 },
  hil: { eu: false, premium: 1.2 },
  sin: { eu: false, premium: 1.4 },
};
const HETZNER_EXTRAS = { volumeGbMonthly: 0.044, objectStorageGbMonthly: 0.0049, ipv4Hourly: 0.0008, ipv4Monthly: 0.5 };

/** Every bundled sheet, by cloud and region. */
export const BUNDLED: readonly PriceSheet[] = [
  ...Object.entries(AWS_REGIONS).map(([region, r]) => ({
    cloud: "aws",
    region,
    currency: "USD",
    asOf: BUNDLED_AS_OF,
    compute: Object.fromEntries(AWS_SKUS.map((sku) => [sku.name, { onDemand: round(sku.usEast1 * r.premium), spot: round(sku.usEast1 * r.premium * SPOT_SHARE) }])),
    diskGbMonthly: r.diskGbMonthly,
    snapshotGbMonthly: r.snapshotGbMonthly,
  })),
  ...Object.entries(HETZNER_LOCATIONS).map(([location, l]) => ({
    cloud: "hetzner",
    region: location,
    currency: "EUR",
    asOf: BUNDLED_AS_OF,
    compute: Object.fromEntries(
      HETZNER_SKUS.filter((sku) => l.eu || !sku.eu).map((sku) => [sku.name, { onDemand: round(sku.hourly * l.premium), monthly: Math.round(sku.monthly * l.premium * 100) / 100 }]),
    ),
    diskGbMonthly: HETZNER_EXTRAS.volumeGbMonthly,
    snapshotGbMonthly: HETZNER_EXTRAS.objectStorageGbMonthly,
    addressHourly: HETZNER_EXTRAS.ipv4Hourly,
    addressMonthly: HETZNER_EXTRAS.ipv4Monthly,
  })),
];

export function bundledSheet(cloud: string, region: string): PriceSheet | undefined {
  return BUNDLED.find((sheet) => sheet.cloud === cloud && sheet.region === region);
}

/** What each cloud sells. */
export const SKUS: Record<string, readonly Sku[]> = { aws: AWS_SKUS, hetzner: HETZNER_SKUS };

/**
 * A portable region (`eu`, `us-west`) in a cloud's own words, for pricing. A provider's own region name passes
 * through. The provider that places environments decides where they run; this only says which price list to read.
 */
const PORTABLE: Record<string, Record<string, string>> = {
  aws: { eu: "eu-central-1", "eu-de": "eu-central-1", "eu-ie": "eu-west-1", us: "us-east-1", "us-east": "us-east-1", "us-west": "us-west-2", asia: "ap-southeast-1", "asia-sg": "ap-southeast-1" },
  hetzner: { eu: "fsn1", "eu-de": "fsn1", "eu-fi": "hel1", us: "ash", "us-east": "ash", "us-west": "hil", asia: "sin", "asia-sg": "sin" },
};

export function cloudRegion(cloud: string, region: string | undefined, fallback: string): string {
  if (!region) return fallback;
  return PORTABLE[cloud]?.[region] ?? region;
}
