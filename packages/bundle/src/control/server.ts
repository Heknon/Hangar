import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { constants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { createLocalJWKSet, createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWK } from "jose";
import {
  CONTROL_HEADER,
  CONTROL_MAX_FRAME,
  CONTROL_RUNTIME,
  CONTROL_SIGNALS,
  ControlOpen,
  PEER_CONTROL_SCOPE,
  PREVIEW_CONTROL_SCOPE,
  previewPort,
  type ControlContext,
  type ControlExit,
  type ControlPeer,
  type ControlMessage,
  type ControlRun,
  type ControlShell,
  type ControlTcp,
} from "@hangar/protocol";
import { CONTROL_CLOSE, decodeFrame, decodeResize, encodeFrame } from "@hangar/core";
import { requestSnapshot } from "../snapshot-requests.ts";
import { Responder } from "./noise.ts";
import { deliver, helloFrame, parseFrame, peerPrologue, PeerStream, resumeFrame, type PeerAnswer, type PeerDirectory } from "./peer.ts";
import { Ring } from "./ring.ts";

/**
 * The control runtime: `hangar shell`, `hangar run` and `hangar ssh` on every provider, with no root and no
 * sshd. It listens on one port inside the environment, which the gateway proxies like any runtime, and
 * accepts only connections that carry the gateway's assertion (a broker-signed JWT for this environment and
 * this runtime). It runs as the environment's user, so everything it starts does too. The protocol is in
 * docs/architecture.md, "The control runtime".
 */

export interface ControlLimits {
  /** Shells open at once, attached or waiting for their client to come back. */
  shells: number;
  /** What one user (the assertion's sub) may hold of each, so one user cannot take every slot. */
  perUser: { shells: number; runs: number; tcp: number };
  runs: number;
  tcp: number;
  /**
   * Tcp channels every share link's visitors (callers `link:<id>`) hold at once, all links together: they are
   * nobody the environment knows, and must never take the channels of the people who may connect.
   */
  linkTcp: number;
  /** Connections that have not yet said what they open. */
  pending: number;
  /** Of those, the most share links' visitors may hold: the rest stay for the people who may connect. */
  linkPending: number;
  /** A shell's output kept for a reconnect. */
  ringBytes: number;
  /** How long a shell without a client lives on for one to reattach. */
  reattachMs: number;
  /** Input queued for a process or port that does not read it, before the session is closed. */
  stdinBufferBytes: number;
  /** Input a shell has answered with no output at all (not even the echo), past which its client is let go: a paste into a program with echo off has to fit. */
  shellInputBytes: number;
  /** Output queued for a client before the source is paused. */
  highWaterBytes: number;
  /** How long a connection may take to send its open message. */
  openTimeoutMs: number;
  /** Peer channels (environment networks) open at once, and per peer environment. */
  peers: number;
  peersPerEnv: number;
  /** How long a peer channel whose socket ended waits for the dialing side to reattach (a relay reconnect). */
  peerReattachMs: number;
}

/** The caller a share link's visitor comes as (the broker's preview token for a link has sub `link:<id>`). */
const LINK_CALLER = "link:";

export const DEFAULT_LIMITS: ControlLimits = {
  shells: 16,
  perUser: { shells: 8, runs: 16, tcp: 32 },
  runs: 32,
  tcp: 64,
  linkTcp: 16,
  pending: 32,
  linkPending: 16,
  ringBytes: 256 * 1024,
  reattachMs: 10 * 60_000,
  stdinBufferBytes: 8 << 20,
  shellInputBytes: 64 << 20,
  highWaterBytes: 1 << 20,
  openTimeoutMs: 10_000,
  peers: 256,
  peersPerEnv: 128,
  peerReattachMs: 3 * 60_000,
};

/**
 * Who connected, from the assertion: the user, and what the token was minted for (`run` only, `context` and
 * `snapshot` for the broker, or `port`: a preview's, a tcp channel to `port` only).
 */
export interface Caller {
  sub: string;
  scope?: "run" | "context" | "snapshot" | "port" | "peer" | undefined;
  /** For `port`: the one port it may reach. */
  port?: number | undefined;
}
const SCOPES: readonly string[] = ["run", "context", "snapshot", PEER_CONTROL_SCOPE];
export type Verifier = (token: string) => Promise<Caller>;

/**
 * Checks the gateway's X-Hangar-Assertion: signed by the broker (its keys from inputs, else its JWKS URL),
 * issued by it, for this environment, and for the control runtime.
 */
export function assertionVerifier(options: { issuer: string; audience: string; jwksUrl?: string | undefined; keys?: JWK[] | undefined }): Verifier {
  const local = options.keys?.length ? createLocalJWKSet({ keys: options.keys }) : undefined;
  const remote = options.jwksUrl ? createRemoteJWKSet(new URL(options.jwksUrl)) : undefined;
  // exp is required: a token without one would never stop working.
  const check = { issuer: options.issuer, audience: options.audience, algorithms: ["ES256"], requiredClaims: ["exp"] };
  return async (token) => {
    let result;
    try {
      if (!local) throw new joseErrors.JWKSNoMatchingKey();
      result = await jwtVerify(token, local, check);
    } catch (error) {
      // A key the inputs do not have yet (the broker rotated it): the broker's JWKS knows it.
      if (!(error instanceof joseErrors.JWKSNoMatchingKey) || !remote) throw error;
      result = await jwtVerify(token, remote, check);
    }
    const { payload } = result;
    // A preview's token (runtime p<port>) reaches the runtime through the gateway's preview route, scoped to its port.
    const port = typeof payload.runtime === "string" ? previewPort(payload.runtime) : undefined;
    const preview = port !== undefined && payload.control === PREVIEW_CONTROL_SCOPE;
    if (payload.runtime !== CONTROL_RUNTIME && !preview) throw new Error("the token is for another runtime");
    if (typeof payload.sub !== "string" || !payload.sub) throw new Error("the token names no user");
    // A scope this runtime does not know is refused, never taken for no scope at all; `port` only with a preview's runtime.
    if (payload.control !== undefined && !SCOPES.includes(String(payload.control)) && !preview) throw new Error("the token has a scope this runtime does not know");
    if (preview) return { sub: payload.sub, scope: "port", port };
    const scope = payload.control as Caller["scope"];
    // A peer's token comes from another environment (`env:<envId>`), and a person's never may open a peer channel.
    if ((scope === PEER_CONTROL_SCOPE) !== payload.sub.startsWith("env:")) throw new Error("a peer channel's token names an environment, and only such a token opens one");
    return { sub: payload.sub, scope };
  };
}

export interface ControlOptions {
  port: number;
  hostname?: string;
  verify: Verifier;
  /** What runs and shells start with (the environment's variables, as login shells get them). */
  env: Record<string, string>;
  /** The workspace: where runs and shells start, and what a relative `cwd` is relative to. */
  cwd: string;
  /** The user's login shell. */
  shell: string;
  /** `setsid`, so the shell gets the PTY as its controlling terminal; without it, no job control. */
  setsid?: string | undefined;
  /** HANGAR_ACTIVITY_FILE: touched while a run runs, a shell is attached or a tcp channel moves bytes. */
  activityFile?: string | undefined;
  /** Where a rename pushed by the broker is written (`name`), for login shells started after it. */
  stateDir?: string | undefined;
  /** How long a snapshot the broker asks for may take before the answer is a failure. */
  snapshotTimeoutMs?: number;
  /** Environment networks: this runtime's key and who may reach which port (network.ts keeps it current). Without it, peer channels are refused. */
  peers?: PeerDirectory | undefined;
  limits?: Partial<ControlLimits>;
  activityIntervalMs?: number;
  /** The runtime's log (its own lines only; never what users run or see). */
  log?: (line: string) => void;
}

interface SocketData {
  caller: Caller;
  session?: Session;
  timer?: ReturnType<typeof setTimeout>;
}
type Ws = ServerWebSocket<SocketData>;

interface Session {
  kind: "run" | "shell" | "tcp" | "context" | "snapshot" | "peer";
  /** The user who opened it (the assertion's sub). */
  owner: string;
  frame(ws: Ws, channel: string, payload: Uint8Array): void;
  drain(ws: Ws): void;
  closed(ws: Ws): void;
  /** Counts as activity for the idle reaper right now. */
  busy(): boolean;
  stop(): void;
}

const signalNumber = (name: string) => constants.signals[`SIG${name}` as keyof typeof constants.signals] ?? 0;
const exitOf = (code: number | null, signal: NodeJS.Signals | string | number | null): ControlExit =>
  code !== null ? { code } : { code: 128 + signalNumber(String(signal).replace(/^SIG/, "")), ...(signal ? { signal: String(signal).replace(/^SIG/, "") } : {}) };

/** Variables that are the control runtime's own, not the user's. */
const OWN = ["PORT", "HOST", "HANGAR_RUNTIME", "HANGAR_ACTIVITY_FILE", "HANGAR_ASSERTION_KEYS"];
/** Unanswered shell input past which Ctrl-C and Ctrl-Z skip the terminal's queue (a stuck paste ahead of them). */
const BACKLOG_BYTES = 64 * 1024;
/** termios c_lflag ISIG on Linux: the terminal turns its interrupt and suspend characters into signals. */
const ISIG = 0x1;

/** The session and the terminal's foreground group from a /proc/<pid>/stat line (fields after the parenthesised name). */
export function parseStat(line: string): { session: number; tpgid: number } | undefined {
  const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
  // state ppid pgrp session tty_nr tpgid …
  const session = Number(fields[3]);
  const tpgid = Number(fields[5]);
  return Number.isInteger(session) && Number.isInteger(tpgid) ? { session, tpgid } : undefined;
}

/** VINTR, VSUSP and VEOF from `stty -g` (iflag:oflag:cflag:lflag:cc…, hex; Linux's c_cc order). */
export function sttyKeys(text: string): { intr: number; susp: number; eof: number } | undefined {
  const fields = text.trim().split(":");
  if (fields.length < 4 + 11) return undefined;
  const cc = (i: number) => parseInt(fields[4 + i]!, 16);
  const keys = { intr: cc(0), susp: cc(10), eof: cc(4) };
  return Object.values(keys).every((key) => Number.isInteger(key)) ? keys : undefined;
}

export function startControl(options: ControlOptions) {
  const limits: ControlLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const log = options.log ?? (() => {});
  const shells = new Map<string, ShellSession>();
  const live = new Set<Session>();
  let pending = 0;
  let linkPending = 0;
  const isLink = (caller: Caller) => caller.sub.startsWith(LINK_CALLER);
  /** A connection no longer pending: it said what it opens, or it went away. */
  const settle = (ws: { data: { caller: Caller } }) => {
    pending--;
    if (isLink(ws.data.caller)) linkPending--;
  };
  let lastBytes = 0;

  const childEnv = (extra: Record<string, string> = {}) => {
    const env: Record<string, string> = { ...options.env };
    for (const name of OWN) delete env[name];
    const renamed = options.stateDir ? readName(options.stateDir) : undefined;
    if (renamed) env.HANGAR_ENV_NAME = renamed;
    return { ...env, ...extra };
  };

  const touch = () => {
    if (!options.activityFile) return;
    try {
      writeFileSync(options.activityFile, `${new Date().toISOString()}\n`);
    } catch (error) {
      log(`hangar: could not touch the activity file: ${(error as Error).message}`);
    }
  };
  const activity = setInterval(() => {
    if ([...live].some((session) => session.busy()) || Date.now() - lastBytes < (options.activityIntervalMs ?? 30_000)) touch();
  }, options.activityIntervalMs ?? 30_000);
  activity.unref();

  const message = (ws: Ws, body: ControlMessage) => ws.send(encodeFrame("control", JSON.stringify(body)));
  const refuse = (ws: Ws, code: string, text: string, close: number = 1008) => {
    message(ws, { type: "error", code, message: text });
    ws.close(close, text.slice(0, 120));
  };
  const finish = (ws: Ws, exit: ControlExit) => {
    ws.send(encodeFrame("exit", JSON.stringify(exit)));
    ws.close(1000);
  };
  /** Send, splitting what does not fit one frame; true while the client keeps up. */
  const output = (ws: Ws, channel: "stdout" | "stderr", data: Uint8Array): boolean => {
    for (let at = 0; at < data.length; at += CONTROL_MAX_FRAME - 1) ws.send(encodeFrame(channel, data.subarray(at, at + CONTROL_MAX_FRAME - 1)));
    return ws.getBufferedAmount() < limits.highWaterBytes;
  };
  const count = (kind: Session["kind"], owner?: string) => [...live].filter((session) => session.kind === kind && (owner === undefined || session.owner === owner)).length;

  // ---- run: one command, no terminal ----
  const run = (ws: Ws, open: ControlRun): Session | undefined => {
    if (count("run") >= limits.runs) return void refuse(ws, "quota_exceeded", `this environment already runs ${limits.runs} commands`, CONTROL_CLOSE.limit);
    if (count("run", ws.data.caller.sub) >= limits.perUser.runs) return void refuse(ws, "quota_exceeded", `you already run ${limits.perUser.runs} commands in this environment`, CONTROL_CLOSE.limit);
    const cwd = open.cwd ? (isAbsolute(open.cwd) ? open.cwd : resolve(options.cwd, open.cwd)) : options.cwd;
    if (!isDirectory(cwd)) return void refuse(ws, "invalid_spec", `the working directory ${open.cwd} does not exist in the environment`);
    let child: ChildProcess;
    let client: Ws | undefined = ws;
    let timedOut = false;
    let done = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const group = (signal: string) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, `SIG${signal}` as NodeJS.Signals);
      } catch {
        // gone already
      }
    };
    const end = (signal: string, graceMs: number) => {
      group(signal);
      killTimer ??= setTimeout(() => group("KILL"), graceMs);
      killTimer.unref?.();
    };
    try {
      // Its own session and process group, so a signal or a timeout reaches everything it started.
      child = spawn(open.argv[0]!, open.argv.slice(1), { cwd, env: childEnv(open.env), stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (error) {
      output(ws, "stderr", new TextEncoder().encode(`hangar: cannot start ${open.argv[0]}: ${(error as Error).message}\n`));
      finish(ws, { code: 127 });
      return undefined;
    }
    const timeout = open.timeout ? setTimeout(() => ((timedOut = true), end("TERM", 5000)), open.timeout * 1000) : undefined;
    const pause = () => (child.stdout?.pause(), child.stderr?.pause());
    child.stdout?.on("data", (chunk: Buffer) => client && !output(client, "stdout", chunk) && pause());
    child.stderr?.on("data", (chunk: Buffer) => client && !output(client, "stderr", chunk) && pause());
    child.stdin?.on("error", () => {});
    let spawnError: Error | undefined;
    child.on("error", (error) => (spawnError = error));
    child.on("close", (code, signal) => {
      done = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      live.delete(session);
      if (!client) return;
      if (spawnError) {
        output(client, "stderr", new TextEncoder().encode(`hangar: cannot start ${open.argv[0]}: ${spawnError.message}\n`));
        return finish(client, { code: (spawnError as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 126 });
      }
      finish(client, { ...exitOf(code, signal), ...(timedOut ? { timedOut } : {}) });
    });
    const session: Session = {
      kind: "run",
      owner: ws.data.caller.sub,
      frame(socket, channel, payload) {
        if (channel === "stdin") {
          if (!child.stdin || child.stdin.destroyed) return;
          if (!payload.length) return void child.stdin.end();
          child.stdin.write(payload);
          if (child.stdin.writableLength > limits.stdinBufferBytes) {
            refuse(socket, "quota_exceeded", "the command does not read its input; closing", CONTROL_CLOSE.limit);
            end("HUP", 5000);
          }
        } else if (channel === "signal") {
          const name = new TextDecoder().decode(payload);
          if ((CONTROL_SIGNALS as readonly string[]).includes(name)) group(name);
        }
      },
      drain() {
        child.stdout?.resume();
        child.stderr?.resume();
      },
      closed() {
        // The client went away: the command goes too, as with a hung-up ssh session.
        client = undefined;
        if (!done) end("HUP", 5000);
      },
      busy: () => !done,
      stop: () => end("TERM", 2000),
    };
    message(ws, { type: "opened" });
    touch();
    return session;
  };

  // ---- shell: a login shell on a PTY, kept for a reconnect ----
  class ShellSession implements Session {
    readonly kind = "shell";
    readonly id = randomBytes(18).toString("base64url");
    readonly owner: string;
    readonly ring = new Ring(limits.ringBytes);
    attached: Ws | undefined;
    sent = 0;
    /** Input written since the shell last printed anything, whichever client sent it: what may be queued ahead of new input. */
    backlog = 0;
    /** Times that input went past the bound with no answer in between. */
    overBound = 0;
    exit: ControlExit | undefined;
    expiry: ReturnType<typeof setTimeout> | undefined;
    terminal: Bun.Terminal;
    proc: Bun.Subprocess;

    constructor(owner: string, open: ControlShell) {
      this.owner = owner;
      this.terminal = new Bun.Terminal({ cols: open.cols, rows: open.rows, data: (_terminal, data) => this.output(data) });
      const login = [options.shell, "-l"];
      const argv = options.setsid ? [options.setsid, "-c", ...login] : login;
      this.proc = Bun.spawn(argv, { terminal: this.terminal, cwd: options.cwd, env: childEnv({ TERM: "xterm-256color", SHELL: options.shell }) });
      void this.proc.exited.then(() => {
        // What the shell printed last can still be on its way from the PTY.
        setTimeout(() => {
          this.exit = exitOf(this.proc.exitCode, this.proc.signalCode);
          this.terminal.close();
          this.flush();
          if (!this.attached) this.expire(limits.reattachMs);
        }, 50);
      });
    }

    output(data: Uint8Array) {
      // The terminal beeping at a full input line (IMAXBEL) is not the shell answering.
      if (data.some((byte) => byte !== 7)) {
        this.backlog = 0;
        this.overBound = 0;
      }
      this.ring.write(data);
      this.flush();
    }

    /** Send what the client has not had yet, as far as it keeps up; then, once the shell is gone, the exit. */
    flush() {
      const ws = this.attached;
      if (!ws) return;
      while (this.sent < this.ring.end && ws.getBufferedAmount() < limits.highWaterBytes) {
        const chunk = this.ring.read(this.sent, 64 * 1024);
        // The client fell further behind than the ring holds (Bun's terminal cannot be paused): say what it lost.
        if (chunk.offset > this.sent) message(ws, { type: "dropped", from: this.sent, offset: chunk.offset });
        ws.send(encodeFrame("stdout", chunk.data));
        this.sent = chunk.offset + chunk.data.length;
      }
      if (this.exit && this.sent >= this.ring.end) {
        this.attached = undefined;
        finish(ws, this.exit);
        this.remove();
      }
    }

    attach(ws: Ws, open: ControlShell) {
      const previous = this.attached;
      if (previous && previous !== ws) {
        previous.data.session = undefined;
        refuse(previous, "conflict", "another client attached to this shell", CONTROL_CLOSE.replaced);
      }
      clearTimeout(this.expiry);
      this.attached = ws;
      const wanted = open.offset ?? this.ring.start;
      const from = Math.min(Math.max(wanted, this.ring.start), this.ring.end);
      this.sent = from;
      if (!this.exit) this.terminal.resize(open.cols, open.rows);
      message(ws, { type: "opened", session: this.id, offset: from, ...(wanted < from ? { truncated: true } : {}), reattachSeconds: Math.round(limits.reattachMs / 1000) });
      touch();
      this.flush();
    }

    expire(ms: number) {
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => this.stop(), ms);
      this.expiry.unref?.();
    }

    frame(ws: Ws, channel: string, payload: Uint8Array) {
      if (this.exit) return;
      if (channel === "stdin" && payload.length) {
        // Bun's terminal takes every write and queues what the PTY does not; it says nothing of how much, and a
        // WebSocket server cannot stop reading. So: input the shell answers with no output at all (not even the
        // echo) past a generous bound, for the shell whoever sent it, is input nobody reads. The first time,
        // the client is told and let go and the shell stays for a reattach; still over it, the shell is ended.
        // With ISIG on, the terminal's interrupt, suspend and end-of-file characters alone never count, and
        // behind a backlog interrupt and suspend go at once as the signals the terminal would send.
        const lone = payload.length === 1 ? payload[0]! : undefined;
        const keys = lone !== undefined && this.backlog > BACKLOG_BYTES ? this.signalKeys() : undefined;
        if (keys && lone === keys.intr && this.signalForeground("SIGINT")) return;
        if (keys && lone === keys.susp && this.signalForeground("SIGTSTP")) return;
        const control = lone !== undefined && (keys ? [keys.intr, keys.susp, keys.eof].includes(lone) : lone === 3 || lone === 4 || lone === 26) && (this.terminal.localFlags & ISIG) !== 0;
        if (!control) this.backlog += payload.length;
        if (this.backlog > limits.shellInputBytes) {
          if (++this.overBound >= 2) {
            // It never read what it was given, through another connection either: end it, and say why.
            this.output(new TextEncoder().encode(`\r\n[hangar: the shell did not read ${limits.shellInputBytes >> 20} MiB of its input, across connections, so it was ended; hangar shell opens a new one]\r\n`));
            this.hangUp();
            return;
          }
          if (this.attached === ws) this.attached = undefined;
          refuse(ws, "quota_exceeded", "the shell is not reading its input; closing this connection", CONTROL_CLOSE.limit);
          this.expire(limits.reattachMs);
          return;
        }
        this.terminal.write(payload);
      } else if (channel === "resize") {
        const size = decodeResize(payload);
        if (size) this.terminal.resize(size.cols, size.rows);
      } else if (channel === "signal") {
        const name = new TextDecoder().decode(payload);
        if ((CONTROL_SIGNALS as readonly string[]).includes(name) && this.proc.pid) {
          try {
            process.kill(-this.proc.pid, `SIG${name}` as NodeJS.Signals);
          } catch {
            this.proc.kill(`SIG${name}` as NodeJS.Signals);
          }
        }
      }
    }

    drain() {
      this.flush();
    }

    /** The shell is still the process it was: not reaped, so its pid cannot have gone to someone else. */
    get alive(): boolean {
      return !this.exit && this.proc.exitCode === null && this.proc.signalCode === null;
    }

    /**
     * With ISIG on, the characters that make the terminal send SIGINT and SIGTSTP (and end a line, EOF), from its
     * termios (`stty -g` on its PTY); undefined with ISIG off (raw mode), where those bytes are input.
     */
    signalKeys(): { intr: number; susp: number; eof: number } | undefined {
      if ((this.terminal.localFlags & ISIG) === 0 || !this.alive) return undefined;
      const fallback = { intr: 3, susp: 26, eof: 4 };
      try {
        const pts = readlinkSync(`/proc/${this.proc.pid}/fd/0`);
        if (!this.alive || !/^\/dev\/pts\/\d+$/.test(pts)) return fallback;
        const got = Bun.spawnSync(["stty", "-F", pts, "-g"], { stderr: "ignore" });
        return (got.exitCode === 0 && sttyKeys(got.stdout.toString())) || fallback;
      } catch {
        return fallback;
      }
    }

    /**
     * The terminal's foreground process group gets `signal`, as the terminal would send it. Only while the shell
     * is not reaped, only for its own session (the stat line's session id is the shell's pid, which `setsid`
     * made it), and only for a group in that session: a pid reused by another session is never signalled.
     * Bun offers no pidfd to signal through, so these checks stand in. False when any of it does not hold.
     */
    signalForeground(signal: NodeJS.Signals): boolean {
      const pid = this.proc.pid;
      if (!this.alive || !pid) return false;
      try {
        const shell = parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
        if (!shell || shell.session !== pid || !(shell.tpgid > 0)) return false;
        const leader = parseStat(readFileSync(`/proc/${shell.tpgid}/stat`, "utf8"));
        if (!leader || leader.session !== pid || !this.alive) return false;
        process.kill(-shell.tpgid, signal);
        return true;
      } catch {
        return false;
      }
    }

    /** Hang the shell up, as a terminal closing does; its exit then reaches the attached client as usual. */
    hangUp() {
      if (!this.alive || !this.proc.pid) return;
      try {
        process.kill(-this.proc.pid, "SIGHUP");
      } catch {
        // gone
      }
      setTimeout(() => this.alive && this.proc.kill("SIGKILL"), 2000).unref?.();
    }

    closed(ws: Ws) {
      if (this.attached !== ws) return;
      this.attached = undefined;
      this.expire(limits.reattachMs);
    }

    busy() {
      return !!this.attached && !this.exit;
    }

    stop() {
      clearTimeout(this.expiry);
      if (!this.exit) {
        // Hang up, as a terminal closing does; then make sure.
        try {
          if (this.proc.pid) process.kill(-this.proc.pid, "SIGHUP");
        } catch {
          // gone
        }
        this.proc.kill("SIGHUP");
        setTimeout(() => this.proc.kill("SIGKILL"), 2000).unref?.();
      }
      if (this.attached) {
        const ws = this.attached;
        this.attached = undefined;
        refuse(ws, "conflict", "the shell was closed");
      }
      this.remove();
    }

    remove() {
      shells.delete(this.id);
      live.delete(this);
    }
  }

  const shell = (ws: Ws, open: ControlShell): Session | undefined => {
    if (open.session) {
      const existing = shells.get(open.session);
      // Someone else's session id is no session at all.
      if (!existing || existing.owner !== ws.data.caller.sub) return void refuse(ws, "not_found", "that shell is gone (it ended, or nobody reattached within the time allowed); open a new one");
      existing.attach(ws, open);
      return existing;
    }
    if (shells.size >= limits.shells) return void refuse(ws, "quota_exceeded", `this environment already has ${limits.shells} shells open; close one first`, CONTROL_CLOSE.limit);
    if (count("shell", ws.data.caller.sub) >= limits.perUser.shells) return void refuse(ws, "quota_exceeded", `you already have ${limits.perUser.shells} shells open in this environment; close one first`, CONTROL_CLOSE.limit);
    const session = new ShellSession(ws.data.caller.sub, open);
    shells.set(session.id, session);
    session.attach(ws, open);
    return session;
  };

  // ---- tcp: bytes to and from a port inside the environment ----
  const tcp = (ws: Ws, open: ControlTcp): Session | undefined => {
    if (count("tcp") >= limits.tcp) return void refuse(ws, "quota_exceeded", `this environment already has ${limits.tcp} tcp channels open`, CONTROL_CLOSE.limit);
    if (count("tcp", ws.data.caller.sub) >= limits.perUser.tcp) return void refuse(ws, "quota_exceeded", `you already have ${limits.perUser.tcp} tcp channels open in this environment`, CONTROL_CLOSE.limit);
    if (isLink(ws.data.caller) && [...live].filter((session) => session.kind === "tcp" && session.owner.startsWith(LINK_CALLER)).length >= limits.linkTcp) {
      return void refuse(ws, "quota_exceeded", `share links' visitors already hold ${limits.linkTcp} connections to this environment; try again in a moment`, CONTROL_CLOSE.limit);
    }
    if (open.port === server.port) return void refuse(ws, "forbidden", "the control runtime's own port cannot be tunnelled");
    let client: Ws | undefined = ws;
    let connected = false;
    let ended = false;
    const socket: Socket = connect({ host: "127.0.0.1", port: open.port });
    socket.on("connect", () => {
      connected = true;
      if (client) message(client, { type: "opened" });
    });
    socket.on("data", (chunk: Buffer) => {
      lastBytes = Date.now();
      if (client && !output(client, "stdout", chunk)) socket.pause();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!client || connected) return;
      const text = error.code === "ECONNREFUSED" ? `nothing listens on port ${open.port} inside the environment` : `cannot reach port ${open.port} inside the environment: ${error.code ?? error.message}`;
      const ws2 = client;
      client = undefined;
      refuse(ws2, "not_found", text);
    });
    socket.on("close", () => {
      ended = true;
      live.delete(session);
      if (client) finish(client, { code: 0 });
    });
    const session: Session = {
      kind: "tcp",
      owner: ws.data.caller.sub,
      frame(socketWs, channel, payload) {
        if (channel !== "stdin" || socket.destroyed) return;
        if (!payload.length) return void socket.end();
        lastBytes = Date.now();
        socket.write(payload);
        if (socket.writableLength > limits.stdinBufferBytes) {
          refuse(socketWs, "quota_exceeded", `port ${open.port} does not read what is sent; closing`, CONTROL_CLOSE.limit);
          socket.destroy();
        }
      },
      drain: () => void socket.resume(),
      closed() {
        client = undefined;
        socket.destroy();
      },
      busy: () => !ended && Date.now() - lastBytes < 60_000,
      stop: () => void socket.destroy(),
    };
    return session;
  };

  // ---- peer: another environment of a network, end to end encrypted, resumable across sockets ----
  const peerSessions = new Map<string, PeerSession>();
  // Taken out of the network, or the port unpublished: what is open from that environment to it is cut at once.
  options.peers?.onChange?.(() => {
    for (const session of [...peerSessions.values()]) {
      if (session.port === undefined || !options.peers!.permits || options.peers!.permits(session.envId, session.port)) continue;
      session.stream?.reset("this environment may no longer be reached from there");
      if (session.attached) session.end(session.attached);
      else session.stop();
    }
  });

  class PeerSession implements Session {
    readonly kind = "peer";
    readonly owner: string;
    readonly envId: string;
    readonly id: string;
    attached: Ws | undefined;
    stream: PeerStream | undefined;
    socket: Socket | undefined;
    responder: Responder | undefined;
    handshaking = false;
    expiry: ReturnType<typeof setTimeout> | undefined;
    pressured = false;
    lastBytes = Date.now();
    ended = false;
    /** The published port it reaches, once the handshake said it. */
    port: number | undefined;

    constructor(owner: string, id: string) {
      this.owner = owner;
      this.envId = owner.slice("env:".length);
      this.id = id;
    }

    link(ws: Ws) {
      return { send: (frame: Uint8Array) => void ws.send(encodeFrame("stdout", frame)) };
    }

    /** The first message of the handshake: who it says it is must be the key the broker has for that environment. */
    async hello(ws: Ws, message: Uint8Array) {
      if (this.handshaking || this.stream) return;
      this.handshaking = true;
      const directory = options.peers!;
      const key = await directory.keyOf(this.envId);
      if (this.attached !== ws) return;
      if (!key) return this.refuse(ws, "forbidden", "that environment is not in a network with this one, or has not joined it yet");
      const responder = new Responder({ s: directory.keys(), rs: key, prologue: peerPrologue(this.id) });
      let port: number;
      try {
        port = Number((JSON.parse(responder.read(message).toString("utf8")) as { port?: unknown }).port);
      } catch {
        return this.refuse(ws, "forbidden", "the peer handshake failed: the key is not the one that environment registered");
      }
      const answer = (body: PeerAnswer) => {
        const { message: out, transport } = responder.write(Buffer.from(JSON.stringify(body)));
        ws.send(encodeFrame("stdout", helloFrame(out)));
        return transport;
      };
      const allowed = Number.isInteger(port) && port !== server.port && (await directory.allows(this.envId, port));
      if (this.attached !== ws) return;
      if (!allowed) {
        answer({ error: `port ${port} is not published to a network you share (hangar network expose)` });
        return this.end(ws);
      }
      const socket: Socket = connect({ host: "127.0.0.1", port });
      this.socket = socket;
      this.port = port;
      socket.pause();
      socket.on("connect", () => {
        if (this.attached !== ws) return void socket.destroy();
        const transport = answer({ ok: true });
        this.stream = new PeerStream(transport, {
          data: (bytes) => {
            this.lastBytes = lastBytes = Date.now();
            if (!deliver(this.stream!, socket, bytes)) this.stream?.reset(`port ${port} does not read what is sent`), socket.destroy();
          },
          end: () => socket.end(),
          reset: () => socket.destroy(),
          pressure: (paused) => {
            this.pressured = paused;
            if (paused) socket.pause();
            else socket.resume();
          },
          finished: () => this.finish(),
        });
        clearTimeout(this.expiry);
        this.stream.attach(this.link(ws));
        socket.resume();
      });
      socket.on("data", (chunk: Buffer) => {
        this.lastBytes = lastBytes = Date.now();
        this.stream?.write(chunk);
        if (this.attached && this.attached.getBufferedAmount() > limits.highWaterBytes) socket.pause();
      });
      socket.on("end", () => this.stream?.end());
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (!this.stream && this.attached === ws) {
          answer({ error: error.code === "ECONNREFUSED" ? `nothing listens on port ${port} in that environment` : `cannot reach port ${port} there: ${error.code ?? error.message}` });
          this.end(ws);
          return;
        }
        this.stream?.reset(error.code ?? "connection failed");
      });
      socket.on("close", () => {
        this.ended = true;
        if (!this.stream) return;
        // Its end (or reset) is in the stream; the session goes once the other side has it, or its window passes.
        if (!this.attached) this.expire(limits.peerReattachMs);
      });
    }

    frame(ws: Ws, channel: string, payload: Uint8Array) {
      if (channel !== "stdin" || this.attached !== ws) return;
      const parsed = parseFrame(payload);
      if (parsed?.kind === "hello") return void this.hello(ws, parsed.message).catch(() => this.refuse(ws, "internal", "the peer handshake failed"));
      if (!this.stream) return;
      // A frame that cannot be this stream's (changed on the way, or out of order): this socket is dropped and the dialing side reattaches.
      if (!this.stream.receive(payload)) ws.close(CONTROL_CLOSE.refused, "a peer frame failed to verify");
    }

    /**
     * A reattach: the stream continues on `ws`, if the other environment may still reach the port (it was not taken
     * out of the network, nor the port unpublished, while the socket was down).
     */
    async resume(ws: Ws) {
      if (this.port === undefined || !(await options.peers!.allows(this.envId, this.port))) {
        refuse(ws, "forbidden", "that environment may no longer reach this port: it left the network, or the port is no longer published", CONTROL_CLOSE.refused);
        return this.stop();
      }
      if (ws.readyState !== 1) return;
      const previous = this.attached;
      if (previous && previous !== ws) {
        previous.data.session = undefined;
        previous.close(CONTROL_CLOSE.replaced, "reattached elsewhere");
      }
      clearTimeout(this.expiry);
      this.attached = ws;
      message(ws, { type: "opened", session: this.id, reattachSeconds: Math.round(limits.peerReattachMs / 1000) });
      ws.send(encodeFrame("stdout", resumeFrame(this.stream!.received)));
      this.stream!.attach(this.link(ws));
    }

    drain(ws: Ws) {
      if (this.attached === ws && !this.pressured) this.socket?.resume();
    }

    closed(ws: Ws) {
      if (this.attached !== ws) return;
      this.attached = undefined;
      this.stream?.detach();
      // Before the handshake finished there is nothing to come back to.
      this.expire(this.stream ? limits.peerReattachMs : 0);
    }

    refuse(ws: Ws, code: string, text: string) {
      refuse(ws, code, text, CONTROL_CLOSE.refused);
      this.stop();
    }

    end(ws: Ws) {
      ws.close(1000);
      this.stop();
    }

    finish() {
      // Both halves ended and are acknowledged: the dialing side closes the socket once it has the last acknowledgement.
      const ws = this.attached;
      setTimeout(() => {
        ws?.close(1000);
        this.stop();
      }, 500).unref?.();
    }

    expire(ms: number) {
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => this.stop(), ms);
      this.expiry.unref?.();
    }

    busy() {
      return !this.ended && Date.now() - this.lastBytes < 60_000;
    }

    stop() {
      clearTimeout(this.expiry);
      this.stream?.close();
      this.socket?.destroy();
      peerSessions.delete(this.id);
      live.delete(this);
    }
  }

  const peer = (ws: Ws, open: ControlPeer): Session | undefined => {
    if (!options.peers) return void refuse(ws, "unsupported", "this environment's control runtime is not in a network", CONTROL_CLOSE.refused);
    const existing = peerSessions.get(open.session);
    if (open.received !== undefined) {
      // Someone else's session id is no session at all.
      if (!existing?.stream || existing.owner !== ws.data.caller.sub) return void refuse(ws, "not_found", "that peer connection is gone (it ended, or nobody reattached in time)");
      void existing.resume(ws).catch(() => existing.stop());
      return existing;
    }
    if (existing) return void refuse(ws, "conflict", "a peer connection with that id is open already", CONTROL_CLOSE.refused);
    if (count("peer") >= limits.peers) return void refuse(ws, "quota_exceeded", `this environment already has ${limits.peers} peer connections open`, CONTROL_CLOSE.limit);
    if (count("peer", ws.data.caller.sub) >= limits.peersPerEnv) return void refuse(ws, "quota_exceeded", `that environment already has ${limits.peersPerEnv} connections open to this one`, CONTROL_CLOSE.limit);
    const session = new PeerSession(ws.data.caller.sub, open.session);
    session.attached = ws;
    peerSessions.set(open.session, session);
    message(ws, { type: "opened", session: open.session, reattachSeconds: Math.round(limits.peerReattachMs / 1000) });
    // The handshake must come within the open timeout too.
    session.expire(limits.openTimeoutMs);
    return session;
  };

  const context = (ws: Ws, open: ControlContext): undefined => {
    if (ws.data.caller.scope !== "context") return void refuse(ws, "forbidden", "only the broker sets the environment's name", CONTROL_CLOSE.refused);
    if (options.stateDir) {
      mkdirSync(options.stateDir, { recursive: true });
      // Pushes can arrive out of order (two renames close together): one older than the last is ignored.
      const versionFile = join(options.stateDir, "version");
      const have = existsSync(versionFile) ? Number(readFileSync(versionFile, "utf8")) : -1;
      const version = open.version ?? 0;
      if (version >= have) {
        writeFileSync(join(options.stateDir, "name"), `${open.name}\n`);
        writeFileSync(versionFile, `${version}\n`);
      }
    }
    message(ws, { type: "opened" });
    finish(ws, { code: 0 });
    return undefined;
  };

  /**
   * A light snapshot for the broker: handed to init (snapshot-requests.ts), which takes and uploads it; the
   * answer is its id on stdout and exit 0, or the reason on stderr and exit 1.
   */
  const snapshot = (ws: Ws): undefined => {
    if (ws.data.caller.scope !== "snapshot") return void refuse(ws, "forbidden", "only the broker asks for a snapshot", CONTROL_CLOSE.refused);
    if (!options.stateDir) return void refuse(ws, "unsupported", "this environment has nowhere to hand a snapshot request to init");
    message(ws, { type: "opened" });
    void requestSnapshot(join(options.stateDir, "snapshots"), { timeoutMs: options.snapshotTimeoutMs ?? 10 * 60_000 }).then((answer) => {
      if ("id" in answer) {
        output(ws, "stdout", new TextEncoder().encode(`${JSON.stringify({ id: answer.id })}\n`));
        finish(ws, { code: 0 });
      } else {
        output(ws, "stderr", new TextEncoder().encode(`${answer.error}\n`));
        finish(ws, { code: 1 });
      }
    });
    return undefined;
  };

  const begin = (ws: Ws, text: string) => {
    let parsed;
    try {
      parsed = ControlOpen.safeParse(JSON.parse(text));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) return refuse(ws, "invalid_spec", `the first message must open a run, shell or tcp session${parsed?.error ? `: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}` : ""}`);
    const open = parsed.data;
    const scope = ws.data.caller.scope;
    if (scope === "run" && open.type !== "run") return refuse(ws, "forbidden", "this token may only run commands", CONTROL_CLOSE.refused);
    if (scope === "context" && open.type !== "context") return refuse(ws, "forbidden", "this token may only set the environment's name", CONTROL_CLOSE.refused);
    if (scope === "snapshot" && open.type !== "snapshot") return refuse(ws, "forbidden", "this token may only ask for a snapshot", CONTROL_CLOSE.refused);
    // A preview's token: a tcp channel to its own port, nothing else.
    if (scope === "port" && (open.type !== "tcp" || open.port !== ws.data.caller.port)) return refuse(ws, "forbidden", "this token may only reach its preview's port", CONTROL_CLOSE.refused);
    // Another environment of a network: a peer channel and nothing else; and only it opens one.
    if ((scope === PEER_CONTROL_SCOPE) !== (open.type === "peer")) return refuse(ws, "forbidden", scope === PEER_CONTROL_SCOPE ? "this token may only open a peer channel" : "only another environment of a network opens a peer channel", CONTROL_CLOSE.refused);
    const session =
      open.type === "run" ? run(ws, open) : open.type === "shell" ? shell(ws, open) : open.type === "tcp" ? tcp(ws, open) : open.type === "context" ? context(ws, open) : open.type === "peer" ? peer(ws, open) : snapshot(ws);
    if (!session) return;
    ws.data.session = session;
    // A shell that ended while away gives its exit at once and is gone already: it is not live again.
    if (!(session instanceof ShellSession) || shells.has(session.id)) live.add(session);
  };

  const server: Server<SocketData> = Bun.serve<SocketData>({
    port: options.port,
    hostname: options.hostname ?? "0.0.0.0",
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") return new Response("ok\n");
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("the control runtime speaks WebSocket only\n", { status: 426 });
      const assertion = request.headers.get("x-hangar-assertion");
      let caller: Caller;
      try {
        if (!assertion) throw new Error("no assertion");
        caller = await options.verify(assertion);
      } catch (error) {
        log(`hangar: refused a connection without a valid gateway assertion (${(error as Error).name})`);
        return new Response("the control runtime takes connections through Hangar's gateway only\n", { status: 401, headers: { [CONTROL_HEADER]: "assertion-rejected" } });
      }
      if (pending >= limits.pending || (isLink(caller) && linkPending >= limits.linkPending)) {
        return new Response("too many connections are opening at once\n", { status: 503, headers: { [CONTROL_HEADER]: "busy" } });
      }
      if (srv.upgrade(request, { data: { caller } })) return undefined;
      return new Response("upgrade failed\n", { status: 400 });
    },
    websocket: {
      maxPayloadLength: CONTROL_MAX_FRAME,
      idleTimeout: 0,
      open(ws) {
        pending++;
        if (isLink(ws.data.caller)) linkPending++;
        ws.data.timer = setTimeout(() => refuse(ws, "invalid_spec", "no session was opened in time"), limits.openTimeoutMs);
      },
      message(ws, data) {
        const session = ws.data.session;
        if (!session) {
          if (ws.data.timer === undefined) return;
          clearTimeout(ws.data.timer);
          ws.data.timer = undefined;
          settle(ws);
          if (typeof data !== "string") return refuse(ws, "invalid_spec", "the first message must be a text frame that opens a session");
          return begin(ws, data);
        }
        if (typeof data === "string") return;
        const frame = decodeFrame(data);
        if (frame) session.frame(ws, frame.channel, frame.payload);
      },
      drain(ws) {
        ws.data.session?.drain(ws);
      },
      close(ws) {
        if (ws.data.timer !== undefined) {
          clearTimeout(ws.data.timer);
          ws.data.timer = undefined;
          settle(ws);
        }
        ws.data.session?.closed(ws);
      },
    },
  });

  return {
    port: server.port!,
    /** Open sessions by kind, for tests and the runtime's log. */
    sessions: () => ({ shells: shells.size, runs: count("run"), tcp: count("tcp") }),
    async stop() {
      clearInterval(activity);
      for (const session of [...live]) session.stop();
      await server.stop(true);
    },
  };
}
export type ControlServer = ReturnType<typeof startControl>;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readName(dir: string): string | undefined {
  const path = join(dir, "name");
  if (!existsSync(path)) return undefined;
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}
