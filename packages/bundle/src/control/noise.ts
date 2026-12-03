import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from "node:crypto";

/**
 * Noise_KK_25519_AESGCM_SHA256 (the Noise Protocol Framework, revision 34): the handshake two control runtimes
 * run over a peer channel. Both sides know each other's static key beforehand (each registered its own with
 * the broker, and the broker hands every member its peers'), so one round trip authenticates both and agrees
 * the keys, with forward secrecy from the ephemeral keys. AES-GCM rather than ChaCha20-Poly1305 because Bun's
 * crypto has no ChaCha. Nothing on the path (the gateway, a private network) can read or change what follows.
 *
 *   KK:
 *     -> s
 *     <- s
 *     ...
 *     -> e, es, ss
 *     <- e, ee, se
 */

const PROTOCOL = "Noise_KK_25519_AESGCM_SHA256";
const DHLEN = 32;
const TAGLEN = 16;
/** Noise's limit on a transport message, ciphertext and tag together. */
export const NOISE_MAX_MESSAGE = 65_535;

export interface KeyPair {
  /** Raw X25519 public key, 32 bytes. */
  publicKey: Buffer;
  privateKey: KeyObject;
}

export function generateKeys(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: rawPublic(publicKey), privateKey };
}

/** A key pair from its raw private key (32 bytes), as `exportPrivate` wrote it. */
export function keysFromPrivate(raw: Buffer): KeyPair {
  if (raw.length !== DHLEN) throw new Error("an X25519 private key is 32 bytes");
  // PKCS#8 for X25519 is a fixed 16-byte header and the 32-byte key.
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw]), format: "der", type: "pkcs8" });
  return { publicKey: rawPublic(createPublicKey(privateKey)), privateKey };
}

export function exportPrivate(keys: KeyPair): Buffer {
  const jwk = keys.privateKey.export({ format: "jwk" }) as { d?: string };
  return Buffer.from(jwk.d!, "base64url");
}

const rawPublic = (key: KeyObject) => Buffer.from((key.export({ format: "jwk" }) as { x: string }).x, "base64url");
const publicObject = (raw: Uint8Array) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });
const dh = (keys: KeyPair, remote: Uint8Array) => diffieHellman({ privateKey: keys.privateKey, publicKey: publicObject(remote) });
const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const hmac = (key: Uint8Array, ...parts: Uint8Array[]) => {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return mac.digest();
};
function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Buffer, Buffer] {
  const temp = hmac(chainingKey, input);
  const one = hmac(temp, Buffer.from([1]));
  const two = hmac(temp, one, Buffer.from([2]));
  return [one, two];
}

/** AESGCM's nonce: 32 bits of zeros, then the counter as a big-endian uint64. */
function nonce(n: bigint): Buffer {
  const out = Buffer.alloc(12);
  out.writeBigUInt64BE(n, 4);
  return out;
}

/** One direction's key, and the counter that is its nonce. */
export class CipherState {
  readonly #key: Buffer;
  constructor(key: Buffer) {
    this.#key = key;
  }
  encrypt(n: bigint, ad: Uint8Array, plaintext: Uint8Array): Buffer {
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce(n), { authTagLength: TAGLEN });
    cipher.setAAD(ad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }
  /** Throws when the ciphertext, the nonce or the associated data were changed. */
  decrypt(n: bigint, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
    if (ciphertext.length < TAGLEN) throw new Error("a Noise message shorter than its tag");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce(n), { authTagLength: TAGLEN });
    decipher.setAAD(ad);
    decipher.setAuthTag(Buffer.from(ciphertext.subarray(ciphertext.length - TAGLEN)));
    return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAGLEN)), decipher.final()]);
  }
}

/** What a finished handshake gives each side: a key to send with and one to receive with. */
export interface Transport {
  send: CipherState;
  receive: CipherState;
  /** The handshake hash: the same on both sides, and bound to everything both sent. */
  hash: Buffer;
}

