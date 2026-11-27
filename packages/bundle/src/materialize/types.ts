import { HangarError, type McpServer } from "@hangar/protocol";
import { expandSecrets } from "@hangar/core";

export type ResolvedMcp =
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { type: "http"; url: string; headers: Record<string, string> };

export interface AgentAdapter {
  agent: string;
  configPath(home: string): string;
  /** New config file text: `servers` written, every name in `remove` (and in `servers`) replaced. */
  render(existing: string | undefined, servers: Record<string, ResolvedMcp>, remove: readonly string[]): string;
  skillsDir(home: string): string;
  /** The agent's user-scope instructions file (memory), where the environment's instructions go. */
  instructionsPath(home: string): string;
}

function expandMap(map: Record<string, string | null> | undefined, secrets: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map ?? {})) if (value !== null) out[key] = expandSecrets(value, secrets);
  return out;
}

export function resolveMcp(server: McpServer, secrets: Record<string, string>): ResolvedMcp {
  return server.type === "stdio"
    ? { type: "stdio", command: server.command, args: server.args ?? [], env: expandMap(server.env, secrets) }
    : { type: "http", url: server.url, headers: expandMap(server.headers, secrets) };
}

export function parseJsonConfig(path: string, text: string | undefined): Record<string, unknown> {
  if (text === undefined || !text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new HangarError("invalid_spec", `${path} is not valid JSON; refusing to overwrite it`, { cause });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HangarError("invalid_spec", `${path} is not a JSON object; refusing to overwrite it`);
  }
  return value as Record<string, unknown>;
}

export function mergeEntries(
  existing: unknown,
  entries: Record<string, unknown>,
  remove: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? { ...existing } : {};
  for (const name of remove) delete out[name];
  return { ...out, ...entries };
}
