import { z } from "zod";

/**
 * The control runtime (`control`): built into every bundle, run as the environment's user, reached through
 * the gateway like any runtime. One WebSocket per session. The first message is a text frame holding one
 * `ControlOpen`; everything after is binary frames whose first byte is the channel (`CONTROL_CHANNELS`) and
 * the rest the payload. docs/architecture.md, "The control runtime", has the whole protocol.
 */
export const CONTROL_RUNTIME = "control";
/** Its port inside every environment. */
export const CONTROL_PORT = 7022;

/** The first byte of every binary frame. */
export const CONTROL_CHANNELS = {
  /** Server to client: a JSON `ControlMessage` (opened, error). */
  control: 0,
  /** Client to server: bytes for the process's stdin (run, shell) or the port (tcp). An empty payload closes stdin. */
  stdin: 1,
  /** Server to client: the process's stdout (run), the terminal's output (shell), bytes from the port (tcp). */
  stdout: 2,
  /** Server to client: the process's stderr (run only; a terminal has one stream). */
  stderr: 3,
  /** Client to server: the terminal's size, cols then rows, each a big-endian uint16. */
  resize: 4,
  /** Client to server: a signal for the process group, by name (`INT`, `TERM`, `HUP`, `KILL`, `QUIT`). */
  signal: 5,
  /** Server to client, last: a JSON `ControlExit`. The server then closes the socket. */
  exit: 6,
} as const;
export type ControlChannel = keyof typeof CONTROL_CHANNELS;

/**
 * Marks an answer the control runtime wrote itself instead of upgrading: `assertion-rejected` (401, the keys it
 * checks assertions against do not hold the signer's) or `busy` (503). It passes through the gateway, so a client
 * can tell the runtime's answer from one written by something in front of the gateway.
 */
export const CONTROL_HEADER = "x-hangar-control";
export type ControlVerdict = "assertion-rejected" | "busy";

/** The largest frame either side sends or accepts, payload and channel byte together. */
export const CONTROL_MAX_FRAME = 1 << 20;
export const CONTROL_SIGNALS = ["INT", "TERM", "HUP", "KILL", "QUIT", "TSTP", "CONT", "WINCH", "USR1", "USR2"] as const;

const Size = z.number().int().min(1).max(10_000);

/** Run one command, without a terminal, as the environment's user. */
export const ControlRun = z.object({
  type: z.literal("run"),
  argv: z.array(z.string()).min(1).max(4096),
  /** Absolute, or relative to the workspace; default the workspace. */
  cwd: z.string().max(4096).optional(),
  /** Added to the environment the user's shells get. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a variable name"), z.string()).optional(),
  tty: z.literal(false).default(false),
  /** Seconds; past it the process group gets SIGTERM, then SIGKILL 5 s later, and the exit says `timedOut`. */
  timeout: z.number().positive().max(7 * 24 * 3600).optional(),
});
export type ControlRun = z.infer<typeof ControlRun>;

/** A login shell on a terminal; `session` (with `offset`) reattaches to one that is still there. */
export const ControlShell = z.object({
  type: z.literal("shell"),
  tty: z.literal(true).default(true),
  cols: Size.default(80),
  rows: Size.default(24),
  /** Reattach: the id `opened` gave. */
  session: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).optional(),
  /** Reattach: how many output bytes the client already has; the server sends what follows from its ring buffer. */
  offset: z.number().int().min(0).optional(),
});
export type ControlShell = z.infer<typeof ControlShell>;

/** A raw byte stream to `127.0.0.1:<port>` inside the environment. */
export const ControlTcp = z.object({ type: z.literal("tcp"), port: z.number().int().min(1).max(65_535) });
export type ControlTcp = z.infer<typeof ControlTcp>;

/** The broker telling a running environment its new name (a rename), for login shells started after it. */
export const ControlContext = z.object({
  type: z.literal("context"),
  name: z.string().min(1).max(64),
  /** Grows with each rename: a push older than the one the environment has is ignored, so concurrent renames end on the last. */
  version: z.number().int().min(0).optional(),
});
export type ControlContext = z.infer<typeof ControlContext>;

