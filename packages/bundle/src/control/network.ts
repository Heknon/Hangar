import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  EnvironmentNetwork,
  IDENTITY_DEFAULT_AUDIENCE,
  IDENTITY_REFRESH_SECONDS,
  IdentityTokenResponse,
  type EnvironmentPeer,
  type NetworkPath,
  type PeerNames,
  type PeerRoute,
} from "@hangar/protocol";
import { openControl, type ControlConnection } from "@hangar/core";
import { exportPrivate, generateKeys, Initiator, keysFromPrivate, type KeyPair } from "./noise.ts";
import { deliver, parseFrame, peerPrologue, PeerStream, helloFrame, type PeerAnswer, type PeerDirectory } from "./peer.ts";

/**
 * The control runtime's side of environment networks (next.md section 19): it registers its Noise key with the
 * broker, keeps its peers (names, loopback addresses, published ports, keys, routes) in step, listens on each
 * peer's address and published ports, and carries every connection to the peer's control runtime, directly when
 * a private network both share answers, else through the gateway's relay, resuming across relay reconnects. It
 * also keeps a fresh workload identity token in the environment. Runs as the environment's user, never root:
 * binding 127.77.x.y needs none, and /etc/hosts is written only when the environment let this user write it.
 */

export interface BrokerAccess {
  url: string;
  token: string;
}

export interface NetworkAgentOptions {
  /** The environment's broker credential (re-read each time: every start rewrites it). */
  access: () => BrokerAccess | undefined;
  /** Where the key and the peers' hosts file are kept (`/run/hangar/network`). */
  stateDir: string;
  /** The system's hosts file, written when this user may write it. */
  systemHosts?: string;
  /** Where the identity token is kept fresh (`/run/hangar/identity`); without it, no token is kept. */
  identityDir?: string | undefined;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  /** How long a direct address gets to answer before the next route is tried. */
  directTimeoutMs?: number;
  /** How long a connection whose socket ended keeps trying to reattach. */
  reattachMs?: number;
  /** The address listeners bind and dials go to, for tests: the peers' loopback addresses by default. */
  bindAddress?: (peer: EnvironmentPeer) => string;
}

const HOSTS_BEGIN = "# hangar network peers: begin (written by Hangar's control runtime)";
const HOSTS_END = "# hangar network peers: end";

/** /etc/hosts with the managed block replaced by `lines` (or removed when there are none). */
export function withPeerBlock(current: string, lines: string[]): string {
  const start = current.indexOf(HOSTS_BEGIN);
  const end = current.indexOf(HOSTS_END);
  const outside = start >= 0 && end > start ? current.slice(0, start) + current.slice(end + HOSTS_END.length).replace(/^\n/, "") : current;
  const base = outside.endsWith("\n") || !outside ? outside : `${outside}\n`;
  return lines.length ? `${base}${HOSTS_BEGIN}\n${lines.join("\n")}\n${HOSTS_END}\n` : base;
}

/** The hosts lines for these peers: one per address, every name it has. */
export function hostsLines(peers: readonly EnvironmentPeer[]): string[] {
  return peers.map((peer) => `${peer.address}\t${peer.host}`);
}

interface PathSeen {
  path: NetworkPath;
  latencyMs?: number;
  reason?: string;
  /** The route that answered, tried first next time. */
  url: string;
  reported: boolean;
}

