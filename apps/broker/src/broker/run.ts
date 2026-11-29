import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { HangarError, RunRequest, type RunEvent } from "@hangar/protocol";
import { controlFailure, openControl, parseOrThrow } from "@hangar/core";
import { addPersonal } from "@hangar/telemetry";
import { WebSocket as WsWebSocket } from "ws";
import type { Principal } from "./auth.ts";
import type { Broker } from "./broker.ts";

/**
 * POST /v1/environments/{id}:run: one command as the environment's user, through the gateway to its control
 * runtime, its output streamed back as NDJSON lines (`RunEvent`) and the exit last. Without a body to read
 * from, the command's stdin is closed at once; a client that needs stdin or signals upgrades the same route
 * to a WebSocket (`runUpgrade`) and speaks the control protocol itself.
 */
/** Output queued for a caller that does not read it, before the command is hung up. */
export const RUN_QUEUE_LIMIT = 8 << 20;

export async function streamRun(broker: Broker, user: Principal, ref: string, body: unknown, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const run = parseOrThrow(RunRequest, body, "run");
  // What the user runs is theirs: an error that echoes it stays out of this request's telemetry.
  addPersonal(commandWords(run));
  const access = await broker.runAccess(user, ref);
  await new Promise<void>((resolve, reject) => {
    let started = false;
    let ended = false;
    let paused = false;
    // Output goes no faster than the caller reads it: reading from the runtime pauses while the response is
    // full (TCP backpressure then reaches the runtime, which pauses the command), and resumes on drain.
    const line = (event: RunEvent) => {
      if (ended) return;
      if (!res.write(`${JSON.stringify(event)}\n`) && !paused) {
        paused = true;
        connection.pause();
        res.once("drain", () => ((paused = false), connection.resume()));
      }
      // A WebSocket that cannot pause still has a bound: past it the command is hung up, and the caller told why.
      if (res.writableLength > RUN_QUEUE_LIMIT) {
        ended = true;
        connection.close();
        res.end(`${JSON.stringify({ channel: "error", code: "quota_exceeded", message: `the command's output was not read: more than ${RUN_QUEUE_LIMIT >> 20} MiB queued, so it was hung up` } satisfies RunEvent)}\n`);
      }
    };
    const connection = openControl({
      url: access.url,
      token: access.token,
      open: { type: "run", ...run },
      WebSocket: WsWebSocket as unknown as typeof WebSocket,
      handlers: {
        opened: () => {
          started = true;
          res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
          connection.closeStdin();
        },
        stdout: (data) => line({ channel: "stdout", data: Buffer.from(data).toString("base64") }),
        stderr: (data) => line({ channel: "stderr", data: Buffer.from(data).toString("base64") }),
        exit: (exit) => {
          line({ channel: "exit", ...exit });
          if (!ended) res.end();
          ended = true;
        },
        error: (error) => {
          // The code only: the runtime's refusal repeats what was asked (a directory), the user's at any length.
          broker.logger.info("A run through the control runtime ended without an exit code", { code: error.code });
          if (!started) {
            // Never connected: say where the broker tried, and what to set, rather than a bare close code.
            if (error.code !== "backend_unavailable") return reject(error);
            const at = new URL(access.url.replace(/^ws/, "http")).host;
            const failure = controlFailure(error);
            // The gateway answered: it is the environment's runtime that did not (or the gateway refused the token).
            if (failure?.at === "gateway") {
              if (failure.status === 401) return reject(new HangarError("unauthorized", "the gateway refused the broker's token for the environment's control runtime"));
              return reject(new HangarError("backend_unavailable", `the environment's control runtime did not answer (the gateway said ${failure.status}); it may be stopping, restarting or crashed: see hangar status ${ref}`));
            }
            const hint = failure?.at === "network" && !broker.config.gatewayInternalUrl ? "; if the broker cannot reach the gateway there, set gatewayInternalUrl in its config" : "";
            return reject(new HangarError("backend_unavailable", `the broker could not reach the environment through the gateway at ${at}${hint}`));
          }
          line({ channel: "error", code: error.code, message: error.message });
          if (!ended) res.end();
          ended = true;
        },
        close: () => resolve(),
      },
    });
    // The caller hung up: the command is hung up too.
    res.once("close", () => connection.close());
  });
}

/** The words of a command, its directory and its variables: personal data of the request that runs it. */
export function commandWords(run: { argv: string[]; cwd?: string | undefined; env?: Record<string, string> | undefined }): string[] {
  return [...run.argv, ...(run.cwd ? [run.cwd] : []), ...Object.entries(run.env ?? {}).flat()].filter((word) => word.length >= 3);
}

/**
 * The same route upgraded to a WebSocket: after the broker's own authentication and authorization, the
 * socket is joined to the control runtime's, through the gateway, with a token that may only run. The
 * client sends the `run` open message and frames itself.
 */
export async function runUpgrade(broker: Broker, user: Principal, ref: string, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  const access = await broker.runAccess(user, ref);
  const target = new URL(access.url.replace(/^ws/, "http"));
  const headers: Record<string, string> = {
    connection: "Upgrade",
    upgrade: "websocket",
    "x-hangar-token": access.token,
  };
  for (const name of ["sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "traceparent"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  await new Promise<void>((resolve, reject) => {
    const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method: "GET", headers });
    upstream.on("upgrade", (response, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 101 ${response.statusMessage ?? "Switching Protocols"}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      const close = () => {
        socket.destroy();
        upstreamSocket.destroy();
      };
      upstreamSocket.on("error", close).on("close", close);
      socket.on("error", close).on("close", close);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      resolve();
    });
    upstream.on("response", (response) => {
      response.resume();
      reject(new HangarError(response.statusCode === 401 ? "unauthorized" : "backend_unavailable", `the gateway answered ${response.statusCode} instead of connecting to the environment`));
    });
    upstream.on("error", (error) => reject(new HangarError("backend_unavailable", `the gateway is unreachable: ${error.message}`)));
    upstream.end();
  });
}
