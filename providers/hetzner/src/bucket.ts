import { createHash } from "node:crypto";
import { awsClient, isAwsError, type Transport } from "@hangar/aws";
import { bucketLifecycleXml, type BucketCheck, checkBucket } from "@hangar/provider-aws";

/**
 * The snapshot bucket: Hetzner Object Storage (S3-compatible, `https://<location>.your-objectstorage.com`, with
 * the project's own S3 keys) or any S3-compatible store. Snapshots go through the broker's S3 adapter; here the
 * connection test checks the bucket (write, read, delete a test object, as for AWS) and makes it in one click.
 *
 * Assumptions (Hetzner's Object Storage docs): buckets are private unless a policy says otherwise; path-style
 * requests work; the location is the bucket's LocationConstraint; lifecycle rules are supported.
 */

export const OBJECT_STORAGE_LOCATIONS = ["fsn1", "nbg1", "hel1"] as const;

/** Hetzner Object Storage's endpoint in a location (Object Storage is in the EU locations only). */
export const objectStorageEndpoint = (location: string) => `https://${(OBJECT_STORAGE_LOCATIONS as readonly string[]).includes(location) ? location : "fsn1"}.your-objectstorage.com`;

export interface HetznerBucketOptions {
  endpoint: string;
  /** The S3 signing region: the location for Hetzner's (`fsn1`). */
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  transport?: Transport;
}

const clientOf = (options: HetznerBucketOptions) =>
  awsClient({ region: options.region, credentials: () => ({ accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey }), endpoints: { s3: options.endpoint }, ...(options.transport ? { transport: options.transport } : {}), backoffMs: [] });

export const checkHetznerBucket = (options: HetznerBucketOptions): Promise<BucketCheck> => checkBucket({ client: clientOf(options), region: options.region, bucket: options.bucket, pathStyle: true });

/**
 * Makes the bucket (private, the default) with Hangar's lifecycle rule, then checks it. One the project already
 * owns is used as it is: its settings are not changed.
 */
export async function createHetznerBucket(options: HetznerBucketOptions): Promise<BucketCheck> {
  const client = clientOf(options);
  // S3 requires Content-MD5 on lifecycle writes.
  const request = (method: string, query?: Record<string, string>, body?: string) =>
    client.rest("s3", { method, path: `/${options.bucket}/`, ...(query ? { query } : {}), ...(body !== undefined ? { body, headers: { "content-md5": createHash("md5").update(body).digest("base64") } } : {}) });
  let made = true;
  try {
    await request("PUT", undefined, `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${options.region}</LocationConstraint></CreateBucketConfiguration>`);
  } catch (error) {
    if (!isAwsError(error, "BucketAlreadyOwnedByYou")) return { ok: false, step: "create", reason: isAwsError(error, "BucketAlreadyExists") ? "the name is taken by someone else" : isAwsError(error) ? `the store answered ${error.code}` : "the store could not be reached" };
    made = false;
  }
  if (made) {
    try {
      await request("PUT", { lifecycle: "" }, bucketLifecycleXml());
    } catch (error) {
      return { ok: false, step: "create", reason: `the lifecycle rule: ${isAwsError(error) ? `the store answered ${error.code}` : "the store could not be reached"}` };
    }
  }
  return checkHetznerBucket(options);
}
