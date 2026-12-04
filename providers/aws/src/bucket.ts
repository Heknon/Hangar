import { createHash, randomBytes } from "node:crypto";
import { isAwsError, type AwsClient } from "@hangar/aws";
import { MANAGED_TAG } from "./permissions.ts";

/**
 * The snapshot bucket (next.md section 9, "AWS"): one the user names is checked by writing, reading and deleting a
 * test object; one Hangar makes gets S3 Block Public Access, default encryption (SSE-S3), a policy refusing
 * anything but TLS, and a lifecycle rule. The same settings are what the Terraform module and the CloudFormation
 * template make (setup.ts renders them from here).
 *
 * The lifecycle rule never expires a current object: named snapshots share the key space with automatic ones
 * (only the broker's database tells them apart), so retention is the broker's reaper's. The rule only clears what
 * nothing reads: unfinished multipart uploads after a day, and old versions where versioning was turned on.
 */
export const BUCKET_LIFECYCLE_DAYS = { abortMultipart: 1, noncurrent: 7 } as const;

export const bucketLifecycleXml = () =>
  `<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>hangar-cleanup</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>${BUCKET_LIFECYCLE_DAYS.abortMultipart}</DaysAfterInitiation></AbortIncompleteMultipartUpload><NoncurrentVersionExpiration><NoncurrentDays>${BUCKET_LIFECYCLE_DAYS.noncurrent}</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>`;

/** The TLS-only policy; `arn` is the bucket's ARN as the template writes it (a literal, or a reference). */
export const bucketPolicy = (arn: string) => ({
  Version: "2012-10-17",
  Statement: [{ Sid: "TlsOnly", Effect: "Deny", Principal: "*", Action: "s3:*", Resource: [arn, `${arn}/*`], Condition: { Bool: { "aws:SecureTransport": "false" } } }],
});

const PUBLIC_ACCESS_BLOCK = `<PublicAccessBlockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>`;
const TAGGING = `<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet><Tag><Key>${MANAGED_TAG}</Key><Value>true</Value></Tag></TagSet></Tagging>`;
const ENCRYPTION = `<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault><BucketKeyEnabled>true</BucketKeyEnabled></Rule></ServerSideEncryptionConfiguration>`;

/** S3 bucket names (the rules for general purpose buckets, without the dotted ones virtual-hosted TLS cannot serve). */
export const BUCKET_NAME = /^(?!xn--)(?!.*-s3alias$)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export interface BucketOptions {
  client: AwsClient;
  region: string;
  bucket: string;
  /** Path-style requests (a fake's or a VPC endpoint's base URL); otherwise virtual-hosted, as AWS prefers. */
  pathStyle: boolean;
}

/** The ARN partition a region is in. */
export const partitionOf = (region: string) => (region.startsWith("cn-") ? "aws-cn" : region.startsWith("us-gov-") ? "aws-us-gov" : "aws");

const md5 = (body: string) => createHash("md5").update(body).digest("base64");

function s3(options: BucketOptions) {
  const { client, bucket, region } = options;
  return (method: string, key: string, extra: { query?: Record<string, string>; body?: string; headers?: Record<string, string>; accept?: number[] } = {}) =>
    client.rest("s3", {
      method,
      path: options.pathStyle ? `/${bucket}/${key}` : `/${key}`,
      ...(options.pathStyle ? {} : { host: `${bucket}.s3.${region}.amazonaws.com` }),
      ...(extra.query ? { query: extra.query } : {}),
      ...(extra.body !== undefined ? { body: extra.body, headers: { "content-md5": md5(extra.body), ...extra.headers } } : extra.headers ? { headers: extra.headers } : {}),
      ...(extra.accept ? { accept: extra.accept } : {}),
    });
}

export type BucketCheck = { ok: true } | { ok: false; step: "write" | "read" | "delete" | "create"; reason: string };

const reasonOf = (error: unknown) => (isAwsError(error) ? `S3 answered ${error.code}` : "S3 could not be reached");

