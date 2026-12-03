import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import type { EnvironmentNetwork, EnvironmentPeer } from "@hangar/protocol";
import { hostsLines, startNetworkAgent, withPeerBlock, type NetworkAgent } from "./network.ts";
import { assertionVerifier, startControl, type ControlServer } from "./server.ts";

/**
 * Two control runtimes in one network, as in two environments: each with its network agent, a fake broker that
 * hands each its peer (routes, tokens and key) and a relay standing in for the gateway, which can be restarted.
 * The application on one side reaches the other's published port by its loopback address, directly and through
 * the relay; the relay sees only ciphertext; a connection outlives the relay restarting.
 */

const ISSUER = "https://hangar.test";
const dir = mkdtempSync(join(tmpdir(), "hangar-network-"));
let key: CryptoKey;
let jwk: JWK;
const A = "env-neta";
const B = "env-netb";
const C = "env-netc";

const sign = (aud: string, sub: string, control = "peer") =>
  new SignJWT({ runtime: "control", upstream: "http://x", control }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer(ISSUER).setAudience(aud).setSubject(sub).setExpirationTime("5m").sign(key);

/** A stand-in for the gateway: takes a bearer token, proxies a WebSocket to an upstream, with the token as the assertion. Records what it carries. */
function relay(port: number, upstreamOf: (envId: string) => string) {
  const seen: Buffer[] = [];
  const opens: string[] = [];
  const server = Bun.serve<{ envId: string; token: string; up?: WebSocket; queue: (string | ArrayBuffer)[] }>({
    port,
    hostname: "127.0.0.1",
    fetch(request, srv) {
      const envId = new URL(request.url).pathname.split("/")[2]!;
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "") || (request.headers.get("x-hangar-token") ?? "");
      return srv.upgrade(request, { data: { envId, token, queue: [] } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        const up = new WebSocket(upstreamOf(ws.data.envId), { headers: { "x-hangar-assertion": ws.data.token } } as never);
        up.binaryType = "arraybuffer";
        ws.data.up = up;
        up.onopen = () => {
          for (const message of ws.data.queue.splice(0)) up.send(message);
        };
        up.onmessage = (event) => {
          seen.push(Buffer.from(event.data as ArrayBuffer));
          ws.send(event.data as ArrayBuffer);
        };
        up.onclose = () => ws.close();
      },
      message(ws, message) {
        if (typeof message === "string") opens.push(message);
        else seen.push(Buffer.from(message));
        const data = typeof message === "string" ? message : (message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength) as ArrayBuffer);
        if (ws.data.up?.readyState === WebSocket.OPEN) ws.data.up.send(data);
        else ws.data.queue.push(data);
      },
      close(ws) {
        ws.data.up?.close();
      },
    },
  });
  return { server, seen, opens, url: `ws://127.0.0.1:${port}` };
}

interface Side {
  envId: string;
  control: ControlServer;
  agent: NetworkAgent;
  hosts: string;
}

let echo: NetServer;
let echoPort = 0;
let closedPort = 0;
/** A published port that writes as fast as it may (1 MiB chunks), counting what it pushed. */
let firePort = 0;
let fireBytes = 0;
let relayPort = 0;
let gateway: ReturnType<typeof relay>;
let broker: ReturnType<typeof Bun.serve>;
const sides = new Map<string, Side>();
const keysSeen = new Map<string, string>();
/** Which peers get direct routes. */
let direct = true;
let published: Record<string, number[]> = {};
/** Per answering environment: which of its ports its peer may reach (`allowed`, per network); absent, `published`. */
const allowedFor: Record<string, number[] | undefined> = {};
const members = [A, B];

async function networkFor(envId: string): Promise<EnvironmentNetwork> {
  const peers: EnvironmentPeer[] = [];
  let index = 0;
  for (const other of members.includes(envId) ? members : []) {
    if (other === envId) continue;
    const controlUrl = `ws://127.0.0.1:${sides.get(other)?.control.port ?? 1}`;
    const token = await sign(other, `env:${envId}`);
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    peers.push({
      envId: other,
      network: "staging",
      host: `${other}.staging.hangar`,
      address: `127.77.${envId === A ? 1 : 2}.${++index}`,
      ports: published[other] ?? [],
      ...(allowedFor[envId] ? { allowed: allowedFor[envId] } : {}),
      ...(keysSeen.has(other) ? { key: keysSeen.get(other)! } : {}),
      relay: { url: `${gateway.url}/e/${other}/control/`, token, expiresAt },
      direct: direct ? [{ url: controlUrl, token, expiresAt }] : [],
    });
  }
  return { envId, networks: ["staging"], published: published[envId] ?? [], peers, refreshSeconds: 1 };
}

