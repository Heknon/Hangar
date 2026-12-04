import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, randomBytes, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * Keys and labels.
 *
 * SSH keys: each environment's request gets its own ed25519 key, derived from the provider's key (an HMAC of the
 * envId and the request), so nothing secret is stored anywhere and every process of the provider (the CLI's
 * one-verb processes, a broker's) derives the same one. Hetzner holds only its public half.
 *
 * Host keys: a new server's SSH host key is learned on the first connection and accepted only with proof that it
 * is the server Hetzner made for this request: the server's user data carries a one-time enrollment nonce (an
 * HMAC of the server's name, under the provider's key), the server answers HMAC(nonce, its ed25519 host key)
 * over that first connection, and the provider checks it against the key it saw. A man in the middle has no
 * nonce (user data is sent to Hetzner over TLS, and the API never returns it), so it cannot answer for its own
 * key. Once the key is pinned the nonce is worth nothing; the server deletes its copies, and environments never
 * reach the metadata service that serves user data (the nftables block).
 */

const hmac = (key: string | Buffer, ...parts: string[]) => createHmac("sha256", key).update(parts.join("\0")).digest();

/** An ed25519 key from a 32-byte seed: its OpenSSH public line and its private key file (OpenSSH's format). */
export function ed25519FromSeed(seed: Buffer, comment: string): { publicKey: string; privateKey: string; raw: Buffer } {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const raw = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x!, "base64url");
  const string = (value: Buffer | string) => {
    const bytes = typeof value === "string" ? Buffer.from(value) : value;
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const uint32 = (value: number) => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value);
    return out;
  };
  const blob = Buffer.concat([string("ssh-ed25519"), string(raw)]);
  // The check value only tells a wrong passphrase apart; derived from the seed, so the file is the same each time.
  const check = seed.readUInt32BE(0);
  let secret = Buffer.concat([uint32(check), uint32(check), string("ssh-ed25519"), string(raw), string(Buffer.concat([seed, raw])), string(comment)]);
  const pad: number[] = [];
  for (let i = 1; (secret.length + pad.length) % 8 !== 0; i++) pad.push(i);
  secret = Buffer.concat([secret, Buffer.from(pad)]);
  const file = Buffer.concat([Buffer.from("openssh-key-v1\0"), string("none"), string("none"), string(""), uint32(1), string(blob), string(secret)]);
  const body = file.toString("base64").replace(/(.{70})/g, "$1\n").replace(/\n$/, "");
  return { publicKey: `ssh-ed25519 ${blob.toString("base64")} ${comment}`, privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`, raw };
}

/** The SSH key of one environment's request. */
export const envSshKey = (key: string | Buffer, prefix: string, envId: string, requestId: string) => ed25519FromSeed(hmac(key, "ssh", prefix, envId, requestId), `hangar-${prefix}`);
/** The NAT server's SSH key (only so Hetzner sends no root password; the server takes no logins). */
export const natSshKey = (key: string | Buffer, prefix: string) => ed25519FromSeed(hmac(key, "ssh-nat", prefix), `hangar-${prefix}-nat`);

/** A server's one-time enrollment nonce, in its user data. */
export const enrollNonce = (key: string | Buffer, prefix: string, serverName: string) => hmac(key, "enroll", prefix, serverName).toString("hex");

/** The proof a server gives for its host key: HMAC-SHA-256(nonce, the key's base64 blob), hex. */
export const enrollProof = (nonce: string, hostKeyBlob: string) => createHmac("sha256", nonce).update(hostKeyBlob).digest("hex");

/** Whether `proof` is the server's answer for `hostKeyBlob`, in constant time. */
export function proofMatches(nonce: string, hostKeyBlob: string, proof: string): boolean {
  const want = Buffer.from(enrollProof(nonce, hostKeyBlob), "hex");
  const got = Buffer.from(/^[0-9a-f]{64}$/.test(proof) ? proof : "", "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A keyed, opaque label value (the owner's, a user's template): never guessable offline from the user id. */
export const opaque = (key: string | Buffer, kind: string, value: string) => `${kind}-${hmac(key, kind, value).toString("hex").slice(0, 20)}`;

/**
 * Hetzner's label values: at most 63 characters, letters, digits, `-`, `_` and `.`, starting and ending with a
 * letter or digit (empty is allowed).
 */
export const LABEL_VALUE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)?$/;

/**
 * Labels that hold a JSON document: deflated, sealed with AES-256-GCM, base64url, in parts of 61 characters each
 * wrapped in `a…a`. Anyone who can list the project's SSH keys reads labels, and a definition names its owner and
 * carries the person's labels, so it is sealed under a key derived from the provider's key and prefix (the prefix
 * is also the additional data: one provider's document does not open as another's). A document that does not
 * open (another key, an older plain one, a change by hand) reads as absent.
 */
export const DOC_LABEL = "hangar-doc";
const PART = 61;
const docKey = (key: string | Buffer, prefix: string) => hmac(key, "doc", prefix);
const docAad = (prefix: string) => Buffer.from(`hangar-doc\0${prefix}`);

export function encodeDoc(doc: unknown, key: string | Buffer, prefix: string): Record<string, string> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", docKey(key, prefix), iv);
  cipher.setAAD(docAad(prefix));
  const sealed = Buffer.concat([cipher.update(deflateRawSync(Buffer.from(JSON.stringify(doc)))), cipher.final()]);
  const text = Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
  const labels: Record<string, string> = {};
  for (let i = 0; i * PART < text.length; i++) labels[`${DOC_LABEL}-${String(i).padStart(2, "0")}`] = `a${text.slice(i * PART, (i + 1) * PART)}a`;
  return labels;
}

export function decodeDoc<T>(labels: Record<string, string>, key: string | Buffer, prefix: string): T | undefined {
  const parts = Object.keys(labels)
    .filter((name) => name.startsWith(`${DOC_LABEL}-`))
    .sort();
  if (!parts.length) return undefined;
  try {
    const bytes = Buffer.from(parts.map((name) => labels[name]!.slice(1, -1)).join(""), "base64url");
    if (bytes.length < 12 + 16 + 1) return undefined;
    const decipher = createDecipheriv("aes-256-gcm", docKey(key, prefix), bytes.subarray(0, 12));
    decipher.setAAD(docAad(prefix));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]);
    return JSON.parse(inflateRawSync(plain).toString("utf8")) as T;
  } catch {
    return undefined;
  }
}
