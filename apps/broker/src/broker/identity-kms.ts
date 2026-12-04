import { createHash, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { exportJWK, type JWK } from "jose";
import { type AwsClient, type AwsCredentials, type Transport } from "@hangar/aws";
import { webIdentityCredentials } from "@hangar/provider-aws";
import { allowList, checkedRequest } from "./outbound.ts";

/**
 * The identity issuer's signing key in AWS KMS (broker.yaml `identitySigning.kms`): an asymmetric ECC_NIST_P256
 * SIGN_VERIFY key whose private half never leaves KMS. Tokens are ES256, signed by KMS Sign; the JWKS is the key's
 * public half from GetPublicKey; the `kid` is the SHA-256 of the key ARN (base64url), so it is stable across
 * replicas and restarts and names no account. KMS rotates nothing for asymmetric keys, so neither does the
 * issuer: rotating is pointing broker.yaml at a new key and keeping the old one in `previousKeyArns`, whose public
 * halves stay in the JWKS so tokens it signed still verify until they expire (docs/providers/aws.md says how).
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

export interface CredentialChainOptions {
  env: NodeJS.ProcessEnv;
  region: string;
  /** For STS (through the outbound guard). */
  transport: Transport;
  /** For the instance metadata service: a guard that allows its one link-local address. */
  imdsTransport: Transport;
  /** The metadata service's base URL (a fake's in tests). */
  imdsUrl?: string;
  endpoints?: Record<string, string>;
  now?: () => number;
}

/**
 * The default AWS credential chain, as AWS's SDKs read it, each refreshed before it expires:
 * 1. AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN, read again on every call;
 * 2. a web identity (EKS IRSA, or any OIDC): AWS_WEB_IDENTITY_TOKEN_FILE and AWS_ROLE_ARN, the token file read
 *    again for each AssumeRoleWithWebIdentity (the kubelet rotates it);
 * 3. the instance role, from the instance metadata service (IMDSv2: a session token, then the role's credentials).
 */
export function awsCredentialChain(options: CredentialChainOptions): () => Promise<AwsCredentials> {
  const now = options.now ?? Date.now;
  const { env } = options;
  const webIdentity =
    env.AWS_WEB_IDENTITY_TOKEN_FILE && env.AWS_ROLE_ARN
      ? webIdentityCredentials({
          token: async () => readFileSync(env.AWS_WEB_IDENTITY_TOKEN_FILE!, "utf8").trim(),
          region: options.region,
          roleArn: env.AWS_ROLE_ARN,
          sessionName: env.AWS_ROLE_SESSION_NAME || "hangar-broker",
          client: { transport: options.transport, ...(options.endpoints ? { endpoints: options.endpoints } : {}) },
          now,
        })
      : undefined;
  const imds = (options.imdsUrl ?? "http://169.254.169.254").replace(/\/$/, "");
  let held: { credentials: AwsCredentials; until: number } | undefined;
  const instanceRole = async (): Promise<AwsCredentials> => {
    if (held && now() < held.until) return held.credentials;
    const ask = async (method: string, path: string, headers: Record<string, string>) => {
      const answer = await options.imdsTransport(new URL(`${imds}${path}`), { method, headers, timeoutMs: 2000 });
      if (answer.status !== 200) throw new Error(`the instance metadata service answered ${answer.status} for ${path}`);
      return answer.body;
    };
    const session = await ask("PUT", "/latest/api/token", { "x-aws-ec2-metadata-token-ttl-seconds": "21600" });
    const auth = { "x-aws-ec2-metadata-token": session };
    const role = (await ask("GET", "/latest/meta-data/iam/security-credentials/", auth)).split("\n")[0]?.trim();
    if (!role) throw new Error("the instance has no role");
    const c = JSON.parse(await ask("GET", `/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, auth)) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
    if (!c.AccessKeyId || !c.SecretAccessKey) throw new Error("the instance metadata service answered no credentials");
    const credentials = { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, ...(c.Token ? { sessionToken: c.Token } : {}) };
    held = { credentials, until: (Date.parse(c.Expiration ?? "") || now() + 3600_000) - 5 * 60_000 };
    return credentials;
  };
  return async () => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) };
    if (webIdentity) return webIdentity();
    return instanceRole();
  };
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