async function side(envId: string): Promise<Side> {
  const hosts = join(dir, `hosts-${envId}`);
  writeFileSync(hosts, "127.0.0.1\tlocalhost\n");
  const agent = startNetworkAgent({
    access: () => ({ url: `http://127.0.0.1:${broker.port}`, token: `hgv_${envId}` }),
    stateDir: join(dir, envId, "network"),
    systemHosts: hosts,
    identityDir: join(dir, envId, "identity"),
    directTimeoutMs: 500,
  });
  const control = startControl({
    port: 0,
    hostname: "127.0.0.1",
    verify: assertionVerifier({ issuer: ISSUER, audience: envId, keys: [jwk] }),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
    cwd: dir,
    shell: "/bin/sh",
    peers: agent.directory,
  });
  return { envId, control, agent, hosts };
}

/** Write, then read until `want` has come back. */
async function roundTrip(socket: Socket, text: string): Promise<string> {
  let got = "";
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no echo of ${text}; got ${got}`)), 10_000);
    const onData = (chunk: Buffer) => {
      got += chunk.toString();
      if (got.includes(text)) {
        clearTimeout(timer);
        socket.off("data", onData);
        resolve();
      }
    };
    socket.on("data", onData);
  });
  socket.write(text);
  await done;
  return got;
}

const dial = (host: string, port: number) =>
  new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host, port }, () => resolve(socket));
    socket.once("error", reject);
  });

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const reports: { envId: string; items: unknown[] }[] = [];

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" };
  echo = createServer((socket) => socket.pipe(socket));
  const fire = createServer((socket) => {
    socket.on("error", () => {});
    const chunk = Buffer.alloc(1 << 20, 120);
    const pump = () => {
      while (!socket.destroyed && socket.write(chunk)) fireBytes += chunk.length;
      if (!socket.destroyed) fireBytes += chunk.length;
    };
    socket.on("drain", pump);
    pump();
  });
  await new Promise<void>((resolve) => fire.listen(0, "127.0.0.1", resolve));
  firePort = (fire.address() as { port: number }).port;
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = (echo.address() as { port: number }).port;
  const spare = createServer();
  await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
  closedPort = (spare.address() as { port: number }).port;
  await new Promise<void>((resolve) => spare.close(() => resolve()));
  published = { [B]: [echoPort, closedPort, firePort] };
  broker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const envId = (request.headers.get("authorization") ?? "").replace(/^Bearer hgv_/, "");
      const path = new URL(request.url).pathname;
      if (path === "/v1/environment/network" && request.method === "PUT") {
        keysSeen.set(envId, ((await request.json()) as { key: string }).key);
        return new Response(null, { status: 204 });
      }
      if (path === "/v1/environment/network") return Response.json(await networkFor(envId));
      if (path === "/v1/environment/network/paths") {
        reports.push({ envId, items: ((await request.json()) as { items: unknown[] }).items });
        return new Response(null, { status: 204 });
      }
      if (path === "/v1/environment/identity-token") return Response.json({ token: `id-token-for-${envId}`, expiresAt: new Date(Date.now() + 900_000).toISOString() });
      return new Response("no", { status: 404 });
    },
  });
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  relayPort = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  gateway = relay(relayPort, (envId) => `ws://127.0.0.1:${sides.get(envId)!.control.port}`);
  sides.set(B, await side(B));
  sides.set(A, await side(A));
  // Both have registered their keys and learned each other's.
  await until("both sides to know each other's key", async () => {
    for (const each of sides.values()) await each.agent.refresh().catch(() => undefined);
    return [...sides.values()].every((each) => each.agent.peers().every((peer) => !!peer.key));
  });
});

afterAll(async () => {
  for (const each of sides.values()) {
    await each.agent.stop();
    await each.control.stop();
  }
  gateway.server.stop(true);
  broker.stop(true);
  echo.close();
});

