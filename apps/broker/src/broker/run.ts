import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { AGENT_RUN_OUTPUT_LIMIT, IsletError, RunRequest, type RunEvent } from "@islet/protocol";
import { controlFailure, openControl, parseOrThrow, type ControlFailure } from "@islet/core";
import { addPersonal } from "@islet/telemetry";
import { WebSocket as WsWebSocket } from "ws";
import type { Principal } from "./auth.ts";
import type { Broker, ControlAccess } from "./broker.ts";
import { GATEWAY_UNREACHABLE } from "./gateways.ts";
import { pinnedLookup } from "./outbound.ts";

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
  if (access.agent) return agentRun(broker, access as ControlAccess & { envId: string; agent: NonNullable<ControlAccess["agent"]> }, run, res);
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
      // A registered gateway at the address checked just now, never a second lookup.
      ...(access.pinned ? { socketOptions: { lookup: pinnedLookup(access.pinned) } } : {}),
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
            // Whatever answered behind a registered gateway's name, if anything, is not said back.
            if (access.pinned) return reject(new IsletError("backend_unavailable", GATEWAY_UNREACHABLE));
            const at = new URL(access.url.replace(/^ws/, "http")).host;
            reject(runFailure(controlFailure(error), at, ref, broker.config.gatewayInternalUrl !== undefined));
            return;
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

/**
 * A run in an environment on an agent: a queued `control.run` call the agent answers with the command's output
 * (at most AGENT_RUN_OUTPUT_LIMIT per stream) once it exits, so nothing here dials the agent. The lines come all at
 * once at the end; output that must stream, or stdin, goes to the agent's gateway directly (islet run, islet shell: POST :connect).
 */
async function agentRun(broker: Broker, access: ControlAccess & { envId: string; agent: NonNullable<ControlAccess["agent"]> }, run: RunRequest, res: ServerResponse): Promise<void> {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  // The command's own timeout, and a minute more for the queue; without one, ten minutes.
  const timeoutMs = ((run.timeout ?? 540) + 60) * 1000;
  const answer = await broker.agents.control(access.agent.id, access.agent.provider, "control.run", { envId: access.envId, token: access.token, open: { type: "run", ...run } }, { signal: abort.signal, timeoutMs });
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  const line = (event: RunEvent) => res.write(`${JSON.stringify(event)}\n`);
  if (answer.stdout) line({ channel: "stdout", data: answer.stdout });
  if (answer.stderr) line({ channel: "stderr", data: answer.stderr });
  if (answer.truncated) line({ channel: "stderr", data: Buffer.from(`islet: output past ${AGENT_RUN_OUTPUT_LIMIT >> 20} MiB per stream was dropped by the agent; for long output, use islet run, which reads it from the agent's gateway directly\n`).toString("base64") });
  const { stdout: _stdout, stderr: _stderr, truncated: _truncated, ...exit } = answer;
  line({ channel: "exit", ...exit });
  res.end();
}

/**
 * Why a run never reached its command, by what the broker reached. Only an answer the gateway or the control runtime
 * marked as its own is put down to them; a key mismatch between the broker and either is the instance's fault, never
 * the user's sign-in (503, not 401). Anything else did not come from the gateway at all.
 */
export function runFailure(failure: ControlFailure | undefined, at: string, ref: string, internalUrlSet: boolean): IsletError {
  if (failure?.at === "gateway" && failure.verdict === "token-rejected") {
    return new IsletError("backend_unavailable", `the gateway at ${at} did not accept the broker's token: it checks tokens against the broker's signing keys (its /.well-known/jwks.json), so the gateway's brokerUrl must reach this broker`);
  }
  if (failure?.at === "gateway") {
    return new IsletError("backend_unavailable", `the environment's control runtime did not answer the gateway (it said ${failure.status}); it may be stopping, restarting or crashed: see islet status ${ref}`);
  }
  if (failure?.at === "runtime" && failure.verdict === "assertion-rejected") {
    return new IsletError("backend_unavailable", `the environment's control runtime did not accept the broker's token: the signing keys it was given (ISLET_ASSERTION_KEYS, or the broker's JWKS) do not hold the key the broker signs with now; it takes them when it starts, so islet pause ${ref} and islet resume ${ref} give it the current ones`);
  }
  if (failure?.at === "runtime") return new IsletError("backend_unavailable", `the environment's control runtime is busy (it said ${failure.status}); try again shortly`);
  const answered = failure?.status ? ` (something there that is not Islet's gateway answered ${failure.status})` : "";
  const hint = internalUrlSet ? "" : "; if the broker cannot reach the gateway there, set gatewayInternalUrl in its config";
  return new IsletError("backend_unavailable", `the broker could not reach the gateway at ${at}${answered}${hint}`);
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
  // The control plane never dials an agent: an interactive run goes to the agent's gateway, as a shell does.
  if (access.agent) throw new IsletError("conflict", `${ref} runs on an agent, which this control plane never dials: open the session at the agent's gateway directly (POST :connect, as islet run and islet shell do), or POST :run without an upgrade for output the agent sends back when the command exits`);
  const target = new URL(access.url.replace(/^ws/, "http"));
  const headers: Record<string, string> = {
    connection: "Upgrade",
    upgrade: "websocket",
    "x-islet-token": access.token,
  };
  for (const name of ["sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "traceparent"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  await new Promise<void>((resolve, reject) => {
    // A registered gateway at the address checked just now, never a second lookup; whatever answers there is not said back.
    const upstream = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method: "GET", headers, ...(access.pinned ? { lookup: pinnedLookup(access.pinned) } : {}) });
    const failed = (fallback: IsletError) => {
      if (!access.pinned) return reject(fallback);
      broker.logger.info("A run did not reach a registered gateway", { env_id: access.envId, reason: fallback.message });
      reject(new IsletError("backend_unavailable", GATEWAY_UNREACHABLE));
    };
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
      failed(new IsletError(response.statusCode === 401 ? "unauthorized" : "backend_unavailable", `the gateway answered ${response.statusCode} instead of connecting to the environment`));
    });
    upstream.on("error", (error) => failed(new IsletError("backend_unavailable", `the gateway is unreachable: ${error.message}`)));
    upstream.end();
  });
}
