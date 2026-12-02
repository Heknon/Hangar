import { Duplex } from "node:stream";
import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import { CONTROL_MAX_FRAME, ControlMessage, HangarError, RedeemPreviewLinkResponse, type ControlOpenInput } from "@hangar/protocol";
import { decodeFrame, encodeFrame, frameJson } from "@hangar/core";

/**
 * How the gateway reaches a preview (next.md section 4): one control runtime tcp channel per connection to
 * `127.0.0.1:<port>` inside the environment, opened with the preview's own token (runtime `p<port>`, scope
 * `port`), so a preview reaches its port and nothing else. The gateway speaks HTTP over it as over a socket.
 */

/** Why a channel ended before it carried anything: the port, the runtime's limits, or the runtime itself. */
export class ChannelError extends Error {
  readonly reason: "port-closed" | "busy" | "refused" | "unreachable";
  constructor(reason: ChannelError["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * A duplex stream over one control runtime tcp channel. `upstream` is the control runtime's address (the
 * token's `upstream` claim) and `token` its assertion. Reading follows the consumer (the WebSocket pauses while
 * the duplex is full); writing waits for each frame to be sent.
 */
export type ChannelStream = Duplex & { failure?: ChannelError };

export function previewChannel(upstream: URL, token: string, port: number, onBytes: (direction: "to_client" | "to_environment", n: number) => void): ChannelStream {
  const url = new URL(upstream);
  url.protocol = upstream.protocol === "https:" || upstream.protocol === "wss:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { "x-hangar-assertion": token }, perMessageDeflate: false });
  socket.binaryType = "nodebuffer";
  let opened = false;
  let ended = false;
  const queue: { frame: Uint8Array; done: (error?: Error | null) => void }[] = [];
  const send = (frame: Uint8Array, done: (error?: Error | null) => void) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(frame, (error) => done(error ?? null));
    else if (socket.readyState === WebSocket.CONNECTING) queue.push({ frame, done });
    else done(new ChannelError("unreachable", "the preview's channel closed"));
  };
  const duplex = new Duplex({
    write(chunk: Buffer, _encoding, callback) {
      onBytes("to_environment", chunk.length);
      // Split what does not fit one frame; the callback waits for the last.
      const parts: Uint8Array[] = [];
      for (let at = 0; at < chunk.length; at += CONTROL_MAX_FRAME - 1) parts.push(encodeFrame("stdin", chunk.subarray(at, at + CONTROL_MAX_FRAME - 1)));
      parts.forEach((frame, i) => send(frame, i === parts.length - 1 ? callback : () => {}));
    },
    final(callback) {
      // A half-close: the app sees the end of the request, and still answers.
      send(encodeFrame("stdin"), () => callback());
    },
    read() {
      socket.resume();
    },
    destroy(error, callback) {
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.terminate();
      callback(error);
    },
  });
  const fail = (error: ChannelError) => {
    if (ended) return;
    ended = true;
    // Kept on the stream too: an HTTP client over it may report the end as a hang-up of its own.
    (duplex as ChannelStream).failure = error;
    duplex.destroy(error);
  };
  socket.on("open", () => {
    const open: ControlOpenInput = { type: "tcp", port };
    socket.send(JSON.stringify(open));
    for (const { frame, done } of queue.splice(0)) socket.send(frame, (error) => done(error ?? null));
  });
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary) return;
    const frame = decodeFrame(data);
    if (!frame) return;
    if (frame.channel === "stdout") {
      onBytes("to_client", frame.payload.length);
      if (!duplex.push(Buffer.from(frame.payload))) socket.pause();
    } else if (frame.channel === "exit") {
      ended = true;
      duplex.push(null);
    } else if (frame.channel === "control") {
      const message = ControlMessage.safeParse(frameJson(frame.payload));
      if (!message.success) return;
      if (message.data.type === "opened") opened = true;
      else if (message.data.type === "error") {
        const { code } = message.data;
        fail(new ChannelError(code === "not_found" ? "port-closed" : code === "quota_exceeded" ? "busy" : "refused", message.data.message));
      }
    }
  });
  socket.on("unexpected-response", (_request, response) => {
    response.resume();
    const status = response.statusCode ?? 0;
    // The runtime's own answer: its keys do not hold the broker's (an older bundle, which knows no preview tokens either), or it is full.
    if (response.headers["x-hangar-control"] === "busy") fail(new ChannelError("busy", "the environment has too many connections opening at once"));
    else if (status === 401) fail(new ChannelError("refused", "the environment's control runtime refused the preview's token: it may be older than previews; recreate the environment"));
    else fail(new ChannelError("unreachable", `the environment's control runtime answered ${status}`));
    socket.terminate();
  });
  socket.on("error", (error) => fail(new ChannelError("unreachable", `the environment's control runtime did not answer: ${error.message}`)));
  socket.on("close", () => {
    if (ended) return;
    // A close without exit: before opening, the runtime went away; after, the port's connection did.
    if (!opened) return fail(new ChannelError("unreachable", "the environment's control runtime closed the connection"));
    ended = true;
    duplex.push(null);
  });
  return duplex;
}