export function startNetworkAgent(options: NetworkAgentOptions) {
  const log = options.log ?? (() => {});
  const fetchImpl = options.fetch ?? fetch;
  const directTimeoutMs = options.directTimeoutMs ?? 2000;
  const reattachMs = options.reattachMs ?? 3 * 60_000;
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const keyFile = join(options.stateDir, "key");
  const hostsFile = join(options.stateDir, "hosts");
  let keys: KeyPair;
  try {
    keys = keysFromPrivate(readFileSync(keyFile));
  } catch {
    keys = generateKeys();
    writeFileSync(keyFile, exportPrivate(keys), { mode: 0o600 });
  }
  let state: EnvironmentNetwork | undefined;
  let joined = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Map<string, Server>();
  const paths = new Map<string, PathSeen>();
  const outbound = new Set<Outbound>();
  const changeListeners: (() => void)[] = [];
  const names: PeerNames = canWrite(options.systemHosts) ? "hosts" : "file";

  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const access = options.access();
    if (!access) throw new Error("no broker credential in this environment yet");
    const response = await fetchImpl(`${access.url.replace(/\/$/, "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${access.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`the broker answered ${response.status} to ${method} ${path}`);
    return response.status === 204 ? undefined : response.json();
  };

  const peerOf = (envId: string) => state?.peers.find((peer) => peer.envId === envId && peer.key);
  // A port published to one network is open to that network's members only: each peer entry (one per network the
  // pair shares) says which of ours it may reach (a broker from before says `published` for all).
  const reaches = (envId: string, port: number) => !!state?.peers.some((peer) => peer.envId === envId && peer.key && (peer.allowed ?? state!.published).includes(port));

  const directory: PeerDirectory = {
    keys: () => keys,
    async keyOf(envId) {
      if (!peerOf(envId)) await refresh().catch(() => undefined);
      const key = peerOf(envId)?.key;
      return key ? Buffer.from(key, "base64url") : undefined;
    },
    async allows(envId, port) {
      if (!reaches(envId, port)) await refresh().catch(() => undefined);
      return reaches(envId, port);
    },
    permits: reaches,
    onChange: (listener) => void changeListeners.push(listener),
  };

  const writeHosts = (peers: EnvironmentPeer[]) => {
    const lines = hostsLines(peers);
    writeFileSync(hostsFile, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o644 });
    if (names !== "hosts" || !options.systemHosts) return;
    try {
      const current = readFileSync(options.systemHosts, "utf8");
      const next = withPeerBlock(current, lines);
      // In place: /etc/hosts is often a bind mount, which a rename would not replace.
      if (next !== current) writeFileSync(options.systemHosts, next);
    } catch (error) {
      log(`hangar: could not write the peers' names to ${options.systemHosts}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
  };

  const reconcile = (next: EnvironmentNetwork) => {
    state = next;
    const wanted = new Map<string, EnvironmentPeer>();
    for (const peer of next.peers) for (const port of peer.ports) wanted.set(`${options.bindAddress?.(peer) ?? peer.address}:${port}`, peer);
    for (const [key, server] of listeners) {
      if (wanted.has(key)) continue;
      server.close();
      listeners.delete(key);
    }
    for (const [key, peer] of wanted) {
      if (listeners.has(key)) continue;
      const index = key.lastIndexOf(":");
      const host = key.slice(0, index);
      const port = Number(key.slice(index + 1));
      const server = createServer({ pauseOnConnect: true }, (socket) => {
        const current = state?.peers.find((each) => each.envId === peer.envId && each.ports.includes(port));
        if (!current) return void socket.destroy();
        new Outbound(current.envId, port, socket).start();
      });
      server.on("error", (error: NodeJS.ErrnoException) => {
        log(`hangar: could not listen for a peer on one of its ports: ${error.code ?? "error"}`);
        listeners.delete(key);
      });
      server.listen(port, host);
      listeners.set(key, server);
    }
    writeHosts(next.peers);
    // A peer taken out of the network, or a port it no longer publishes: connections already open to it are cut,
    // direct ones included (the gateway cuts relayed ones too), and the answering side does the same.
    for (const each of [...outbound]) {
      if (!next.peers.some((peer) => peer.envId === each.envId && peer.ports.includes(each.port))) each.stop();
    }
    for (const listener of changeListeners) listener();
  };

  const refresh = async () => {
    reconcile(EnvironmentNetwork.parse(await call("GET", "/v1/environment/network")));
  };

  const report = async () => {
    const items = [...paths].filter(([, seen]) => !seen.reported).map(([envId, seen]) => ({ envId, path: seen.path, ...(seen.latencyMs !== undefined ? { latencyMs: Math.round(seen.latencyMs) } : {}), ...(seen.reason ? { reason: seen.reason } : {}) }));
    if (!items.length) return;
    await call("POST", "/v1/environment/network/paths", { items });
    for (const item of items) paths.get(item.envId)!.reported = true;
  };

  let lastError = "";
  const loop = async () => {
    if (stopped) return;
    let wait = 5;
    try {
      if (!joined) {
        await call("PUT", "/v1/environment/network", { key: keys.publicKey.toString("base64url"), names });
        joined = true;
      }
      await refresh();
      await report().catch(() => undefined);
      wait = state?.refreshSeconds ?? 15;
      lastError = "";
    } catch (error) {
      // Once per kind of failure, not every few seconds.
      const text = (error as Error).message;
      if (text !== lastError) log(`hangar: could not reach the broker for this environment's networks (${text}); trying again`);
      lastError = text;
      wait = Math.min(60, wait * 2);
    }
    if (!stopped) timer = setTimeout(() => void loop(), wait * 1000);
  };

  // ---- identity: a fresh token at identityDir/token ----
  let identityTimer: ReturnType<typeof setTimeout> | undefined;
  const identity = async () => {
    if (stopped || !options.identityDir) return;
    let wait = 30;
    try {
      const answer = IdentityTokenResponse.parse(await call("POST", "/v1/environment/identity-token", { audience: IDENTITY_DEFAULT_AUDIENCE }));
      mkdirSync(options.identityDir, { recursive: true, mode: 0o700 });
      const file = join(options.identityDir, "token");
      writeFileSync(`${file}.new`, answer.token, { mode: 0o600 });
      // A reader never sees half a token.
      renameSync(`${file}.new`, file);
      wait = Math.max(30, (Date.parse(answer.expiresAt) - Date.now()) / 1000 - IDENTITY_REFRESH_SECONDS);
    } catch (error) {
      log(`hangar: could not refresh the identity token (${(error as Error).message}); trying again`);
    }
    if (!stopped) identityTimer = setTimeout(() => void identity(), wait * 1000);
  };

  // ---- one application connection to a peer's published port ----
  class Outbound {
    readonly session = randomBytes(18).toString("base64url");
    stream: PeerStream | undefined;
    conn: ControlConnection | undefined;
    finished = false;
    deadline = 0;
    readonly envId: string;
    readonly port: number;
    readonly socket: Socket;
    constructor(envId: string, port: number, socket: Socket) {
      this.envId = envId;
      this.port = port;
      this.socket = socket;
    }

    /** Routes best first: the one that answered last time, then the direct addresses, then the relay. */
    routes(): { route: PeerRoute; path: NetworkPath }[] {
      const peer = peerOf(this.envId);
      if (!peer) return [];
      const all = [...peer.direct.map((route) => ({ route, path: "direct" as const })), ...(peer.relay ? [{ route: peer.relay, path: "relay" as const }] : [])];
      const last = paths.get(this.envId)?.url;
      return [...all.filter((each) => each.route.url === last), ...all.filter((each) => each.route.url !== last)];
    }

    start() {
      outbound.add(this);
      this.socket.on("error", () => {});
      this.socket.on("data", (chunk: Buffer) => this.stream?.write(chunk));
      this.socket.on("end", () => this.stream?.end());
      this.socket.on("close", () => {
        if (!this.stream) this.stop();
      });
      void this.handshake(this.routes(), []);
    }

    /** Dial each route in turn until one completes the handshake. */
    async handshake(routes: { route: PeerRoute; path: NetworkPath }[], failures: string[]): Promise<void> {
      const next = routes[0];
      const peer = peerOf(this.envId);
      if (!next || !peer?.key || stopped) {
        log(`hangar: could not reach a peer's port ${this.port}${failures.length ? ` (${failures.join("; ")})` : ""}`);
        return this.stop();
      }
      const started = performance.now();
      const initiator = new Initiator({ s: keys, rs: Buffer.from(peer.key, "base64url"), prologue: peerPrologue(this.session) });
      let settled = false;
      const fail = (why: string) => {
        if (settled) return;
        settled = true;
        conn.close();
        void this.handshake(routes.slice(1), [...failures, `${next.path}: ${why}`]);
      };
      const timeout = next.path === "direct" ? setTimeout(() => fail("no answer in time"), directTimeoutMs) : undefined;
      const conn: ControlConnection = this.dial(next, undefined, {
        opened: () => conn.write(helloFrame(initiator.write(Buffer.from(JSON.stringify({ port: this.port }))))),
        stdout: (payload) => {
          if (this.stream && this.conn === conn) return this.frame(payload);
          const parsed = parseFrame(payload);
          if (parsed?.kind !== "hello" || settled) return;
          clearTimeout(timeout);
          settled = true;
          let answer: PeerAnswer;
          try {
            const read = initiator.read(parsed.message);
            answer = JSON.parse(read.payload.toString("utf8")) as PeerAnswer;
            if ("error" in answer) {
              log(`hangar: a peer refused a connection: ${answer.error}`);
              conn.close();
              return this.stop();
            }
            this.established(conn, read.transport);
          } catch {
            conn.close();
            return this.stop();
          }
          const latencyMs = performance.now() - started;
          const before = paths.get(this.envId);
          const reason = next.path === "relay" && failures.length ? failures.join("; ").slice(0, 300) : undefined;
          if (!before || before.path !== next.path || before.url !== next.route.url) {
            paths.set(this.envId, { path: next.path, latencyMs, url: next.route.url, reported: false, ...(reason ? { reason } : {}) });
            void report().catch(() => undefined);
          }
        },
        error: (error) => {
          clearTimeout(timeout);
          if (!settled) return fail(error.message.slice(0, 120));
        },
      });
    }

    dial(next: { route: PeerRoute; path: NetworkPath }, received: number | undefined, handlers: Parameters<typeof openControl>[0]["handlers"]): ControlConnection {
      const headers: Record<string, string> = next.path === "direct" ? { "x-hangar-assertion": next.route.token } : { authorization: `Bearer ${next.route.token}` };
      return openControl({ url: next.route.url, headers, open: { type: "peer", session: this.session, ...(received !== undefined ? { received } : {}) }, handlers });
    }

    established(conn: ControlConnection, transport: ConstructorParameters<typeof PeerStream>[0]) {
      this.conn = conn;
      this.stream = new PeerStream(transport, {
        data: (bytes) => {
          if (!deliver(this.stream!, this.socket, bytes)) this.stream?.reset("the application does not read what is sent"), this.stop();
        },
        end: () => void this.socket.end(),
        reset: () => this.stop(),
        pressure: (paused) => (paused ? this.socket.pause() : this.socket.resume()),
        finished: () => {
          this.finished = true;
          setTimeout(() => this.stop(), 500).unref?.();
        },
      });
      this.stream.attach({ send: (frame) => conn.write(frame) });
      this.watch(conn);
      this.socket.resume();
    }

    frame(payload: Uint8Array) {
      if (!this.stream) return;
      const parsed = parseFrame(payload);
      if (parsed?.kind === "resume" && this.conn) return this.stream.attach({ send: (frame) => this.conn!.write(frame) });
      if (!this.stream.receive(payload)) this.conn?.close();
    }

    /** When the socket under the stream ends before the stream does: reattach on a new one. */
    watch(conn: ControlConnection) {
      void conn.closed.then(() => {
        if (this.conn !== conn || this.finished || stopped || this.socket.destroyed) return;
        this.stream?.detach();
        this.conn = undefined;
        this.deadline ||= Date.now() + reattachMs;
        void this.reattach(250);
      });
    }

    async reattach(delayMs: number): Promise<void> {
      await Bun.sleep(delayMs);
      if (this.finished || stopped || this.socket.destroyed) return;
      if (Date.now() > this.deadline) {
        log("hangar: a peer connection could not be resumed in time; closing it");
        return this.stop();
      }
      const routes = this.routes();
      const attempt = async (index: number): Promise<boolean> => {
        const next = routes[index];
        if (!next) return false;
        const ok = await new Promise<boolean>((resolve) => {
          let done = false;
          const finish = (value: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(value);
          };
          const timer = setTimeout(() => (conn.close(), finish(false)), next.path === "direct" ? directTimeoutMs : 10_000);
          const conn = this.dial(next, this.stream!.received, {
            stdout: (payload) => {
              const parsed = parseFrame(payload);
              if (!done && parsed?.kind === "resume") {
                this.conn = conn;
                this.watch(conn);
                finish(true);
              }
              if (this.conn === conn) this.frame(payload);
            },
            error: (error) => {
              // The other side no longer has it: nothing to resume.
              if (error.code === "not_found") this.stop();
              finish(false);
            },
          });
        });
        return ok || attempt(index + 1);
      };
      if (await attempt(0)) {
        this.deadline = 0;
        return;
      }
      // Nothing answered (the gateway restarting): try again, with fresh routes after the next refresh.
      void this.reattach(Math.min(delayMs * 2, 2000));
    }

    stop() {
      if (!outbound.delete(this)) return;
      this.stream?.close();
      this.conn?.close();
      this.socket.destroy();
    }
  }

  void loop();
  void identity();

  return {
    directory,
    /** Where the peers' names are, as the broker is told. */
    names,
    hostsFile,
    /** Ask the broker now (tests; and a peer the runtime does not know yet). */
    refresh,
    peers: () => state?.peers ?? [],
    paths: () => Object.fromEntries([...paths].map(([envId, seen]) => [envId, seen.path])),
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(identityTimer);
      for (const each of [...outbound]) each.stop();
      for (const server of listeners.values()) server.close();
      listeners.clear();
    },
  };
}
export type NetworkAgent = ReturnType<typeof startNetworkAgent>;

function canWrite(path: string | undefined): boolean {
  if (!path || !existsSync(path)) return false;
  try {
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}
