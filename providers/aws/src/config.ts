import { z } from "zod";
import { Capacity, HangarError, Region } from "@hangar/protocol";

/**
 * An AWS region in Hangar's portable words (next.md section 9, "Placement"): what a spec's `region: eu-de` means
 * here. A region not listed is offered by its own name only.
 */
export const PORTABLE_REGIONS: Record<string, string> = {
  "eu-central-1": "eu-de",
  "eu-central-2": "eu-ch",
  "eu-west-1": "eu-ie",
  "eu-west-2": "eu-gb",
  "eu-west-3": "eu-fr",
  "eu-north-1": "eu-se",
  "eu-south-1": "eu-it",
  "us-east-1": "us-east",
  "us-east-2": "us-oh",
  "us-west-1": "us-ca",
  "us-west-2": "us-west",
  "ap-southeast-1": "asia-sg",
  "ap-northeast-1": "asia-jp",
  "ap-south-1": "asia-in",
};

/**
 * Why the provider refuses a region, or undefined for one in AWS's commercial partition. China, GovCloud and the
 * isolated regions are other partitions: other accounts, endpoints (amazonaws.com.cn and more), ARNs and image
 * owners, none of which this provider was built or tested against.
 */
export function unsupportedPartition(region: string): string | undefined {
  const name = region.startsWith("cn-") ? "AWS China (aws-cn)" : region.startsWith("us-gov-") ? "AWS GovCloud (aws-us-gov)" : /^[a-z]{2}-iso/.test(region) ? "an isolated AWS partition" : undefined;
  return name && `${region} is in ${name}, which Hangar does not support: its accounts, endpoints and ARNs are separate from AWS's commercial regions. Use a commercial region, like eu-central-1`;
}

export const AwsConfig = z.strictObject({
  /** The AWS region every environment of this provider runs in (one provider, one region), in the aws partition. */
  region: z
    .string()
    .regex(/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/)
    .superRefine((region, ctx) => {
      const why = unsupportedPartition(region);
      if (why) ctx.addIssue({ code: "custom", message: why });
    }),
  /** The role to assume for every call; unset, the base credentials are used as they are (a test, or an instance role). */
  roleArn: z.string().optional(),
  externalId: z.string().optional(),
  /** The instance profile the instances get, so their SSM agent can register. */
  instanceProfile: z.string().min(1),
  subnetIds: z.array(z.string()).default([]),
  securityGroupIds: z.array(z.string()).default([]),
  /** What a spec that names no capacity gets. */
  capacity: Capacity.default("on-demand"),
  /** Which address `connect` gives: the instance's public one or its private one. */
  address: z.enum(["public", "private"]).default("public"),
  /** An AMI id; unset, the current Ubuntu 24.04 AMI from AWS's public SSM parameter for the architecture. */
  imageId: z.string().optional(),
  /** Prefix for the Parameter Store path and the docker names on the instances, so providers can share an account. */
  namePrefix: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/).default("hangar"),
  /** The bundle image the instance's container engine pulls (the docker provider's bundleImage). */
  bundleImage: z.string().optional(),
  /** A bundle directory on the instance instead (tests, or an AMI that carries one). */
  bundleDir: z.string().optional(),
  /** The data volume's size when the spec asks for none. */
  diskGb: z.number().int().min(8).max(16_384).default(20),
  /**
   * Environment networks (next.md section 19): the name of the private network the instances share (a VPC), so
   * two environments here dial each other's control runtime at the instance's private address. Unset: relayed.
   */
  directNetwork: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/).optional(),
  /** Service endpoints instead of AWS's (a fake's in tests, or VPC endpoints): `{ ec2: "http://127.0.0.1:4566" }`. */
  endpoints: z.record(z.string(), z.string()).default({}),
  /** How often a wait polls AWS. */
  pollMs: z.number().int().positive().default(5000),
  /** How long an instance may take to boot and register with SSM before its create fails. */
  bootTimeoutMs: z.number().int().positive().default(10 * 60_000),
  /** How long one SSM command may run. */
  commandTimeoutMs: z.number().int().positive().default(15 * 60_000),
  /** How long delete waits for a volume to detach before it leaves the rest to the reaper. */
  detachTimeoutMs: z.number().int().positive().default(3 * 60_000),
});
export type AwsConfig = z.output<typeof AwsConfig>;
export type AwsConfigInput = z.input<typeof AwsConfig>;

export function parseConfig(input: unknown): AwsConfig {
  const parsed = AwsConfig.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HangarError("invalid_spec", `aws provider config: ${issue.path.join(".")}: ${issue.message}`);
  }
  if (!parsed.data.bundleImage && !parsed.data.bundleDir) throw new HangarError("invalid_spec", "aws provider config: set bundleImage (or bundleDir)");
  if (parsed.data.bundleImage && parsed.data.bundleDir) throw new HangarError("invalid_spec", "aws provider config: set bundleImage or bundleDir, not both");
  return parsed.data;
}

/** The regions a spec may ask for here: the portable name first (`eu-de`, which also meets `eu`), then AWS's own. */
export function offeredRegions(region: string): string[] {
  const portable = PORTABLE_REGIONS[region];
  return [...(portable ? [portable] : []), region].filter((r) => Region.safeParse(r).success);
}