describe("environment networks between two control runtimes", () => {
  it("reaches a peer's published port at its loopback address, directly, and writes the names", async () => {
    const peer = sides.get(A)!.agent.peers()[0]!;
    const socket = await dial(peer.address, echoPort);
    expect(await roundTrip(socket, "hello over the direct path")).toBe("hello over the direct path");
    socket.destroy();
    await until("the path to be reported", () => reports.some((report) => report.envId === A));
    expect(sides.get(A)!.agent.paths()[B]).toBe("direct");
    // Names: the hosts file HANGAR_PEERS names, and /etc/hosts' managed block when it may be written.
    expect(readFileSync(sides.get(A)!.agent.hostsFile, "utf8")).toBe(`${peer.address}\t${B}.staging.hangar\n`);
    expect(readFileSync(sides.get(A)!.hosts, "utf8")).toContain(`${peer.address}\t${B}.staging.hangar`);
    expect(readFileSync(sides.get(A)!.hosts, "utf8")).toStartWith("127.0.0.1\tlocalhost\n");
    // The identity token is kept fresh beside it.
    await until("the identity token", () => {
      try {
        return readFileSync(join(dir, A, "identity", "token"), "utf8") === `id-token-for-${A}`;
      } catch {
        return false;
      }
    });
  });

  it("goes through the relay when no direct address answers, which sees only ciphertext, and survives the relay restarting", async () => {
    direct = false;
    await sides.get(A)!.agent.refresh();
    // A path that answered before is tried first only while it is offered.
    const peer = sides.get(A)!.agent.peers()[0]!;
    gateway.seen.length = 0;
    const socket = await dial(peer.address, echoPort);
    const secret = "the-plaintext-marker-1234567890";
    expect(await roundTrip(socket, `${secret}-before`)).toContain(`${secret}-before`);
    expect(sides.get(A)!.agent.paths()[B]).toBe("relay");
    // The relay carried bytes, and none of them are the plaintext, nor the port in the open message.
    const carried = Buffer.concat(gateway.seen);
    expect(carried.length).toBeGreaterThan(secret.length);
    expect(carried.includes(Buffer.from(secret))).toBe(false);
    expect(gateway.opens.join("")).not.toContain(String(echoPort));

    // The gateway goes away and comes back on the same address; the application's connection stays open.
    gateway.server.stop(true);
    await Bun.sleep(300);
    gateway = relay(relayPort, (envId) => `ws://127.0.0.1:${sides.get(envId)!.control.port}`);
    const after = await roundTrip(socket, `${secret}-after-restart`);
    expect(after).toContain(`${secret}-after-restart`);
    expect(socket.destroyed).toBe(false);
    // And again while the relay is down: what is written waits, then arrives once it is back.
    gateway.server.stop(true);
    const pending = roundTrip(socket, "written-while-down");
    await Bun.sleep(500);
    gateway = relay(relayPort, (envId) => `ws://127.0.0.1:${sides.get(envId)!.control.port}`);
    expect(await pending).toContain("written-while-down");
    socket.end();
    direct = true;
  });

  it("refuses a port that is not published, and an environment that is not a member", async () => {
    const peer = sides.get(A)!.agent.peers()[0]!;
    // Published but nothing listens: the connection is closed, not left hanging.
    const closed = await dial(peer.address, closedPort);
    await until("the connection to a port nothing listens on to close", () => closed.destroyed || closed.readableEnded, 5000);
    closed.destroy();
    // Not a member: B's runtime does not know C's key, so its handshake fails.
    const token = await sign(B, `env:${C}`);
    const { openControl } = await import("@hangar/core");
    const { generateKeys, Initiator } = await import("./noise.ts");
    const { helloFrame, peerPrologue } = await import("./peer.ts");
    let error = "";
    const session = "c".repeat(24);
    const conn = openControl({
      url: `ws://127.0.0.1:${sides.get(B)!.control.port}`,
      headers: { "x-hangar-assertion": token },
      open: { type: "peer", session },
      handlers: {
        opened: () => conn.write(helloFrame(new Initiator({ s: generateKeys(), rs: Buffer.from(keysSeen.get(B)!, "base64url"), prologue: peerPrologue(session) }).write(Buffer.from(JSON.stringify({ port: echoPort }))))),
        error: (e) => (error = e.message),
      },
    });
    await conn.closed;
    expect(error).toContain("not in a network with this one");
    // A person's token opens no peer channel, and a peer's token nothing else.
    let refused = "";
    const person = openControl({ url: `ws://127.0.0.1:${sides.get(B)!.control.port}`, headers: { "x-hangar-assertion": await sign(B, "alice", "") }, open: { type: "peer", session }, handlers: { error: (e) => (refused = e.message) } });
    await person.closed;
    expect(refused).not.toBe("");
    let shell = "";
    const asPeer = openControl({ url: `ws://127.0.0.1:${sides.get(B)!.control.port}`, headers: { "x-hangar-assertion": await sign(B, `env:${A}`) }, open: { type: "shell" }, handlers: { error: (e) => (shell = e.message) } });
    await asPeer.closed;
    expect(shell).toContain("only open a peer channel");
  });

  it("keeps /etc/hosts' own lines and replaces only its block", () => {
    const peers = [{ envId: B, network: "n", host: "b.n.hangar", address: "127.77.0.1", ports: [], direct: [] }];
    const once = withPeerBlock("127.0.0.1 localhost\n", hostsLines(peers));
    const twice = withPeerBlock(`${once}10.0.0.1 other\n`, hostsLines([{ ...peers[0]!, address: "127.77.0.2" }]));
    expect(twice).toBe("127.0.0.1 localhost\n10.0.0.1 other\n# hangar network peers: begin (written by Hangar's control runtime)\n127.77.0.2\tb.n.hangar\n# hangar network peers: end\n");
    expect(withPeerBlock(twice, [])).toBe("127.0.0.1 localhost\n10.0.0.1 other\n");
  });
});

