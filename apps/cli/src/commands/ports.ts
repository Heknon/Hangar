import { createServer, type Server, type Socket } from "node:net";
import { ExposedPort, HangarError, PortList, PreviewLink, type WsEndpoint } from "@hangar/protocol";
import { openControl, type ControlConnection } from "@hangar/core";
import { parse, positionals } from "../args.ts";
import type { BrokerClient } from "../broker.ts";
import { clientFor, environments } from "../api.ts";
import { json, next, table, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { envArg } from "./common.ts";
import { controlEndpoint } from "./control.ts";

/**
 * `hangar port` (next.md sections 2 and 4): a preview URL through the gateway, a local tunnel over the control
 * runtime's tcp channel, and the ports an environment exposes.
 */

export const previewUsage = `usage: hangar port preview [<env>] <port> [--link <time> | --private] [--json]

Expose a port of the environment and print its preview URL, served through
Hangar's gateway. Only people who may connect to the environment can open it;
a browser without access is sent to sign in first.

  --link <time>  also make a share link that lets anyone with it in, for
                 that long: 30m, 2h or 1d (the operator's policy caps it)
  --private      make a port that has share links private again: its links
                 stop working

Without either, a port already exposed stays as it is. The app must listen
on 127.0.0.1 or 0.0.0.0 inside.

Example: hangar port preview my-app 3000
`;

export const forwardUsage = `usage: hangar port forward [<env>] <port> [--local-port <n>]

Listen on localhost on this machine and carry each connection to <port>
inside the environment, through the gateway. Nothing is made public. Runs
until Ctrl-C.

  --local-port <n>  the port to listen on here (default: the same number)

Example: hangar port forward my-app 5432 --local-port 15432
`;

export const listUsage = `usage: hangar port list [<env>] [--json]

The environment's exposed ports: who may open each preview, its share links
and its URL.
`;

export const closeUsage = `usage: hangar port close [<env>] <port> [--json]

Stop exposing a port: its preview stops answering and its share links are
revoked. What runs on the port inside the environment keeps running.
`;

/** `[<env>] <port>`: a lone number is the port (the environment is then this one, or asked for). */
function envAndPort(rest: readonly string[], usage: string): { env: string | undefined; port: number } {
  const [first, second] = positionals(rest, ["env", "port"], usage, 1);
  const [given, text] = second === undefined ? [undefined, first] : [first, second];
  if (text === undefined) throw new UsageError("missing <port>", usage);
  return { env: given, port: portNumber(text, "<port>", usage) };
}

function portNumber(text: string, what: string, usage: string): number {
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new UsageError(`${what} takes a port number from 1 to 65535, not ${text}`, usage);
  return port;
}

const portsPath = (env: string) => `/v1/environments/${encodeURIComponent(env)}/ports`;

const UNITS: Record<string, string> = { s: "second", m: "minute", h: "hour", d: "day" };
const inWords = (duration: string) => {
  const n = Number(duration.slice(0, -1));
  return `${n} ${UNITS[duration.slice(-1)]}${n === 1 ? "" : "s"}`;
};
const clock = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

async function preview(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { values, positionals: rest } = parse(argv, { link: { type: "string" }, private: { type: "boolean" }, json: { type: "boolean" } }, previewUsage);
  const { env: given, port } = envAndPort(rest, previewUsage);
  if (values.link !== undefined && !/^\d+[smhd]$/.test(values.link)) throw new UsageError(`--link takes a time like 30m, 2h or 1d, not ${values.link}`, previewUsage);
  if (values.link !== undefined && values.private) throw new UsageError("--link and --private go one way each; give one", previewUsage);
  const env = await envArg({ ...ctx, json: values.json === true }, given, previewUsage, environments(client));
  // Neither flag: a port already exposed keeps its visibility (and its links); a new one is private.
  const visibility = values.link !== undefined ? "link" : values.private ? "private" : undefined;
  const exposed = await client.json(ExposedPort, "POST", portsPath(env), { body: { port, protocol: "http", ...(visibility ? { visibility } : {}) } });
  const link = values.link === undefined ? undefined : await client.json(PreviewLink, "POST", `${portsPath(env)}/${port}/links`, { body: { expiresIn: values.link } });
  if (values.json) {
    ctx.out(json({ ...exposed, ...(link ? { link } : {}) }));
    return 0;
  }
  if (link) {
    ctx.out(`Share link to port ${port} of ${env}, for ${inWords(values.link!)} (until ${clock(link.expiresAt)}):\n${link.url}\n`);
    ctx.out("Anyone with the link can open the preview until then. It is shown only once.\n");
    ctx.out(next(`hangar port preview ${env} ${port} --private makes it private again and revokes the link`));
    return 0;
  }
  ctx.out(`Preview of port ${port} of ${env}, for people who may connect to it:\n${exposed.url}\n`);
  ctx.out(next(`open the URL in a browser, or share it with --link 1h`));
  return 0;
}

async function list(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, listUsage);
  const [given] = positionals(rest, ["env"], listUsage, 1);
  const env = await envArg({ ...ctx, json: values.json === true }, given, listUsage, environments(client));
  const { items } = await client.json(PortList, "GET", portsPath(env));
  if (values.json) {
    ctx.out(json({ items }));
    return 0;
  }
  if (!items.length) {
    ctx.out(`${env} exposes no ports.\n`);
    ctx.out(next(`hangar port preview ${env} <port>`));
    return 0;
  }
  const who = (port: ExposedPort) => (port.visibility === "link" ? `link (${port.links.length} live)` : "private");
  ctx.out(table(["port", "open to", "url"], items.map((port) => [String(port.port), who(port), port.url])));
  ctx.out(next(`hangar port forward ${env} <port> to reach one from this machine`));
  return 0;
}