/** Writes, reads back and deletes a test object: what snapshots need of the bucket, and nothing more. */
export async function checkBucket(options: BucketOptions): Promise<BucketCheck> {
  const request = s3(options);
  const key = `hangar-check/${randomBytes(8).toString("hex")}`;
  const body = `hangar bucket check ${key}`;
  try {
    await request("PUT", key, { body });
  } catch (error) {
    return { ok: false, step: "write", reason: reasonOf(error) };
  }
  try {
    const read = await request("GET", key);
    if (read.body !== body) return { ok: false, step: "read", reason: "the object read back is not the one written" };
  } catch (error) {
    return { ok: false, step: "read", reason: reasonOf(error) };
  } finally {
    await request("DELETE", key).catch(() => undefined);
  }
  return { ok: true };
}

/**
 * Why Hangar may not configure a bucket the account already owns, or undefined when it may: only one tagged
 * hangar-managed=true (one Hangar made, by the setup or an earlier test, or one the user tagged to hand it
 * over). Configuring replaces the bucket's policy, encryption and lifecycle, which on someone's own bucket
 * would be a silent change. An empty one gets the same answer with the way to hand it over: tagging it is the
 * user's confirmation.
 */
async function ownedRefusal(request: ReturnType<typeof s3>): Promise<string | undefined> {
  try {
    const tags = await request("GET", "", { query: { tagging: "" } });
    if (new RegExp(`<Key>${MANAGED_TAG}</Key>\\s*<Value>true</Value>`).test(tags.body)) return undefined;
  } catch (error) {
    if (!isAwsError(error, "NoSuchTagSet")) return `reading its tags: ${reasonOf(error)}`;
  }
  let empty = false;
  try {
    empty = /<KeyCount>0<\/KeyCount>/.test((await request("GET", "", { query: { "list-type": "2", "max-keys": "1" } })).body);
  } catch {
    // Unknown: treated as not empty.
  }
  return empty
    ? `the account already has this bucket, empty and not tagged ${MANAGED_TAG}=true, so Hangar did not change its settings. To hand it to Hangar, tag it ${MANAGED_TAG}=true and test again; to use it as it is, uncheck Make the bucket`
    : `the account already has this bucket, with objects in it and not tagged ${MANAGED_TAG}=true, so Hangar did not replace its policy, encryption or lifecycle. Uncheck Make the bucket to use it as it is, or name a new bucket`;
}

/**
 * Makes the bucket with Hangar's settings and tags it hangar-managed=true. One the account already owns is
 * configured the same way only when it carries that tag (ownedRefusal).
 */
export async function createBucket(options: BucketOptions): Promise<BucketCheck> {
  const request = s3(options);
  const step = async (what: string, fn: () => Promise<unknown>): Promise<BucketCheck | undefined> => {
    try {
      await fn();
      return undefined;
    } catch (error) {
      return { ok: false, step: "create", reason: `${what}: ${reasonOf(error)}` };
    }
  };
  const location = options.region === "us-east-1" ? undefined : `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${options.region}</LocationConstraint></CreateBucketConfiguration>`;
  let made = true;
  try {
    await request("PUT", "", location ? { body: location } : {});
  } catch (error) {
    if (!isAwsError(error, "BucketAlreadyOwnedByYou")) return { ok: false, step: "create", reason: isAwsError(error, "BucketAlreadyExists") ? "the name is taken by another account" : reasonOf(error) };
    made = false;
  }
  if (made) {
    const failed = await step(`tagging it ${MANAGED_TAG}`, () => request("PUT", "", { query: { tagging: "" }, body: TAGGING }));
    if (failed) return failed;
  } else {
    const refusal = await ownedRefusal(request);
    if (refusal) return { ok: false, step: "create", reason: refusal };
  }
  const arn = `arn:${partitionOf(options.region)}:s3:::${options.bucket}`;
  for (const [what, query, body] of [
    ["blocking public access", "publicAccessBlock", PUBLIC_ACCESS_BLOCK],
    ["default encryption", "encryption", ENCRYPTION],
    ["the TLS-only policy", "policy", JSON.stringify(bucketPolicy(arn))],
    ["the lifecycle rule", "lifecycle", bucketLifecycleXml()],
  ] as const) {
    const failed = await step(what, () => request("PUT", "", { query: { [query]: "" }, body }));
    if (failed) return failed;
  }
  return checkBucket(options);
}
