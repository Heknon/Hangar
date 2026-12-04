import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseAuthorization, verifySignature } from "./sigv4.ts";

/**
 * AWS KMS's GetPublicKey and Sign for one asymmetric ECC_NIST_P256 SIGN_VERIFY key, for tests. Written from the
 * KMS API reference: JSON protocol (`TrentService.<Action>`), SigV4 checked, the key named by its id, ARN or an
 * alias; `Sign` takes SigningAlgorithm ECDSA_SHA_256 with MessageType RAW (KMS hashes it, at most 4096 bytes) or
 * DIGEST (the 32-byte SHA-256 itself) and answers a DER-encoded ECDSA signature; `GetPublicKey` answers the DER
 * SubjectPublicKeyInfo. Errors are KMS's `__type` codes.
 */

// P-256, for signing a digest (node's crypto only signs a message, hashing it itself).
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const G: [bigint, bigint] = [0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n, 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n];
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;
function inverse(a: bigint, m: bigint): bigint {
  let [r, nr, t, nt] = [m, mod(a, m), 0n, 1n];
  while (nr) {
    const q = r / nr;
    [r, nr, t, nt] = [nr, r - q * nr, nt, t - q * nt];
  }
  return mod(t, m);
}
function add(a: [bigint, bigint] | undefined, b: [bigint, bigint] | undefined): [bigint, bigint] | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0] && mod(a[1] + b[1], P) === 0n) return undefined;
  const l = a[0] === b[0] ? mod((3n * a[0] * a[0] - 3n) * inverse(2n * a[1], P), P) : mod((b[1] - a[1]) * inverse(b[0] - a[0], P), P);
  const x = mod(l * l - a[0] - b[0], P);
  return [x, mod(l * (a[0] - x) - a[1], P)];
}
function times(k: bigint, point: [bigint, bigint]): [bigint, bigint] | undefined {
  let result: [bigint, bigint] | undefined;
  let addend: [bigint, bigint] | undefined = point;
  for (; k > 0n; k >>= 1n) {
    if (k & 1n) result = add(result, addend);
    addend = add(addend, addend);
  }
  return result;
}
const derInteger = (v: bigint) => {
  let bytes = Buffer.from(v.toString(16).padStart(64, "0"), "hex");
  while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.subarray(1);
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes]);
};
/** ECDSA over a SHA-256 digest with the private scalar `d`, DER-encoded, as KMS answers. */
function signDigest(digest: Buffer, d: bigint): Buffer {
  const z = BigInt(`0x${digest.toString("hex")}`);
  for (;;) {
    const k = mod(BigInt(`0x${randomBytes(40).toString("hex")}`), N - 1n) + 1n;
    const r = mod(times(k, G)![0], N);
    const s = mod(inverse(k, N) * (z + r * d), N);
    if (!r || !s) continue;
    const body = Buffer.concat([derInteger(r), derInteger(s)]);
    return Buffer.concat([Buffer.from([0x30, body.length]), body]);
  }
}

export interface FakeKmsOptions {
  region?: string;
  account?: string;
  /** The credentials it accepts. */
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface FakeKms {
  url: string;
  keyArn: string;
  /** The key's public half, to verify what it signed. */
  publicKey: KeyObject;
  credentials: { accessKeyId: string; secretAccessKey: string };
  /** Every call as `kms:<Action> <result>`. */
  calls: string[];
  /** Set: every call is refused with AccessDeniedException. */
  denied: boolean;
  close(): Promise<void>;
}

class KmsFault extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export async function startFakeKms(options: FakeKmsOptions = {}): Promise<FakeKms> {
  const region = options.region ?? "eu-central-1";
  const account = options.account ?? "123456789012";
  const keyId = randomUUID();
  const keyArn = `arn:aws:kms:${region}:${account}:key/${keyId}`;
  const credentials = { accessKeyId: options.accessKeyId ?? "AKIAFAKEKMS000000001", secretAccessKey: options.secretAccessKey ?? "fake-kms-secret-key-0123456789abcdef" };
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const scalar = BigInt(`0x${Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex")}`);
  const calls: string[] = [];

  const ours = (id: unknown) => id === keyId || id === keyArn || id === "alias/hangar-identity" || id === `arn:aws:kms:${region}:${account}:alias/hangar-identity`;
  const act = (action: string, body: Record<string, unknown>): unknown => {
    if (fake.denied) throw new KmsFault("AccessDeniedException");
    if (!ours(body.KeyId)) throw new KmsFault("NotFoundException");
    if (action === "GetPublicKey") {
      return { KeyId: keyArn, PublicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"), KeySpec: "ECC_NIST_P256", KeyUsage: "SIGN_VERIFY", SigningAlgorithms: ["ECDSA_SHA_256"] };
    }
    if (action === "Sign") {
      if (body.SigningAlgorithm !== "ECDSA_SHA_256") throw new KmsFault("InvalidKeyUsageException");
      const type = body.MessageType ?? "RAW";
      const message = Buffer.from(String(body.Message ?? ""), "base64");
      if (type === "DIGEST") {
        if (message.length !== 32) throw new KmsFault("ValidationException");
        return { KeyId: keyArn, Signature: signDigest(message, scalar).toString("base64"), SigningAlgorithm: "ECDSA_SHA_256" };
      }
      if (type !== "RAW" || !message.length || message.length > 4096) throw new KmsFault("ValidationException");
      return { KeyId: keyArn, Signature: sign("sha256", message, { key: privateKey, dsaEncoding: "der" }).toString("base64"), SigningAlgorithm: "ECDSA_SHA_256" };
    }
    throw new KmsFault("UnknownOperationException");
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const action = String(req.headers["x-amz-target"] ?? "").replace(/^TrentService\./, "");
      const by = parseAuthorization(req.headers.authorization);
      let status = 200;
      let answer: unknown;
      try {
        if (!by || by.accessKeyId !== credentials.accessKeyId || by.service !== "kms" || !verifySignature({ method: req.method!, url, headers: req.headers as Record<string, string>, body }, credentials.secretAccessKey)) {
          throw new KmsFault("UnrecognizedClientException", 403);
        }
        answer = act(action, JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>);
        calls.push(`kms:${action} ok`);
      } catch (error) {
        const fault = error instanceof KmsFault ? error : new KmsFault("KMSInternalException", 500);
        calls.push(`kms:${action} ${fault.code}`);
        status = fault.status;
        answer = { __type: fault.code, message: "fake" };
      }
      res.writeHead(status, { "content-type": "application/x-amz-json-1.1" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const fake: FakeKms = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    keyArn,
    publicKey,
    credentials,
    calls,
    denied: false,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  return fake;
}