/** What the gateway asks the broker for a share link, kept briefly so a revoked link stops within `checkMs`. */
interface Redeemed {
  token: string;
  tokenExpiresAt: number;
  expiresAt: number;
  checkedAt: number;
}

/**
 * Share links, redeemed with the broker for a preview token the visitor never sees. An answer is reused for
 * `checkMs` (default 30 s) and never past its token's last minute, so revoking a link or closing its port takes
 * at most that long. A refusal is remembered for a few seconds, so one bad link cannot hammer the broker.
 */
export function linkRedeemer(options: { brokerUrl: string; gatewaySecret: string; fetch: typeof fetch; checkMs?: number; now?: () => number; maxEntries?: number }) {
  const checkMs = options.checkMs ?? 30_000;
  const now = options.now ?? Date.now;
  const max = options.maxEntries ?? 10_000;
  const cache = new Map<string, Redeemed>();
  const refused = new Map<string, { at: number; error: HangarError }>();
  const inFlight = new Map<string, Promise<Redeemed>>();
  const key = (envId: string, port: number, link: string) => `${envId}:${port}:${createHash("sha256").update(link).digest("hex")}`;
  const ask = async (envId: string, port: number, link: string): Promise<Redeemed> => {
    let response: Response;
    try {
      response = await options.fetch(`${options.brokerUrl}/v1/internal/preview-links`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.gatewaySecret}` },
        body: JSON.stringify({ envId, port, link }),
      });
    } catch (error) {
      throw new HangarError("backend_unavailable", `the broker did not answer for the share link: ${(error as Error).message}`);
    }
    if (response.status === 401 || response.status === 400) throw new HangarError("unauthorized", "the share link is not valid: it expired, was revoked, or is for another preview");
    if (response.status === 409) throw new HangarError("backend_unavailable", "the preview's environment is paused; its owner can resume it");
    if (!response.ok) throw new HangarError("backend_unavailable", `the broker answered ${response.status} for the share link`);
    const body = RedeemPreviewLinkResponse.parse(await response.json());
    return { token: body.token, tokenExpiresAt: Date.parse(body.tokenExpiresAt), expiresAt: Date.parse(body.expiresAt), checkedAt: now() };
  };
  return async (envId: string, port: number, link: string): Promise<{ token: string; expiresAt: number }> => {
    const k = key(envId, port, link);
    const t = now();
    const known = cache.get(k);
    if (known && t - known.checkedAt < checkMs && known.tokenExpiresAt - t > 60_000) return known;
    const no = refused.get(k);
    if (no && t - no.at < 5000) throw no.error;
    let pending = inFlight.get(k);
    if (!pending) {
      pending = ask(envId, port, link).finally(() => inFlight.delete(k));
      inFlight.set(k, pending);
    }
    try {
      const fresh = await pending;
      cache.delete(k);
      cache.set(k, fresh);
      refused.delete(k);
      while (cache.size > max) cache.delete(cache.keys().next().value!);
      return fresh;
    } catch (error) {
      cache.delete(k);
      const wrapped = HangarError.wrap(error);
      if (wrapped.code === "unauthorized") {
        refused.set(k, { at: t, error: wrapped });
        while (refused.size > max) refused.delete(refused.keys().next().value!);
      }
      throw wrapped;
    }
  };
}
