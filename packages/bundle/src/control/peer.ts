import { PEER_FRAME } from "@hangar/protocol";
import { NOISE_MAX_MESSAGE, type KeyPair, type Transport } from "./noise.ts";

/** What the answering side needs to know about its network: its own key, its peers', and what each may reach. */
export interface PeerDirectory {
  keys(): KeyPair;
  /** A peer's static public key as the broker has it (asking the broker again once when it is not known yet). */
  keyOf(envId: string): Promise<Uint8Array | undefined>;
  /** Whether `envId` is a peer that may reach `port` here (the port is published to a network both are in). */
  allows(envId: string, port: number): Promise<boolean>;
}

/** Bound into every peer handshake: the protocol and the session, so a handshake cannot be moved to another. */
export const peerPrologue = (session: string) => Buffer.from(`hangar peer 1\0${session}`);

/** The first handshake message's payload (encrypted, so the path never sees the port) and the answer's. */
export type PeerHello = { port: number };
export type PeerAnswer = { ok: true } | { error: string };

/**
 * The stream between two control runtimes in a network, over whatever carries it at the moment (a WebSocket
 * through the gateway, or straight to the peer): encrypted end to end with the keys the Noise handshake agreed,
 * numbered, and kept until the other side says it has them. When the carrying socket ends (a relay reconnect, a
 * gateway restart, Vercel's function limit), both sides reattach a new one and send again what was not
 * acknowledged, so the application's TCP connection at either end never notices. Each frame's sequence number is
 * its AEAD nonce, so a frame sent again is the same ciphertext, and one replayed or reordered by the path fails.
 */

/** Plaintext record kinds inside a `data` frame. */
const RECORD = { bytes: 0, end: 1, reset: 2 } as const;
/** The most application bytes in one record (well under Noise's 65535). */
export const PEER_CHUNK = 32 * 1024;
/** Unacknowledged bytes past which the local socket is paused, and below which it resumes. */
const HIGH_WATER = 4 << 20;
const LOW_WATER = 1 << 20;
/** Acknowledge after this many frames, or this long, whichever first. */
const ACK_EVERY = 16;
const ACK_DELAY_MS = 100;

/** What the stream sends its frames through: the current socket, while there is one. */
export interface PeerLink {
  send(frame: Uint8Array): void;
}

export interface PeerStreamEvents {
  /** Application bytes from the other side, in order, each once. */
  data(bytes: Buffer): void;
  /** The other side's application closed its writing half. */
  end(): void;
  /** The other side's connection failed; `reason` in its words. */
  reset(reason: string): void;
  /** Too much unacknowledged: stop reading the local socket (true), or go on (false). */
  pressure?(paused: boolean): void;
  /** Both halves ended and everything this side sent was acknowledged. */
  finished?(): void;
}

const u64 = (kind: number, value: bigint | number, rest?: Uint8Array) => {
  const out = Buffer.alloc(9 + (rest?.length ?? 0));
  out[0] = kind;
  out.writeBigUInt64BE(BigInt(value), 1);
  if (rest) out.set(rest, 9);
  return out;
};

export function helloFrame(message: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([PEER_FRAME.hello]), message]);
}
export function resumeFrame(received: number): Buffer {
  return u64(PEER_FRAME.resume, received);
}
/** A frame's kind and payload, or undefined for one too short or of no known kind. */
export function parseFrame(frame: Uint8Array): { kind: "hello"; message: Uint8Array } | { kind: "data"; seq: bigint; ciphertext: Uint8Array } | { kind: "ack" | "resume"; count: number } | undefined {
  if (!frame.length) return undefined;
  const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  if (bytes[0] === PEER_FRAME.hello) return { kind: "hello", message: bytes.subarray(1) };
  if (bytes.length < 9) return undefined;
  const value = bytes.readBigUInt64BE(1);
  if (bytes[0] === PEER_FRAME.data) return { kind: "data", seq: value, ciphertext: bytes.subarray(9) };
  if (bytes[0] === PEER_FRAME.ack) return { kind: "ack", count: Number(value) };
  if (bytes[0] === PEER_FRAME.resume) return { kind: "resume", count: Number(value) };
  return undefined;
}

export class PeerStream {
  readonly #transport: Transport;
  readonly #events: PeerStreamEvents;
  #link: PeerLink | undefined;
  /** Sent and not yet acknowledged, oldest first, by sequence number. */
  readonly #unacked: { seq: number; frame: Buffer }[] = [];
  #unackedBytes = 0;
  #nextSeq = 0;
  /** Frames received in order: the next one expected. */
  #received = 0;
  #ackedUpTo = 0;
  #ackTimer: ReturnType<typeof setTimeout> | undefined;
  #paused = false;
  #endSent = false;
  #endReceived = false;
  #done = false;

