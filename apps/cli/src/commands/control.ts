import { ConnectResponse, HangarError, type WsEndpoint } from "@hangar/protocol";
import { openControl, type ControlConnection, type ControlHandlers } from "@hangar/core";
import type { ControlOpenInput } from "@hangar/protocol";
import type { BrokerClient } from "../broker.ts";

/**
 * What `hangar run`, `shell` and `ssh` share: the environment's control runtime, reached through the
 * gateway with a token from `:connect` (asked for by name; plain `connect` leaves it out).
 */

export async function controlEndpoint(client: BrokerClient, env: string): Promise<WsEndpoint & { token: string }> {
  const { endpoints } = await client.json(ConnectResponse, "POST", `/v1/environments/${encodeURIComponent(env)}:connect`, { body: { runtime: "control" } });
  const endpoint = endpoints.find((each): each is WsEndpoint => each.kind === "ws" && each.runtime === "control");
  if (!endpoint?.token) throw new HangarError("not_found", `${env} has no control runtime to connect to; it may still be starting (see hangar status ${env})`);
  return endpoint as WsEndpoint & { token: string };
}

/** Open one session on the environment's control runtime. */
export async function openSession(client: BrokerClient, env: string, open: ControlOpenInput, handlers: ControlHandlers): Promise<ControlConnection> {
  const endpoint = await controlEndpoint(client, env);
  return openControl({ url: endpoint.url, token: endpoint.token, open, handlers });
}

/** The CLI itself, as a command line another program (ssh's ProxyCommand) can run. */
export function selfCommand(argv: readonly string[] = process.argv, execPath = process.execPath): string[] {
  const script = argv[1];
  // From source (`bun apps/cli/src/bin.ts`), the script follows Bun; compiled, the executable is the CLI.
  return script && /\.(ts|js|mjs)$/.test(script) ? [execPath, script] : [execPath];
}

/** Write to stdout or stderr; once the reader has gone (`| head`), call `broken` instead of crashing on EPIPE. */
export function writeOut(stream: NodeJS.WriteStream, data: Uint8Array, broken: () => void): void {
  // The failure arrives as the stream's error event, after the write returned.
  if (!stream.listenerCount("error")) stream.on("error", broken);
  try {
    stream.write(data);
  } catch {
    broken();
  }
}

/** A word for an ssh_config line or a shell: quoted when it has to be. */
export function quoteWord(word: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(word) ? word : `"${word.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
