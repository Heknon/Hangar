import { createHash, createPublicKey } from "node:crypto";
import { exportJWK, type JWK } from "jose";
import { type AwsClient, type Transport } from "@hangar/aws";
import { allowList, checkedRequest } from "./outbound.ts";

/**
 * The identity issuer's signing key in AWS KMS (broker.yaml `identitySigning.kms`): an asymmetric ECC_NIST_P256
 * SIGN_VERIFY key whose private half never leaves KMS. Tokens are ES256, signed by KMS Sign; the JWKS is the key's
 * public half from GetPublicKey; the `kid` is the SHA-256 of the key ARN (base64url), so it is stable across
 * replicas and restarts and names no account. KMS rotates nothing for asymmetric keys, so neither does the
 * issuer: rotating is pointing broker.yaml at a new key (docs/aws.md says how to do it without a gap).
 */

/** KMS signs a RAW message of at most this many bytes; a longer one is hashed here and signed as a DIGEST. */
const RAW_LIMIT = 4096;

export const kmsKid = (keyArn: string) => createHash("sha256").update(keyArn).digest("base64url");

/** The region a KMS key ARN names: arn:aws:kms:<region>:<account>:key/<id>. */
export function kmsRegion(keyArn: string): string {
  const region = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):\d{12}:key\/[\w-]+$/.exec(keyArn)?.[1];
  if (!region) throw new Error(`${keyArn} is not a KMS key ARN (arn:aws:kms:<region>:<account>:key/<id>)`);
  return region;
}

/** An AWS client transport through the outbound guard: the address checked is the one dialled, no redirects. */
export function guardedTransport(allowPrivate: readonly string[]): Transport {
  const allow = allowList(allowPrivate);
  return async (url, request) =>
    checkedRequest(url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}), allow, timeoutMs: request.timeoutMs, deadlineMs: request.timeoutMs * 2, maxBytes: 8 * 1024 * 1024 });
}

/** A DER ECDSA signature (KMS's answer) as JWS wants it: r and s, 32 bytes each. */
export function derToJose(der: Buffer): Buffer {
  const fail = () => new Error("KMS answered a signature that is not DER ECDSA");
  if (der[0] !== 0x30) throw fail();
  let at = der[1]! & 0x80 ? 2 + (der[1]! & 0x7f) : 2;
  const part = () => {
    if (der[at] !== 0x02) throw fail();
    const length = der[at + 1]!;
    let value = der.subarray(at + 2, at + 2 + length);
    at += 2 + length;
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) throw fail();
    return Buffer.concat([Buffer.alloc(32 - value.length), value]);
  };
  return Buffer.concat([part(), part()]);
}

export class KmsSigner {
  readonly keyArn: string;
  readonly kid: string;
  readonly #client: AwsClient;
  #publicJwk: Promise<JWK> | undefined;

  constructor(keyArn: string, client: AwsClient) {
    this.keyArn = keyArn;
    this.kid = kmsKid(keyArn);
    this.#client = client;
  }

  /** The key's public half as a JWK: asked of KMS once (again after a failure). */
  publicJwk(): Promise<JWK> {
    this.#publicJwk ??= (async () => {
      const answer = await this.#client.json<{ PublicKey?: string; KeySpec?: string; KeyUsage?: string }>("kms", "GetPublicKey", { KeyId: this.keyArn });
      if (answer.KeySpec !== "ECC_NIST_P256" || answer.KeyUsage !== "SIGN_VERIFY" || !answer.PublicKey) throw new Error(`the identity signing key must be an ECC_NIST_P256 SIGN_VERIFY key; KMS says ${answer.KeySpec ?? "?"} ${answer.KeyUsage ?? "?"}`);
      const jwk = await exportJWK(createPublicKey({ key: Buffer.from(answer.PublicKey, "base64"), format: "der", type: "spki" }));
      return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, kid: this.kid, alg: "ES256", use: "sig" } as JWK;
    })();
    this.#publicJwk.catch(() => (this.#publicJwk = undefined));
    return this.#publicJwk;
  }

  /** A compact JWS (ES256) of the header and payload, signed by KMS. */
  async sign(header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
    const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    const bytes = Buffer.from(input, "utf8");
    const raw = bytes.length <= RAW_LIMIT;
    const answer = await this.#client.json<{ Signature?: string }>("kms", "Sign", {
      KeyId: this.keyArn,
      SigningAlgorithm: "ECDSA_SHA_256",
      MessageType: raw ? "RAW" : "DIGEST",
      Message: (raw ? bytes : createHash("sha256").update(bytes).digest()).toString("base64"),
    });
    if (!answer.Signature) throw new Error("KMS answered no signature");
    return `${input}.${derToJose(Buffer.from(answer.Signature, "base64")).toString("base64url")}`;
  }
}
