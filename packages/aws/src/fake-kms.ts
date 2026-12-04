import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseAuthorization, verifySignature } from "./sigv4.ts";

/**
 * AWS KMS's GetPublicKey and Sign for one asymmetric ECC_NIST_P256 SIGN_VERIFY key, for tests. Written from the
 * KMS API reference: JSON protocol (`TrentService.<Action>`), SigV4 checked, the key named by its id, ARN or an
 * alias; `Sign` takes MessageType RAW (KMS hashes it, at most 4096 bytes) with SigningAlgorithm ECDSA_SHA_256 and
 * answers a DER-encoded ECDSA signature; `GetPublicKey` answers the DER SubjectPublicKeyInfo. Errors are KMS's
 * `__type` codes.
 */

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
      if ((body.MessageType ?? "RAW") !== "RAW") throw new KmsFault("ValidationException");
      const message = Buffer.from(String(body.Message ?? ""), "base64");
      if (!message.length || message.length > 4096) throw new KmsFault("ValidationException");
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