/** Review round 1 (rv-w6-4b-sec T1-T3, T5): removal cuts, backpressure, and what the path cannot forge. */
describe("what a peer channel holds to", () => {
  it("cuts an open direct connection when its environment is taken out of the network (T1)", async () => {
    direct = true;
    gateway.server.stop(true);
    await sides.get(A)!.agent.refresh();
    const peer = sides.get(A)!.agent.peers()[0]!;
    const socket = await dial(peer.address, echoPort);
    expect(await roundTrip(socket, "before-removal")).toContain("before-removal");
    expect(sides.get(A)!.agent.paths()[B]).toBe("direct");
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    // A is taken out: each side learns it at its next refresh, and what is open between them ends.
    members.splice(0, 1);
    try {
      for (const each of sides.values()) await each.agent.refresh();
      await Promise.race([closed, Bun.sleep(5000).then(() => Promise.reject(new Error("the connection outlived the removal")))]);
      expect(await dial(peer.address, echoPort).then(() => "connected", () => "refused")).toBe("refused");
    } finally {
      members.unshift(A);
      gateway = relay(relayPort, (envId) => `ws://127.0.0.1:${sides.get(envId)!.control.port}`);
      for (const each of sides.values()) await each.agent.refresh();
    }
  }, 30_000);

  it("refuses to resume a channel for an environment taken out while its socket was down (T5)", async () => {
    const { openControl } = await import("@hangar/core");
    const { Initiator, keysFromPrivate } = await import("./noise.ts");
    const { helloFrame, peerPrologue, parseFrame, PeerStream } = await import("./peer.ts");
    await until("peers again", () => sides.get(B)!.agent.peers().length === 1);
    const aKeys = keysFromPrivate(readFileSync(join(dir, A, "network", "key")));
    const session = "s".repeat(24);
    const token = await sign(B, `env:${A}`);
    const initiator = new Initiator({ s: aKeys, rs: Buffer.from(keysSeen.get(B)!, "base64url"), prologue: peerPrologue(session) });
    let stream: InstanceType<typeof PeerStream> | undefined;
    const got: string[] = [];
    let conn = openControl({
      url: `ws://127.0.0.1:${sides.get(B)!.control.port}`,
      headers: { "x-hangar-assertion": token },
      open: { type: "peer", session },
      handlers: {
        opened: () => conn.write(helloFrame(initiator.write(Buffer.from(JSON.stringify({ port: echoPort }))))),
        stdout: (payload) => {
          const parsed = parseFrame(payload);
          if (parsed?.kind === "hello") {
            stream = new PeerStream(initiator.read(parsed.message).transport, { data: (b) => got.push(b.toString()), end: () => {}, reset: () => {} });
            stream.attach({ send: (f) => conn.write(f) });
          } else stream?.receive(payload);
        },
        error: () => {},
      },
    });
    await until("the handshake", () => !!stream, 5000);
    stream!.write(Buffer.from("one"));
    await until("the echo of one", () => got.join("").includes("one"), 5000);
    conn.close();
    await conn.closed;
    stream!.detach();
    members.splice(0, 1);
    try {
      await sides.get(B)!.agent.refresh();
      expect(sides.get(B)!.agent.peers()).toEqual([]);
      // The same, still valid token: the resume is refused, and nothing more reaches the port.
      let error = "";
      conn = openControl({
        url: `ws://127.0.0.1:${sides.get(B)!.control.port}`,
        headers: { "x-hangar-assertion": token },
        open: { type: "peer", session, received: stream!.received },
        handlers: { stdout: (payload) => void stream!.receive(payload), error: (e) => (error = e.message) },
      });
      await conn.closed;
      expect(error).toMatch(/no longer reach this port|gone/);
      stream!.write(Buffer.from("two-after-removal"));
      await Bun.sleep(300);
      expect(got.join("")).not.toContain("two-after-removal");
    } finally {
      members.unshift(A);
      for (const each of sides.values()) await each.agent.refresh();
    }
  }, 30_000);

  it("keeps memory bounded when the local application does not read (T2)", async () => {
    await until("the peer known again", () => sides.get(A)!.agent.peers()[0]?.ports.includes(firePort) ?? false);
    const peer = sides.get(A)!.agent.peers()[0]!;
    const socket = await dial(peer.address, firePort);
    socket.pause();
    const start = fireBytes;
    await Bun.sleep(1500);
    const early = fireBytes - start;
    await Bun.sleep(2500);
    const late = fireBytes - start;
    socket.destroy();
    // Without backpressure the port pushed gigabytes into the dialing runtime here; with it, the sender's window,
    // the held acknowledgements and the sockets' own buffers, a few tens of MiB, and nothing more once full.
    expect(late).toBeLessThan(64 << 20);
    expect(late - early).toBeLessThan(8 << 20);
  }, 30_000);

  it("drops nothing for an acknowledgement the path made up (T3)", async () => {
    const { generateKeys, Initiator, Responder } = await import("./noise.ts");
    const { PeerStream } = await import("./peer.ts");
    const { PEER_FRAME } = await import("@hangar/protocol");
    const ki = generateKeys();
    const kr = generateKeys();
    const i = new Initiator({ s: ki, rs: kr.publicKey, prologue: Buffer.from("p") });
    const r = new Responder({ s: kr, rs: ki.publicKey, prologue: Buffer.from("p") });
    r.read(i.write(Buffer.from("{}")));
    const { message, transport: rt } = r.write(Buffer.from("{}"));
    const { transport: it2 } = i.read(message);
    const got: string[] = [];
    const sender = new PeerStream(rt, { data: () => {}, end: () => {}, reset: () => {} });
    const receiver = new PeerStream(it2, { data: (b) => got.push(b.toString()), end: () => {}, reset: () => {} });
    sender.write(Buffer.from("record-0"));
    sender.write(Buffer.from("record-1"));
    const unacked = sender.unackedBytes;
    // The old, plaintext form, and a sealed-looking one with junk: neither verifies, and nothing is dropped.
    const forged = Buffer.alloc(9 + 24);
    forged[0] = PEER_FRAME.ack;
    forged.writeBigUInt64BE(1000n, 1);
    expect(sender.receive(forged.subarray(0, 9))).toBe(false);
    expect(sender.receive(forged)).toBe(false);
    expect(sender.unackedBytes).toBe(unacked);
    // A resume's count is a hint: attaching sends everything again, and the receiver has it all, in order.
    sender.attach({ send: (frame) => void receiver.receive(frame) });
    sender.write(Buffer.from("record-2"));
    expect(got).toEqual(["record-0", "record-1", "record-2"]);
    // The receiver's real, sealed acknowledgement does drop them.
    receiver.attach({ send: (frame) => void sender.receive(frame) });
    expect(sender.unackedBytes).toBe(0);
  });
});

describe("ports published per network (review S4)", () => {
  it("are refused to a peer whose shared network they were not published to, by the answering side", async () => {
    await until("the peer known again", () => sides.get(A)!.agent.peers()[0]?.ports.includes(echoPort) ?? false);
    const peer = sides.get(A)!.agent.peers()[0]!;
    // B published echoPort to another network: what A shares with it says A may reach none of B's ports.
    allowedFor[B] = [];
    try {
      await sides.get(B)!.agent.refresh();
      const socket = await dial(peer.address, echoPort);
      const answer = await roundTrip(socket, "not-for-this-network").catch(() => "");
      expect(answer).not.toContain("not-for-this-network");
      socket.destroy();
      // Published to the network they share, it is reached.
      allowedFor[B] = [echoPort];
      await sides.get(B)!.agent.refresh();
      const again = await dial(peer.address, echoPort);
      expect(await roundTrip(again, "for-this-network")).toContain("for-this-network");
      again.destroy();
    } finally {
      delete allowedFor[B];
      await sides.get(B)!.agent.refresh();
    }
  }, 30_000);
});
