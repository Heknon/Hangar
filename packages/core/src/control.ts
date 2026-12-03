import {
  CONTROL_CHANNELS,
  CONTROL_HEADER,
  CONTROL_MAX_FRAME,
  ControlExit,
  ControlMessage,
  HangarError,
  type ControlChannel,
  type ControlOpenInput,
} from "@hangar/protocol";

/**
 * The control runtime's framing (docs/architecture.md, "The control runtime"), shared by the runtime, the
 * broker's `:run` route and the CLI: one byte of channel, then the payload.
 */

const CHANNEL_BY_TAG = new Map<number, ControlChannel>(Object.entries(CONTROL_CHANNELS).map(([name, tag]) => [tag, name as ControlChannel]));
const encoder = new TextEncoder();

export function encodeFrame(channel: ControlChannel, payload: Uint8Array | string = new Uint8Array()): Uint8Array {
  const body = typeof payload === "string" ? encoder.encode(payload) : payload;
  if (body.length + 1 > CONTROL_MAX_FRAME) throw new HangarError("invalid_spec", `a control frame holds at most ${CONTROL_MAX_FRAME - 1} bytes`);
  const frame = new Uint8Array(body.length + 1);
  frame[0] = CONTROL_CHANNELS[channel];
  frame.set(body, 1);
  return frame;
}

/** A frame's channel and payload; undefined for an empty frame or an unknown channel. */
export function decodeFrame(data: ArrayBuffer | Uint8Array): { channel: ControlChannel; payload: Uint8Array } | undefined {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const channel = bytes.length ? CHANNEL_BY_TAG.get(bytes[0]!) : undefined;
  return channel ? { channel, payload: bytes.subarray(1) } : undefined;
}

export function encodeResize(cols: number, rows: number): Uint8Array {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint16(0, cols);
  new DataView(payload.buffer).setUint16(2, rows);
  return encodeFrame("resize", payload);
}

export function decodeResize(payload: Uint8Array): { cols: number; rows: number } | undefined {
  if (payload.length !== 4) return undefined;
  const view = new DataView(payload.buffer, payload.byteOffset, 4);
  const cols = view.getUint16(0);
  const rows = view.getUint16(2);
  return cols && rows ? { cols, rows } : undefined;
}

const decoder = new TextDecoder();
export const frameJson = (payload: Uint8Array): unknown => {
  try {
    return JSON.parse(decoder.decode(payload));
  } catch {
    return undefined;
  }
};

export interface ControlHandlers {
  opened?(message: Extract<ControlMessage, { type: "opened" }>): void;
  /** A shell's output this client fell too far behind to get; the stream goes on at `offset`. */
  dropped?(message: Extract<ControlMessage, { type: "dropped" }>): void;
  stdout?(data: Uint8Array): void;
  stderr?(data: Uint8Array): void;
  exit?(exit: ControlExit): void;
  /** A refusal from the runtime (its `error` message), or the socket failing or closing before an exit. */
  error?(error: HangarError): void;
  /** The socket closed, after exit or error or not. */
  close?(code: number, reason: string): void;
}

export interface ControlConnection {
  write(data: Uint8Array | string): void;
  closeStdin(): void;
  resize(cols: number, rows: number): void;
  signal(name: string): void;
  close(): void;
  /** Stop reading from the socket (TCP backpressure reaches the runtime, which pauses the command), where the WebSocket can; and go on. */
  pause(): void;
  resume(): void;
  /** Bytes queued on the socket and not yet sent. */
  readonly buffered: number;
  /** Resolves when the socket has closed. */
  readonly closed: Promise<void>;
}

/** Close codes the runtime uses: another client took the shell over, or the session ended. */
export const CONTROL_CLOSE = { replaced: 4001, limit: 4008, refused: 4003 } as const;

/**
 * Open a control session over a WebSocket (Bun's, which takes headers): `url` is the control runtime's
 * gateway URL, `token` the gateway token for it.
 */
