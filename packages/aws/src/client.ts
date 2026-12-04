import { type AwsCredentials, awsEncode, sha256Hex, signRequest } from "./sigv4.ts";
import { parseXml, text, type XmlNode } from "./xml.ts";

/**
 * A small AWS client: the three wire protocols Hangar needs (query for EC2, STS and IAM; JSON for SSM, Pricing,
 * Service Quotas and Cost Explorer; REST for S3), SigV4 on every call, retries on throttling and AWS's own
 * outages, and a transport the caller chooses. The broker hands it one that goes through its outbound guard
 * (outbound.ts: resolved, checked and pinned, like billed.ts); tests hand it the fake's loopback address.
 */

export interface TransportRequest {
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
}
export type Transport = (url: URL, request: TransportRequest) => Promise<{ status: number; body: string; headers?: Record<string, string> }>;

/** The plain transport: `fetch`, no redirects. Callers that reach addresses others choose pass their own. */
export const fetchTransport: Transport = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body !== undefined ? { body: typeof request.body === "string" ? request.body : new Uint8Array(request.body) } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(request.timeoutMs),
  });
  return { status: response.status, body: await response.text(), headers: Object.fromEntries(response.headers) };
};

/** An error AWS answered: its code (`InvalidInstanceID.NotFound`, `ThrottlingException`) and HTTP status. */
export class AwsError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  constructor(code: string, status: number, message: string, retryable: boolean) {
    super(message);
    this.name = "AwsError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/** Throttling and AWS's own outages: answers that mean "try again later". */
const RETRYABLE = new Set([
  "Throttling",
  "ThrottlingException",
  "RequestLimitExceeded",
  "TooManyRequestsException",
  "LimitExceededException",
  "RequestThrottled",
  "RequestThrottledException",
  "SlowDown",
  "ServiceUnavailable",
  "InternalError",
  "InternalFailure",
  "Unavailable",
]);

/**
 * Services whose endpoint lives in one region whatever the client's: IAM and Cost Explorer sign for us-east-1,
 * and the Price List API answers in us-east-1 (it also has ap-south-1 and eu-central-1; us-east-1 is used).
 */
const GLOBAL: Record<string, { region: string; host: string }> = {
  iam: { region: "us-east-1", host: "iam.amazonaws.com" },
  ce: { region: "us-east-1", host: "ce.us-east-1.amazonaws.com" },
  pricing: { region: "us-east-1", host: "api.pricing.us-east-1.amazonaws.com" },
};

/** The JSON target prefix each JSON-protocol service expects in `x-amz-target`. */
const JSON_TARGETS: Record<string, { prefix: string; version: string }> = {
  ssm: { prefix: "AmazonSSM", version: "1.1" },
  pricing: { prefix: "AWSPriceListService", version: "1.1" },
  servicequotas: { prefix: "ServiceQuotasV20190624", version: "1.1" },
  ce: { prefix: "AWSInsightsIndexService", version: "1.1" },
  kms: { prefix: "TrentService", version: "1.1" },
};

/** API versions of the query-protocol services. */
const QUERY_VERSIONS: Record<string, string> = { ec2: "2016-11-15", sts: "2011-06-15", iam: "2010-05-08" };

export interface AwsClientOptions {
  region: string;
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  /** Per-service base URLs (a fake's, or a VPC endpoint); every other service uses AWS's public endpoint. */
  endpoints?: Record<string, string>;
  /** The region a service's requests are signed for, where it is not the client's (the Price List API in ap-south-1). */
  signingRegions?: Record<string, string>;
  transport?: Transport;
  timeoutMs?: number;
  now?: () => number;
  /** Waits between attempts of a throttled or failed call: 0.3 s, 1 s, 3 s by default. */
  backoffMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}

export interface AwsClient {
  readonly region: string;
  /** The URL a service is reached at (for S3, the bucket goes in the path or host by the caller). */
  endpoint(service: string): URL;
  /**
   * A query-protocol action (EC2, STS, IAM): the parsed XML answer. `unsigned`: sent without SigV4, for the one
   * action that takes none (STS AssumeRoleWithWebIdentity, whose token is the proof).
   */
  query(service: string, action: string, params?: Record<string, string | number | boolean | undefined>, options?: { unsigned?: boolean; once?: boolean }): Promise<XmlNode>;
  /**
   * A JSON-protocol action (SSM, Pricing, Service Quotas, Cost Explorer). `once` (here and on `query`): sent once,
   * never retried, for an action that is not idempotent and carries no token (SSM SendCommand, EC2 CreateSnapshot):
   * a lost answer is the caller's to look into, not to repeat.
   */
  json<T = Record<string, unknown>>(service: string, action: string, payload?: unknown, options?: { once?: boolean }): Promise<T>;
  /** A REST call (S3): status and body; 4xx and 5xx other than the ones `accept` lists become AwsError. */
  rest(service: string, request: { method: string; path: string; query?: Record<string, string>; headers?: Record<string, string>; body?: string | Buffer; host?: string; accept?: number[] }): Promise<{ status: number; body: string; headers: Record<string, string> }>;
}

export function awsClient(options: AwsClientOptions): AwsClient {
  const transport = options.transport ?? fetchTransport;
  const backoff = options.backoffMs ?? [300, 1000, 3000];
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const signingRegion = (service: string) => options.signingRegions?.[service] ?? GLOBAL[service]?.region ?? options.region;
  const endpoint = (service: string): URL => {
    const configured = options.endpoints?.[service];
    if (configured) return new URL(configured.endsWith("/") ? configured : `${configured}/`);
    const global = GLOBAL[service];
    if (global) return new URL(`https://${global.host}/`);
    return new URL(`https://${service}.${options.region}.amazonaws.com/`);
  };

  const send = async (service: string, url: URL, method: string, headers: Record<string, string>, body: string | Buffer | undefined, unsigned = false, once = false) => {
    const tries = once ? 0 : backoff.length;
    for (let attempt = 0; ; attempt++) {
      const signed = unsigned ? { ...headers, host: url.host } : signRequest({ method, url, headers, payloadHash: sha256Hex(body ?? ""), region: signingRegion(service), credentials: await options.credentials(), now: new Date(now()), service });
      let answer: { status: number; body: string; headers?: Record<string, string> };
      try {
        answer = await transport(url, { method, headers: signed, ...(body !== undefined ? { body } : {}), timeoutMs: options.timeoutMs ?? 30_000 });
      } catch (error) {
        if (attempt < tries) {
          await sleep(backoff[attempt]!);
          continue;
        }
        // The transport's reason in its own words (the outbound guard's are the broker's); never the URL's query.
        throw new AwsError("NetworkError", 0, `${service} could not be reached: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      if (answer.status < 400) return { status: answer.status, body: answer.body, headers: answer.headers ?? {} };
      const error = errorOf(service, answer.status, answer.body);
      if (error.retryable && attempt < tries) {
        await sleep(backoff[attempt]!);
        continue;
      }
      return error;
    }
  };

  return {
    region: options.region,
    endpoint,
    async query(service, action, params = {}, queryOptions = {}) {
      const form = new URLSearchParams({ Action: action, Version: QUERY_VERSIONS[service] ?? "" });
      for (const [key, value] of Object.entries(params)) if (value !== undefined) form.set(key, String(value));
      const body = [...form].map(([k, v]) => `${awsEncode(k)}=${awsEncode(v)}`).join("&");
      const answer = await send(service, endpoint(service), "POST", { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body, queryOptions.unsigned, queryOptions.once);
      if (answer instanceof AwsError) throw answer;
      return parseXml(answer.body);
    },
    async json<T>(service: string, action: string, payload: unknown = {}, jsonOptions: { once?: boolean } = {}) {
      const target = JSON_TARGETS[service];
      if (!target) throw new Error(`no JSON target for ${service}`);
      const answer = await send(service, endpoint(service), "POST", { "content-type": `application/x-amz-json-${target.version}`, "x-amz-target": `${target.prefix}.${action}` }, JSON.stringify(payload), false, jsonOptions.once);
      if (answer instanceof AwsError) throw answer;
      return (answer.body ? JSON.parse(answer.body) : {}) as T;
    },
    async rest(service, request) {
      const base = endpoint(service);
      const url = new URL(base);
      if (request.host) url.host = request.host;
      url.pathname = `${base.pathname.replace(/\/$/, "")}${request.path.split("/").map((s) => awsEncode(decodeURIComponent(s))).join("/")}`;
      for (const [k, v] of Object.entries(request.query ?? {})) url.searchParams.set(k, v);
      const answer = await send(service, url, request.method, request.headers ?? {}, request.body);
      if (answer instanceof AwsError) {
        if (request.accept?.includes(answer.status)) return { status: answer.status, body: "", headers: {} };
        throw answer;
      }
      return answer;
    },
  };
}

/**
 * AWS's error in Hangar's words: the code and status, never AWS's message text (it can quote the request, an ARN
 * or an account id, and these errors reach logs).
 */
function errorOf(service: string, status: number, body: string): AwsError {
  let code = "Unknown";
  try {
    if (body.trimStart().startsWith("<")) {
      const xml = parseXml(body);
      code = text(xml, "Errors.Error.Code") ?? text(xml, "Error.Code") ?? text(xml, "Code") ?? code;
    } else if (body) {
      const parsed = JSON.parse(body) as { __type?: string; code?: string };
      code = (parsed.__type ?? parsed.code ?? code).replace(/^.*#/, "");
    }
  } catch {
    // An answer that is neither: the status says enough.
  }
  const retryable = status >= 500 || status === 429 || RETRYABLE.has(code);
  return new AwsError(code, status, `${service} answered ${status} (${code})`, retryable);
}

export const isAwsError = (error: unknown, ...codes: string[]): error is AwsError => error instanceof AwsError && (codes.length === 0 || codes.includes(error.code));

/** EC2's numbered list parameters: `prefix.1`, `prefix.2`, ... */
export function numbered(prefix: string, values: readonly string[]): Record<string, string> {
  return Object.fromEntries(values.map((value, i) => [`${prefix}.${i + 1}`, value]));
}

/** EC2's filters: `Filter.N.Name` and `Filter.N.Value.M`. */
export function filters(byName: Record<string, readonly string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  Object.entries(byName).forEach(([name, values], i) => {
    out[`Filter.${i + 1}.Name`] = name;
    values.forEach((value, j) => (out[`Filter.${i + 1}.Value.${j + 1}`] = value));
  });
  return out;
}

/** EC2's TagSpecification for resources created with tags (tag-on-create). */
export function tagSpecifications(resourceTypes: readonly string[], tags: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  resourceTypes.forEach((type, i) => {
    out[`TagSpecification.${i + 1}.ResourceType`] = type;
    Object.entries(tags).forEach(([key, value], j) => {
      out[`TagSpecification.${i + 1}.Tag.${j + 1}.Key`] = key;
      out[`TagSpecification.${i + 1}.Tag.${j + 1}.Value`] = value;
    });
  });
  return out;
}
