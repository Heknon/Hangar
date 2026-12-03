import { createHash, createHmac } from "node:crypto";
import { accessSync, constants, createReadStream, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { HangarError } from "@hangar/protocol";
import { OutboundRefused } from "./outbound.ts";

/** An archive as it is read: `size` when the store knows it up front. */
export interface ArchiveStream {
  body: Readable;
  size?: number;
}

/** Where snapshot archives live. Keys look like `<owner-hash>/<envId>/<snapshotId>.tar.gz`. */
export interface SnapshotStore {
  readonly kind: string;
  put(key: string, body: Buffer): Promise<void>;
  /** Undefined when the object is gone. */
  get(key: string): Promise<Buffer | undefined>;
  /**
   * The object as it is read, so a restore holds a chunk of it at a time rather than all of it (review 6a N9);
   * undefined when it is gone. A store without it is read whole, with get().
   */
  open?(key: string): Promise<ArchiveStream | undefined>;
  delete(key: string): Promise<void>;
  /** Writes the probe object /readyz reads, once at startup. */
  prepare(): Promise<void>;
  /** Throws unless the store answers a read within `timeoutMs` (GET /readyz). Never writes. */
  check(timeoutMs: number): Promise<void>;
}

/** The object written once at startup and read by every /readyz. */
const PROBE_KEY = ".readyz";

const checkKey = (key: string) => {
  if (!/^[A-Za-z0-9._/-]+$/.test(key) || normalize(key) !== key || key.startsWith("/") || key.split("/").includes("..")) {
    throw new HangarError("internal", `invalid snapshot key ${key}`);
  }
};

export function filesystemStore(dir: string): SnapshotStore {
  const path = (key: string) => (checkKey(key), join(dir, key));
  return {
    kind: "filesystem",
    async put(key, body) {
      const target = path(key);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      const tmp = `${target}.tmp-${process.pid}`;
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, target);
    },
    async get(key) {
      try {
        return readFileSync(path(key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async open(key) {
      let fd: number;
      try {
        fd = openSync(path(key), "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      return { size: fstatSync(fd).size, body: createReadStream("", { fd }) };
    },
    async delete(key) {
      rmSync(path(key), { force: true });
    },
    async prepare() {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    },
    async check() {
      accessSync(dir, constants.R_OK | constants.W_OK);
    },
  };
}

// ---- S3 (AWS Signature Version 4), for AWS and S3-compatible stores such as MinIO or Ceph RGW ----

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
}

const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding, as SigV4 wants it: everything but unreserved characters. */
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  credentials: S3Credentials;
  now: Date;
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
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]!.replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const path = input.url.pathname.split("/").map((segment) => encode(decodeURIComponent(segment))).join("/") || "/";
  const query = [...input.url.searchParams]
    .map(([k, v]) => [encode(k), encode(v)] as const)
    .sort(([a, x], [b, y]) => (a === b ? x.localeCompare(y) : a.localeCompare(b)))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [input.method, path, query, canonicalHeaders, signedHeaders, input.payloadHash].join("\n");
  const service = input.service ?? "s3";
  const scope = `${date}/${input.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, date), input.region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

export interface S3StoreOptions {
  /** e.g. https://s3.eu-west-1.amazonaws.com or https://minio.internal:9000 */
  endpoint: string;
  region: string;
  bucket: string;
  /** Prepended to every key, e.g. `hangar/`. */
  prefix: string;
  /** `bucket` in the path (MinIO, Ceph) rather than the host name (AWS virtual-hosted style). */
  forcePathStyle: boolean;
  credentials: () => S3Credentials;
  /**
   * The most an object's GET reads (an archive: the policy's snapshot maxSize plus slack), passed to `fetch` as
   * `maxBytes` (checkedFetch, outbound.ts); every other answer is read up to SMALL_ANSWER. A plain fetch ignores it.
   */
  maxBytes?: number;
  fetch?: typeof fetch;
  now?: () => number;
  /**
   * How long a streamed GET (open) may go without a byte before it is given up (default 60 s): it has no limit on
   * its whole length, which follows the pace of the environment reading it (review 6a r3 S2).
   */
  idleTimeoutMs?: number;
}

export function s3Store(options: S3StoreOptions): SnapshotStore {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const endpoint = new URL(options.endpoint);
  const urlFor = (key: string) => {
    checkKey(key);
    const objectPath = `${options.prefix}${key}`.split("/").map(encode).join("/");
    if (options.forcePathStyle) return new URL(`${endpoint.origin}${endpoint.pathname.replace(/\/$/, "")}/${encode(options.bucket)}/${objectPath}`);
    return new URL(`${endpoint.protocol}//${options.bucket}.${endpoint.host}${endpoint.pathname.replace(/\/$/, "")}/${objectPath}`);
  };
  const unreachable = (method: string, error: unknown) => {
    // Neither the endpoint nor the key: a store may be a person's own bucket, and these messages reach logs.
    // A refused address or answer (outbound.ts) says why only in the broker's own words.
    const refused = error instanceof OutboundRefused;
    return new HangarError("backend_unavailable", `the snapshot store could not be reached (${method}): ${refused ? `refused, ${(error as Error).message}` : (error as Error).name === "TimeoutError" ? "no answer in time" : "the connection failed"}`);
  };
  /** An answer's body: one larger than its call's cap fails here, as it is read, rather than when it was asked. */
  const read = async (method: string, response: Response): Promise<Buffer> => {
    try {
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw unreachable(method, error);
    }
  };
  const send = async (method: string, key: string, body?: Buffer, timeoutMs = 120_000, maxBytes?: number, signal?: AbortSignal) => {
    const url = urlFor(key);
    const headers = signRequest({
      method,
      url,
      headers: body ? { "content-type": "application/gzip", "content-length": String(body.length) } : {},
      payloadHash: sha256Hex(body ?? ""),
      region: options.region,
      credentials: options.credentials(),
      now: new Date(now()),
    });
    let response: Response;
    try {
      response = await fetchImpl(url, { method, headers, ...(body ? { body: new Uint8Array(body) } : {}), ...(maxBytes ? { maxBytes } : {}), signal: signal ?? AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw unreachable(method, error);
    }
    return response;
  };
  const fail = async (what: string, response: Response) => {
    const text = (await read(what, response)).toString("utf8").slice(0, 300);
    const code = /<Code>([A-Za-z]+)<\/Code>/.exec(text)?.[1];
    return new HangarError(response.status === 403 ? "forbidden" : "backend_unavailable", `the snapshot store's ${what} failed: ${response.status}${code ? ` ${code}` : ""}`);
  };
  return {
    kind: "s3",
    async put(key, body) {
      const response = await send("PUT", key, body);
      if (!response.ok) throw await fail("PUT", response);
      await read("PUT", response);
    },
    async get(key) {
      const response = await send("GET", key, undefined, undefined, options.maxBytes);
      if (response.status === 404) return (await read("GET", response), undefined);
      if (!response.ok) throw await fail("GET", response);
      return read("GET", response);
    },
    async open(key) {
      // Cut at maxBytes as it streams (checkedFetch), and read only as fast as the restore sends it on: no limit on
      // the whole, which a slow environment may take minutes over, but one on a pause with no byte at all.
      const idleMs = options.idleTimeoutMs ?? 60_000;
      const controller = new AbortController();
      let stalled = false;
      let idle = setTimeout(() => controller.abort(), idleMs);
      const response = await send("GET", key, undefined, undefined, options.maxBytes, controller.signal).catch((error: unknown) => {
        clearTimeout(idle);
        throw error;
      });
      if (response.status === 404 || !response.ok || !response.body) clearTimeout(idle);
      if (response.status === 404) return (await read("GET", response), undefined);
      if (!response.ok) throw await fail("GET", response);
      const declared = Number(response.headers.get("content-length") ?? Number.NaN);
      if (!response.body) return { body: Readable.from([]), size: 0 };
      const source = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      const body = new PassThrough();
      const rearm = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          stalled = true;
          controller.abort();
          source.destroy();
        }, idleMs);
      };
      rearm();
      // A failure partway is said in the broker's words, like get()'s: never the endpoint's.
      source.once("error", (error) => body.destroy(unreachable("GET", error)));
      source.once("close", () => {
        clearTimeout(idle);
        if (stalled) body.destroy(new HangarError("backend_unavailable", "the snapshot store could not be reached (GET): no answer in time"));
      });
      body.once("close", () => (clearTimeout(idle), source.destroy()));
      source.pipe(body);
      source.on("data", rearm);
      return { body, ...(Number.isInteger(declared) && declared >= 0 ? { size: declared } : {}) };
    },
    async delete(key) {
      const response = await send("DELETE", key);
      if (!response.ok && response.status !== 404) throw await fail("DELETE", response);
      await read("DELETE", response);
    },
    async prepare() {
      const response = await send("PUT", PROBE_KEY, Buffer.from("ok"), 10_000);
      if (!response.ok) throw await fail("PUT of the readiness probe", response);
      await read("PUT", response);
    },
    async check(timeoutMs) {
      const response = await send("GET", PROBE_KEY, undefined, timeoutMs);
      if (!response.ok) throw await fail("GET of the readiness probe", response);
      await read("GET", response);
    },
  };
}
