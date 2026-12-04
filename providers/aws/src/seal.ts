import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * What goes over SSM is sealed (next.md section 9, "AWS": inputs and secrets over SSM, never user data or IMDS).
 * SSM keeps a command's parameters and output in the account's command history, so neither carries anything in
 * the clear: each command is sealed to the instance's own X25519 key (made at boot, never leaving it), and the
 * instance seals its answer with a key the request carried.
 *
 * A request: "HS1" | the ephemeral public key (SPKI DER, 44 bytes) | iv (16) | AES-256-CTR ciphertext | HMAC-SHA256
 * over iv and ciphertext (32). Keys: SHA-512(shared secret | ephemeral key | "hangar-ssm-v1"), the first half for
 * AES and the second for the MAC. The plaintext is gzipped JSON: { id, argv, stdin, reply }.
 * An answer: iv (16) | ciphertext | MAC (32), keyed by SHA-256(reply | "enc") and SHA-256(reply | "mac"); its
 * plaintext is gzipped JSON { code, stdout, stderr }. The instance side is hangar-ssm-exec (scripts.ts), which
 * does the same with openssl.
 */

const MAGIC = Buffer.from("HS1");
const LABEL = Buffer.from("hangar-ssm-v1");
const sha256 = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const mac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
const ctr = (key: Buffer, iv: Buffer, data: Buffer, decrypt = false) => {
  const cipher = decrypt ? createDecipheriv("aes-256-ctr", key, iv) : createCipheriv("aes-256-ctr", key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
};

export interface SealedRequest {
  /** The request, base64, to pass to hangar-ssm-exec. */
  blob: string;
  /** The key the answer is sealed with: kept here, never sent in the clear. */
  reply: Buffer;
}

export function sealRequest(instancePublicKeyPem: string, request: { id: string; argv: string[]; stdin?: string | undefined; timeoutSec?: number; at?: number }): SealedRequest {
  const reply = randomBytes(32);
  // `at` (when it was sealed): the instance runs a request only while it is fresh, and each id once.
  const plaintext = gzipSync(Buffer.from(JSON.stringify({ at: Date.now(), ...request, reply: reply.toString("hex") })));
  const peer = createPublicKey(instancePublicKeyPem);
  if (peer.asymmetricKeyType !== "x25519") throw new Error("the instance's key is not an X25519 key");
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: peer });
  const ephemeralDer = ephemeral.publicKey.export({ type: "spki", format: "der" });
  const keys = createHash("sha512").update(Buffer.concat([shared, ephemeralDer, LABEL])).digest();
  const iv = randomBytes(16);
  const ciphertext = ctr(keys.subarray(0, 32), iv, plaintext);
  const tag = mac(keys.subarray(32), Buffer.concat([iv, ciphertext]));
  return { blob: Buffer.concat([MAGIC, ephemeralDer, iv, ciphertext, tag]).toString("base64"), reply };
}

export interface RunAnswer {
  code: number;
  stdout: string;
  stderr: string;
}

/** Opens an answer sealed with `reply`; throws when it was not (a forged or garbled answer). */
export function openAnswer(reply: Buffer, sealed: Buffer): RunAnswer {
  if (sealed.length < 48) throw new Error("the instance's answer is too short");
  const iv = sealed.subarray(0, 16);
  const ciphertext = sealed.subarray(16, sealed.length - 32);
  const tag = sealed.subarray(sealed.length - 32);
  const expected = mac(sha256(reply, Buffer.from("mac")), Buffer.concat([iv, ciphertext]));
  if (!timingSafeEqual(expected, tag)) throw new Error("the instance's answer is not sealed with this request's key");
  const answer = JSON.parse(gunzipSync(ctr(sha256(reply, Buffer.from("enc")), iv, ciphertext, true)).toString("utf8")) as RunAnswer;
  return { code: Number(answer.code), stdout: String(answer.stdout ?? ""), stderr: String(answer.stderr ?? "") };
}

/** The instance's side of an answer, for tests of the node side alone. */
export function sealAnswer(reply: Buffer, answer: RunAnswer): Buffer {
  const iv = randomBytes(16);
  const ciphertext = ctr(sha256(reply, Buffer.from("enc")), iv, gzipSync(Buffer.from(JSON.stringify(answer))));
  return Buffer.concat([iv, ciphertext, mac(sha256(reply, Buffer.from("mac")), Buffer.concat([iv, ciphertext]))]);
}
