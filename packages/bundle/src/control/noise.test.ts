import { describe, expect, it } from "bun:test";
import { generateKeys, Initiator, keysFromPrivate, Responder } from "./noise.ts";
import { parseFrame, PeerStream } from "./peer.ts";

const hex = (value: string) => Buffer.from(value, "hex");

/** Noise_KK_25519_AESGCM_SHA256 from cacophony's published test vectors (vectors/cacophony.txt). */
const VECTOR = {
  prologue: "4a6f686e2047616c74",
  initStatic: "e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1",
  initEphemeral: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
  respStatic: "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
  respEphemeral: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
  initRemoteStatic: "31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62",
  respRemoteStatic: "6bc3822a2aa7f4e6981d6538692b3cdf3e6df9eea6ed269eb41d93c22757b75a",
  handshakeHash: "c03693acd830588fac76dd414c9e100e8c601d27511de855100239f7705fa3f2",
  messages: [
    ["4c756477696720766f6e204d69736573", "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79448564738a841228e693caeec4c497a8bd562231c3e51a1f03c4fd45dfe3a67870"],
    ["4d757272617920526f746862617264", "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843b94504c4d83506f5dd2568b68490eba8ed6f9cf2cca194a273c56d7ae3c558"],
    ["462e20412e20486179656b", "6a5c10a201d4e3a08f79f64949e55731f774913a4d949bda3fcebf"],
  ],
};

describe("Noise KK", () => {
  it("matches the published test vector, byte for byte", () => {
    const initStatic = keysFromPrivate(hex(VECTOR.initStatic));
    const respStatic = keysFromPrivate(hex(VECTOR.respStatic));
    expect(respStatic.publicKey.toString("hex")).toBe(VECTOR.initRemoteStatic);
    expect(initStatic.publicKey.toString("hex")).toBe(VECTOR.respRemoteStatic);
    const initiator = new Initiator({ s: initStatic, rs: respStatic.publicKey, prologue: hex(VECTOR.prologue), e: keysFromPrivate(hex(VECTOR.initEphemeral)) });
    const responder = new Responder({ s: respStatic, rs: initStatic.publicKey, prologue: hex(VECTOR.prologue), e: keysFromPrivate(hex(VECTOR.respEphemeral)) });

    const first = initiator.write(hex(VECTOR.messages[0]![0]!));
    expect(first.toString("hex")).toBe(VECTOR.messages[0]![1]!);
    expect(responder.read(first).toString("hex")).toBe(VECTOR.messages[0]![0]!);

    const answer = responder.write(hex(VECTOR.messages[1]![0]!));
    expect(answer.message.toString("hex")).toBe(VECTOR.messages[1]![1]!);
    const read = initiator.read(answer.message);
    expect(read.payload.toString("hex")).toBe(VECTOR.messages[1]![0]!);
    expect(read.transport.hash.toString("hex")).toBe(VECTOR.handshakeHash);
    expect(answer.transport.hash.toString("hex")).toBe(VECTOR.handshakeHash);

    // The first transport message, initiator to responder, with nonce 0.
    const third = read.transport.send.encrypt(0n, new Uint8Array(), hex(VECTOR.messages[2]![0]!));
    expect(third.toString("hex")).toBe(VECTOR.messages[2]![1]!);
    expect(answer.transport.receive.decrypt(0n, new Uint8Array(), third).toString("hex")).toBe(VECTOR.messages[2]![0]!);
  });

  it("refuses a handshake from a key the responder does not expect, and a changed message", () => {
    const alice = generateKeys();
    const bob = generateKeys();
    const mallory = generateKeys();
    const prologue = Buffer.from("session");
    // Mallory claims to be alice, but bob expects alice's key.
    const forged = new Initiator({ s: mallory, rs: bob.publicKey, prologue }).write(Buffer.from("{}"));
    expect(() => new Responder({ s: bob, rs: alice.publicKey, prologue }).read(forged)).toThrow();
    // Another session's handshake does not verify in this one.
    const other = new Initiator({ s: alice, rs: bob.publicKey, prologue: Buffer.from("other") }).write(Buffer.from("{}"));
    expect(() => new Responder({ s: bob, rs: alice.publicKey, prologue }).read(other)).toThrow();
    const good = new Initiator({ s: alice, rs: bob.publicKey, prologue }).write(Buffer.from("{}"));
    good[good.length - 1]! ^= 1;
    expect(() => new Responder({ s: bob, rs: alice.publicKey, prologue }).read(good)).toThrow();
  });

  it("carries a stream across a lost socket: what was not acknowledged is sent again, and duplicates are dropped", () => {
    const alice = generateKeys();
    const bob = generateKeys();
    const prologue = Buffer.from("s");
    const initiator = new Initiator({ s: alice, rs: bob.publicKey, prologue });
    const responder = new Responder({ s: bob, rs: alice.publicKey, prologue });
    responder.read(initiator.write(Buffer.from("{}")));
    const answer = responder.write(Buffer.from("{}"));
    const read = initiator.read(answer.message);
    const got: string[] = [];
    let a: PeerStream;
    let b: PeerStream;
    // a's frames reach b only while `up`; b's reach a always.
    let up = true;
    const lost: Uint8Array[] = [];
    a = new PeerStream(read.transport, { data: () => {}, end: () => {}, reset: () => {} });
    b = new PeerStream(answer.transport, { data: (bytes) => got.push(bytes.toString()), end: () => got.push("<end>"), reset: () => {} });
    const first: Uint8Array[] = [];
    a.attach({ send: (frame) => (first.push(frame), up ? b.receive(frame) : lost.push(frame)) }, 0);
    b.attach({ send: (frame) => void a.receive(frame) }, 0);
    a.write(Buffer.from("one"));
    up = false;
    a.write(Buffer.from("two"));
    a.write(Buffer.from("three"));
    expect(got).toEqual(["one"]);
    // A new socket: b says what it has; a sends the rest again; the frames sent into the lost socket arriving late change nothing.
    a.detach();
    up = true;
    a.attach({ send: (frame) => void b.receive(frame) }, b.received);
    for (const frame of lost) expect(b.receive(frame)).toBe(true);
    a.end();
    expect(got).toEqual(["one", "two", "three", "<end>"]);
    // A frame changed on the way does not verify.
    const fresh = () => new PeerStream(answer.transport, { data: () => {}, end: () => {}, reset: () => {} });
    const data = first.find((frame) => frame[0] === 2)!;
    expect(fresh().receive(data)).toBe(true);
    const changed = Buffer.from(data);
    changed[changed.length - 1]! ^= 1;
    expect(fresh().receive(changed)).toBe(false);
    expect(parseFrame(new Uint8Array([9]))).toBeUndefined();
  });
});
