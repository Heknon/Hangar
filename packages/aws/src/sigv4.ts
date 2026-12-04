import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4, shared by everything that calls AWS or an S3-compatible store: the broker's snapshot
 * store and Cost Explorer, and the AWS provider. One signer, so one place to get it right.
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
}

export const sha256Hex = (data: string | Buffer | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding, as SigV4 wants it: everything but unreserved characters. */
export const awsEncode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  credentials: AwsCredentials;
  now: Date;
  /** The signing name of the service (`s3`, `ec2`, `sts`, `ce`); default `s3`. */
  service?: string;
}

/** The headers to send: the input's, plus host, x-amz-date, x-amz-content-sha256 and authorization. */
export function signRequest(input: SignInput): Record<string, string> {
  const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: input.url.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": input.payloadHash,
    ...(input.credentials.sessionToken ? { "x-amz-security-token": input.credentials.sessionToken } : {}),
  };
  const service = input.service ?? "s3";
  const signature = computeSignature(input, headers, amzDate, service);
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${date}/${input.region}/${service}/aws4_request, SignedHeaders=${signature.signedHeaders}, Signature=${signature.value}` };
}

function computeSignature(input: Pick<SignInput, "method" | "url" | "payloadHash" | "region" | "credentials">, headers: Record<string, string>, amzDate: string, service: string): { signedHeaders: string; value: string } {
  const date = amzDate.slice(0, 8);
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const path = input.url.pathname.split("/").map((segment) => awsEncode(decodeURIComponent(segment))).join("/") || "/";
  const query = [...input.url.searchParams]
    .map(([k, v]) => [awsEncode(k), awsEncode(v)] as const)
    .sort(([a, x], [b, y]) => (a === b ? x.localeCompare(y) : a.localeCompare(b)))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [input.method, path, query, canonicalHeaders, signedHeaders, input.payloadHash].join("\n");
  const scope = `${date}/${input.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, date), input.region), service), "aws4_request");
  return { signedHeaders, value: createHmac("sha256", key).update(toSign).digest("hex") };
}

/** What an Authorization header says: who signed, for which region and service, and which headers. */
export interface SignedBy {
  accessKeyId: string;
  date: string;
  region: string;
  service: string;
  signedHeaders: string[];
  signature: string;
}

export function parseAuthorization(header: string | undefined): SignedBy | undefined {
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(header ?? "");
  if (!match) return undefined;
  return { accessKeyId: match[1]!, date: match[2]!, region: match[3]!, service: match[4]!, signedHeaders: match[5]!.split(";"), signature: match[6]! };
}

/**
 * Whether a request was signed with `secretAccessKey` (for fakes of AWS, which check signatures the way AWS does):
 * the signature over its signed headers, body hash and URL is recomputed and compared.
 */
export function verifySignature(request: { method: string; url: URL; headers: Record<string, string | undefined>; body: string | Buffer }, secretAccessKey: string): boolean {
  const by = parseAuthorization(request.headers.authorization);
  const amzDate = request.headers["x-amz-date"];
  if (!by || !amzDate) return false;
  const signed: Record<string, string> = {};
  for (const name of by.signedHeaders) {
    const value = name === "host" ? request.url.host : request.headers[name];
    if (value === undefined) return false;
    signed[name] = value;
  }
  const payloadHash = request.headers["x-amz-content-sha256"] ?? sha256Hex(request.body);
  if (payloadHash !== "UNSIGNED-PAYLOAD" && payloadHash !== sha256Hex(request.body)) return false;
  const again = computeSignature({ method: request.method, url: request.url, payloadHash, region: by.region, credentials: { accessKeyId: by.accessKeyId, secretAccessKey } }, signed, amzDate, by.service);
  return again.value === by.signature;
}