  constructor(transport: Transport, events: PeerStreamEvents) {
    this.#transport = transport;
    this.#events = events;
  }

  get received(): number {
    return this.#received;
  }
  get attached(): boolean {
    return !!this.#link;
  }
  get unackedBytes(): number {
    return this.#unackedBytes;
  }

  /**
   * Carry on over `link`: the other side has received `peerReceived` frames, so what it has is dropped and the
   * rest sent again, in order.
   */
  attach(link: PeerLink, peerReceived: number): void {
    this.#link = link;
    this.#acknowledge(peerReceived);
    for (const { frame } of this.#unacked) link.send(frame);
    // What the other side may be waiting on an acknowledgement for.
    this.#sendAck();
    this.#maybeFinished();
  }

  detach(): void {
    this.#link = undefined;
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
  }

  write(bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length; at += PEER_CHUNK) this.#record(RECORD.bytes, bytes.subarray(at, Math.min(bytes.length, at + PEER_CHUNK)));
  }

  /** This side's application will send nothing more. */
  end(): void {
    if (this.#endSent) return;
    this.#endSent = true;
    this.#record(RECORD.end, new Uint8Array());
  }

  /** This side's connection failed: the other side drops its own. */
  reset(reason: string): void {
    this.#record(RECORD.reset, Buffer.from(reason.slice(0, 200)));
  }

  /** A frame from the other side (data or ack); false when it cannot be part of this stream (forged, out of order). */
  receive(frame: Uint8Array): boolean {
    const parsed = parseFrame(frame);
    if (!parsed) return false;
    if (parsed.kind === "ack") {
      this.#acknowledge(parsed.count);
      this.#maybeFinished();
      return true;
    }
    if (parsed.kind !== "data") return false;
    const seq = Number(parsed.seq);
    // Sent again after a reattach, and already had.
    if (seq < this.#received) return true;
    if (seq > this.#received) return false;
    let plain: Buffer;
    try {
      plain = this.#transport.receive.decrypt(parsed.seq, new Uint8Array(), parsed.ciphertext);
    } catch {
      return false;
    }
    this.#received++;
    this.#scheduleAck();
    if (!plain.length) return false;
    const kind = plain[0];
    if (kind === RECORD.bytes) this.#events.data(plain.subarray(1));
    else if (kind === RECORD.end) {
      this.#endReceived = true;
      this.#events.end();
      this.#maybeFinished();
    } else if (kind === RECORD.reset) {
      this.#done = true;
      this.#events.reset(plain.subarray(1).toString("utf8"));
    }
    return true;
  }

  /** Stop: nothing more is sent or acknowledged. */
  close(): void {
    this.#done = true;
    this.detach();
  }

  #record(kind: number, payload: Uint8Array) {
    if (this.#done) return;
    const seq = this.#nextSeq++;
    const plain = Buffer.concat([Buffer.from([kind]), payload]);
    const ciphertext = this.#transport.send.encrypt(BigInt(seq), new Uint8Array(), plain);
    if (ciphertext.length > NOISE_MAX_MESSAGE) throw new Error("a peer record larger than a Noise message");
    const frame = u64(PEER_FRAME.data, seq, ciphertext);
    this.#unacked.push({ seq, frame });
    this.#unackedBytes += frame.length;
    this.#link?.send(frame);
    if (!this.#paused && this.#unackedBytes > HIGH_WATER) {
      this.#paused = true;
      this.#events.pressure?.(true);
    }
  }

  #acknowledge(count: number) {
    while (this.#unacked.length && this.#unacked[0]!.seq < count) this.#unackedBytes -= this.#unacked.shift()!.frame.length;
    if (this.#paused && this.#unackedBytes < LOW_WATER) {
      this.#paused = false;
      this.#events.pressure?.(false);
    }
  }

  #scheduleAck() {
    if (this.#received - this.#ackedUpTo >= ACK_EVERY) return this.#sendAck();
    this.#ackTimer ??= setTimeout(() => this.#sendAck(), ACK_DELAY_MS);
  }

  #sendAck() {
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    if (!this.#link) return;
    this.#ackedUpTo = this.#received;
    this.#link.send(u64(PEER_FRAME.ack, this.#received));
  }

  #maybeFinished() {
    if (this.#done || !this.#endSent || !this.#endReceived || this.#unacked.length) return;
    this.#done = true;
    // The other side's last frames need acknowledging too, so it can finish.
    this.#sendAck();
    this.#events.finished?.();
  }
}