class SymmetricState {
  ck: Buffer;
  h: Buffer;
  k: Buffer | undefined;
  n = 0n;
  constructor() {
    const name = Buffer.from(PROTOCOL);
    this.h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
    this.ck = this.h;
  }
  mixHash(data: Uint8Array) {
    this.h = sha256(this.h, data);
  }
  mixKey(input: Uint8Array) {
    const [ck, k] = hkdf(this.ck, input);
    this.ck = ck;
    this.k = k;
    this.n = 0n;
  }
  encryptAndHash(plaintext: Uint8Array): Buffer {
    const out = this.k ? new CipherState(this.k).encrypt(this.n++, this.h, plaintext) : Buffer.from(plaintext);
    this.mixHash(out);
    return out;
  }
  decryptAndHash(ciphertext: Uint8Array): Buffer {
    const out = this.k ? new CipherState(this.k).decrypt(this.n++, this.h, ciphertext) : Buffer.from(ciphertext);
    this.mixHash(ciphertext);
    return out;
  }
  split(): [CipherState, CipherState] {
    const [one, two] = hkdf(this.ck, Buffer.alloc(0));
    return [new CipherState(one), new CipherState(two)];
  }
}

export interface HandshakeOptions {
  /** This side's static key pair. */
  s: KeyPair;
  /** The other side's static public key, known beforehand (KK). */
  rs: Uint8Array;
  /** Bound into the handshake: both sides must give the same (the peer channel's session id). */
  prologue: Uint8Array;
  /** Only for test vectors: the ephemeral key to use. */
  e?: KeyPair;
}

/** The dialing side: `write` the first message, then `read` the answer for the transport keys. */
export class Initiator {
  readonly #state = new SymmetricState();
  readonly #options: HandshakeOptions;
  #e: KeyPair | undefined;
  constructor(options: HandshakeOptions) {
    this.#options = options;
    this.#state.mixHash(options.prologue);
    this.#state.mixHash(options.s.publicKey);
    this.#state.mixHash(options.rs);
  }
  /** -> e, es, ss, with `payload` encrypted. */
  write(payload: Uint8Array): Buffer {
    const e = (this.#e = this.#options.e ?? generateKeys());
    this.#state.mixHash(e.publicKey);
    this.#state.mixKey(dh(e, this.#options.rs));
    this.#state.mixKey(dh(this.#options.s, this.#options.rs));
    return Buffer.concat([e.publicKey, this.#state.encryptAndHash(payload)]);
  }
  /** <- e, ee, se: the answer's payload and the transport. Throws when the answer is not from the expected key. */
  read(message: Uint8Array): { payload: Buffer; transport: Transport } {
    if (!this.#e) throw new Error("write the first message first");
    if (message.length < DHLEN + TAGLEN) throw new Error("a Noise handshake answer that is too short");
    const re = message.subarray(0, DHLEN);
    this.#state.mixHash(re);
    this.#state.mixKey(dh(this.#e, re));
    this.#state.mixKey(dh(this.#options.s, re));
    const payload = this.#state.decryptAndHash(message.subarray(DHLEN));
    const [send, receive] = this.#state.split();
    return { payload, transport: { send, receive, hash: this.#state.h } };
  }
}

/** The answering side: `read` the first message, then `write` the answer for the transport keys. */
export class Responder {
  readonly #state = new SymmetricState();
  readonly #options: HandshakeOptions;
  #re: Buffer | undefined;
  constructor(options: HandshakeOptions) {
    this.#options = options;
    this.#state.mixHash(options.prologue);
    this.#state.mixHash(options.rs);
    this.#state.mixHash(options.s.publicKey);
  }
  /** -> e, es, ss: the payload. Throws when it is not from the expected key. */
  read(message: Uint8Array): Buffer {
    if (message.length < DHLEN + TAGLEN) throw new Error("a Noise handshake message that is too short");
    const re = (this.#re = Buffer.from(message.subarray(0, DHLEN)));
    this.#state.mixHash(re);
    this.#state.mixKey(dh(this.#options.s, re));
    this.#state.mixKey(dh(this.#options.s, this.#options.rs));
    return this.#state.decryptAndHash(message.subarray(DHLEN));
  }
  /** <- e, ee, se, with `payload` encrypted; and the transport. */
  write(payload: Uint8Array): { message: Buffer; transport: Transport } {
    if (!this.#re) throw new Error("read the first message first");
    const e = this.#options.e ?? generateKeys();
    this.#state.mixHash(e.publicKey);
    this.#state.mixKey(dh(e, this.#re));
    this.#state.mixKey(dh(e, this.#options.rs));
    const message = Buffer.concat([e.publicKey, this.#state.encryptAndHash(payload)]);
    const [receive, send] = this.#state.split();
    return { message, transport: { send, receive, hash: this.#state.h } };
  }
}