/**
 * The broker asking a running environment for a light snapshot now (a named one, or one a fork starts from).
 * The control runtime hands it to the bundle's init, which takes and uploads it, and answers with its id on
 * stdout (`{"id":"snap-…"}`), then exit 0; a failure is exit 1 with the reason on stderr.
 */
export const ControlSnapshot = z.object({ type: z.literal("snapshot") });
export type ControlSnapshot = z.infer<typeof ControlSnapshot>;

/**
 * Another environment of a network this one is in (next.md section 19), with a token whose scope is `peer`
 * and whose subject is `env:<its envId>`. The frames carry a Noise KK handshake and then the stream, encrypted
 * end to end between the two control runtimes (`PEER_FRAME`), so the gateway that relays them sees no bytes and
 * not even the port. `session` names the stream: opening it again with `received` resumes it after the
 * WebSocket under it ended (a relay reconnect, a gateway restart), and the application's connection stays open.
 */
export const ControlPeer = z.object({
  type: z.literal("peer"),
  session: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
  /** Resuming: how many stream frames this side has received. A hint only: it is not authenticated, so the other side sends again everything not acknowledged in a sealed `ack`. */
  received: z.number().int().min(0).optional(),
});
export type ControlPeer = z.infer<typeof ControlPeer>;

/** The token scope that opens only peer channels. */
export const PEER_CONTROL_SCOPE = "peer";
/** The subject of a peer's token: the environment it comes from. */
export const peerSubject = (envId: string) => `env:${envId}`;

/**
 * What a peer channel's binary frames hold (on `stdin` to the runtime, `stdout` back): one byte of kind, then
 * its payload. `hello` frames carry the Noise handshake (the dialing side's first, holding the port it wants,
 * then the answer); `data` frames a big-endian uint64 sequence number and the AEAD ciphertext, whose nonce is that
 * number; `ack` a big-endian uint64 counter and then, sealed with the stream's key (nonce 2^62 plus that counter),
 * the uint64 count received, so the sender can drop what it buffered and nothing on the path can forge one;
 * `resume` (from the runtime, first on a resumed channel) a uint64 count it received, a hint that drops nothing.
 */
export const PEER_FRAME = { hello: 1, data: 2, ack: 3, resume: 4 } as const;

export const ControlOpen = z.discriminatedUnion("type", [ControlRun, ControlShell, ControlTcp, ControlContext, ControlSnapshot, ControlPeer]);
export type ControlOpen = z.infer<typeof ControlOpen>;
export type ControlOpenInput = z.input<typeof ControlOpen>;

/** On the control channel. */
export const ControlMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("opened"),
    /** A shell's id, for reattaching within `reattachSeconds`. */
    session: z.string().optional(),
    /** The output position the stream continues from (a shell's ring buffer). */
    offset: z.number().int().min(0).optional(),
    /** Some output between the client's offset and `offset` is no longer in the ring buffer. */
    truncated: z.boolean().optional(),
    reattachSeconds: z.number().optional(),
  }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
  /**
   * A shell's client fell further behind than the ring buffer holds: the output from `from` to `offset` is gone,
   * and the stream continues at `offset`.
   */
  z.object({ type: z.literal("dropped"), from: z.number().int().min(0), offset: z.number().int().min(0) }),
]);
export type ControlMessage = z.infer<typeof ControlMessage>;

/** The last frame of a session: the exit code (signals as 128 + n), or why there is none. */
export const ControlExit = z.object({
  code: z.number().int(),
  signal: z.string().optional(),
  /** The run's `timeout` passed. */
  timedOut: z.boolean().optional(),
});
export type ControlExit = z.infer<typeof ControlExit>;

/** POST /v1/environments/{id}:run */
export const RunRequest = ControlRun.omit({ type: true, tty: true });
export type RunRequest = z.infer<typeof RunRequest>;

/**
 * One line of POST /v1/environments/{id}:run's streaming response (`application/x-ndjson`): output, base64,
 * as it comes, then the exit.
 */
export const RunEvent = z.discriminatedUnion("channel", [
  z.object({ channel: z.enum(["stdout", "stderr"]), data: z.string() }),
  ControlExit.extend({ channel: z.literal("exit") }),
  z.object({ channel: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