export function openControl(options: {
  url: string;
  token?: string | undefined;
  open: ControlOpenInput;
  handlers: ControlHandlers;
  headers?: Record<string, string>;
  /** Another WebSocket class with the same API (the `ws` package's, which can pause reading). */
  WebSocket?: typeof WebSocket;
  /** More options for that class's constructor (the `ws` package's `lookup`, to dial an address checked beforehand). */
  socketOptions?: Record<string, unknown>;
}): ControlConnection {
  const { handlers } = options;
  const url = options.url.replace(/^http/, "ws");
  const headers = { ...options.headers, ...(options.token ? { "x-hangar-token": options.token } : {}) };
  const Impl = options.WebSocket ?? WebSocket;
  const socket = new Impl(url, { ...options.socketOptions, headers } as unknown as string[]);
  socket.binaryType = "arraybuffer";
  let finished = false;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const queue: Uint8Array[] = [];
  const send = (frame: Uint8Array) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(frame);
    else if (socket.readyState === WebSocket.CONNECTING) queue.push(frame);
  };
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify(options.open));
    for (const frame of queue.splice(0)) socket.send(frame);
  });
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") return;
    const frame = decodeFrame(event.data as ArrayBuffer);
    if (!frame) return;
    if (frame.channel === "stdout") handlers.stdout?.(frame.payload);
    else if (frame.channel === "stderr") handlers.stderr?.(frame.payload);
    else if (frame.channel === "exit") {
      const exit = ControlExit.safeParse(frameJson(frame.payload));
      finished = true;
      handlers.exit?.(exit.success ? exit.data : { code: 1 });
    } else if (frame.channel === "control") {
      const message = ControlMessage.safeParse(frameJson(frame.payload));
      if (!message.success) return;
      if (message.data.type === "opened") handlers.opened?.(message.data);
      else if (message.data.type === "dropped") handlers.dropped?.(message.data);
      else {
        finished = true;
        handlers.error?.(new HangarError(errorCode(message.data.code), message.data.message));
      }
    }
  });
  // What the WebSocket itself said when it failed (the ws package says why: "Unexpected server response: 502",
  // "connect ECONNREFUSED …"); the close event that follows says how it ended.
  let transport: string | undefined;
  // An answer other than the upgrade, where the WebSocket shows it (the ws package): its status and whose it says it is.
  let answer: ControlAnswer | undefined;
  const emitter = socket as unknown as { on?: (event: string, listener: (...args: never[]) => void) => void; terminate?: () => void };
  if (typeof emitter.on === "function" && typeof emitter.terminate === "function") {
    emitter.on("unexpected-response", (_request: unknown, response: { statusCode?: number; headers: Record<string, string | string[] | undefined>; resume(): void }) => {
      const header = (name: string) => {
        const value = response.headers[name];
        return typeof value === "string" ? value : undefined;
      };
      answer = { status: response.statusCode ?? 0, gateway: header(GATEWAY_HEADER), control: header(CONTROL_HEADER) };
      transport = `Unexpected server response: ${answer.status}`;
      response.resume();
      // With a listener the ws package leaves the handshake open; this ends it, with the error and close events.
      emitter.terminate!();
    });
  }
  socket.addEventListener("error", (event) => {
    const detail = (event as { message?: string }).message ?? (event as { error?: { message?: string } }).error?.message;
    // The answer said more than the error that ending the handshake raises.
    if (detail && !answer) transport = detail;
  });
  socket.addEventListener("close", (event) => {
    if (!finished) {
      finished = true;
      handlers.error?.(Object.assign(closeError(event.code, event.reason), transport ? { transport } : {}, answer ? { answer } : {}));
    }
    handlers.close?.(event.code, event.reason);
    resolveClosed();
  });
  return {
    write: (data) => {
      const bytes = typeof data === "string" ? encoder.encode(data) : data;
      for (let at = 0; at < bytes.length; at += CONTROL_MAX_FRAME - 1) send(encodeFrame("stdin", bytes.subarray(at, at + CONTROL_MAX_FRAME - 1)));
    },
    closeStdin: () => send(encodeFrame("stdin")),
    resize: (cols, rows) => send(encodeResize(cols, rows)),
    signal: (name) => send(encodeFrame("signal", name)),
    close: () => socket.close(1000),
    pause: () => (socket as unknown as { pause?: () => void }).pause?.(),
    resume: () => (socket as unknown as { resume?: () => void }).resume?.(),
    get buffered() {
      return socket.bufferedAmount;
    },
    closed,
  };
}

const KNOWN = new Set(["invalid_spec", "unauthorized", "forbidden", "not_found", "conflict", "quota_exceeded", "backend_unavailable", "internal"]);
const errorCode = (code: string) => (KNOWN.has(code) ? code : "internal") as ConstructorParameters<typeof HangarError>[0];

/** The header the gateway marks its own answers with (apps/broker's gateway, GATEWAY_HEADER). */
const GATEWAY_HEADER = "x-hangar-gateway";

/** An HTTP answer instead of the upgrade: its status, and the gateway's or the control runtime's mark when it had one. */
export interface ControlAnswer {
  status: number;
  gateway?: string | undefined;
  control?: string | undefined;
}

/**
 * Where a connection that never opened failed, by what it reached. `gateway`: the gateway answered itself (its
 * verdict, `token-rejected` or `upstream-unavailable`). `runtime`: the control runtime answered (its verdict,
 * `assertion-rejected` or `busy`). `unreached`: anything else, an answer without either mark (an ingress or proxy in
 * front of the gateway), a refused or reset connection, a TLS failure; `status` when it was an answer. Undefined when
 * the WebSocket did not say (Bun's own tells nothing).
 */
export type ControlFailure =
  | { at: "gateway"; verdict: string; status: number }
  | { at: "runtime"; verdict: string; status: number }
  | { at: "unreached"; status?: number };

export function controlFailure(error: HangarError): ControlFailure | undefined {
  const answer = (error as { answer?: ControlAnswer }).answer;
  if (answer?.gateway) return { at: "gateway", verdict: answer.gateway, status: answer.status };
  if (answer?.control) return { at: "runtime", verdict: answer.control, status: answer.status };
  if (answer) return { at: "unreached", status: answer.status };
  return (error as { transport?: string }).transport ? { at: "unreached" } : undefined;
}

/** What a close without an exit frame means, for a person. */
function closeError(code: number, reason: string): HangarError {
  if (code === CONTROL_CLOSE.replaced) return new HangarError("conflict", "another client attached to this shell");
  if (code === CONTROL_CLOSE.limit) return new HangarError("quota_exceeded", reason || "the environment has too many open sessions");
  if (code === CONTROL_CLOSE.refused) return new HangarError("unauthorized", reason || "the control runtime refused the token");
  // 1006: the connection dropped (or the upgrade was refused: the gateway's own answer is not readable here).
  return new HangarError("backend_unavailable", `the connection to the environment closed${reason ? `: ${reason}` : ` (code ${code})`}`);
}