async function close(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { values, positionals: rest } = parse(argv, { json: { type: "boolean" } }, closeUsage);
  const { env: given, port } = envAndPort(rest, closeUsage);
  const env = await envArg({ ...ctx, json: values.json === true }, given, closeUsage, environments(client));
  await client.json(ExposedPort.partial(), "DELETE", `${portsPath(env)}/${port}`);
  if (values.json) {
    ctx.out(json({ port, closed: true }));
    return 0;
  }
  ctx.out(`Closed port ${port} of ${env}: its preview no longer answers, and its share links are revoked.\n`);
  ctx.out(next(`hangar port list ${env}`));
  return 0;
}

/** A control runtime endpoint, asked for again shortly before its token runs out. */
function endpoints(client: BrokerClient, env: string) {
  let current: (WsEndpoint & { token: string }) | undefined;
  return async () => {
    const left = current?.expiresAt ? Date.parse(current.expiresAt) - Date.now() : 0;
    if (!current || left < 60_000) current = await controlEndpoint(client, env);
    return current;
  };
}

async function forward(argv: string[], ctx: Ctx): Promise<number> {
  const client = clientFor(ctx);
  const { values, positionals: rest } = parse(argv, { "local-port": { type: "string" }, json: { type: "boolean" } }, forwardUsage);
  if (values.json) throw new UsageError("hangar port forward runs until stopped and has no JSON output", forwardUsage);
  const { env: given, port } = envAndPort(rest, forwardUsage);
  const localPort = values["local-port"] === undefined ? port : portNumber(values["local-port"], "--local-port", forwardUsage);
  const env = await envArg(ctx, given, forwardUsage, environments(client));
  const endpoint = endpoints(client, env);
  // Fails here, before listening, when the environment cannot be reached at all (paused, no control runtime).
  await endpoint();

  const open = new Set<Socket>();
  let count = 0;
  let stopping = false;
  // Half-open: a client that has sent all it will (a half-close) still gets the answer.
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    const id = ++count;
    open.add(socket);
    socket.pause();
    let connection: ControlConnection | undefined;
    let opened = false;
    const done = () => {
      open.delete(socket);
      socket.destroy();
    };
    socket.on("error", () => connection?.close());
    socket.on("close", () => (open.delete(socket), connection?.close()));
    void endpoint().then(
      ({ url, token }) => {
        connection = openControl({
          url,
          token,
          open: { type: "tcp", port },
          handlers: {
            opened: () => ((opened = true), socket.resume()),
            stdout: (data) => {
              if (!socket.write(data)) {
                connection!.pause();
                socket.once("drain", () => connection!.resume());
              }
            },
            exit: () => socket.end(),
            error: (error) => {
              // Closed from this side (the local client left, or Ctrl-C): nothing to report.
              if (!socket.destroyed && !stopping) ctx.err(`connection ${id}: ${error.message}${opened ? "" : nothingListens(error, env, port)}\n`);
              done();
            },
            close: () => (opened ? socket.end() : done()),
          },
        });
        socket.on("data", (chunk: Buffer) => {
          connection!.write(chunk);
          if (connection!.buffered > 4 << 20) {
            socket.pause();
            const wait = setInterval(() => connection!.buffered < 1 << 20 && (clearInterval(wait), socket.resume()), 20);
          }
        });
        socket.on("end", () => connection!.closeStdin());
      },
      (error: unknown) => {
        ctx.err(`connection ${id}: ${HangarError.wrap(error).message}\n`);
        done();
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") reject(new HangarError("conflict", `localhost:${localPort} is already in use on this machine; pick another with --local-port`));
      else if (error.code === "EACCES") reject(new HangarError("forbidden", `this machine does not let you listen on port ${localPort}; pick one above 1023 with --local-port`));
      else reject(error);
    });
    server.listen(localPort, "127.0.0.1", () => resolve());
  });
  const listening = (server.address() as { port: number }).port;
  ctx.err(`Forwarding localhost:${listening} to port ${port} in ${env}. Nothing is public. Ctrl-C stops.\n`);
  await new Promise<void>((resolve) => {
    const stop = () => {
      stopping = true;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      for (const socket of open) socket.destroy();
      server.close(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  ctx.err("Stopped forwarding.\n");
  return 0;
}

/** The next step when a connection found nothing on the port. */
function nothingListens(error: HangarError, env: string, port: number): string {
  return /nothing listens/.test(error.message) ? `; start it in the environment (hangar shell ${env}) and connect again` : `; port ${port} could not be reached`;
}

export const portCommands: Command[] = [
  { path: ["port", "preview"], args: "[<env>] <port>", section: "Ports", summary: "a preview URL; --link shares it for a while", usage: previewUsage, run: preview },
  { path: ["port", "forward"], args: "[<env>] <port>", section: "Ports", summary: "tunnel a port to localhost, nothing public", usage: forwardUsage, run: forward },
  { path: ["port", "list"], args: "[<env>]", section: "Ports", summary: "the environment's exposed ports and their URLs", usage: listUsage, run: list },
  { path: ["port", "close"], args: "[<env>] <port>", section: "Ports", summary: "stop exposing a port and revoke its links", usage: closeUsage, run: close },
];

/** `preview: port 5173 at <url>` for each port the environment exposes (its forwardPorts after `new`); nothing when it cannot say. */
export async function previewLines(client: BrokerClient, env: string): Promise<string> {
  const ports = await client.json(PortList, "GET", portsPath(env)).then((list) => list.items, () => []);
  return ports.map((port) => `preview: port ${port.port} at ${port.url}\n`).join("");
}
