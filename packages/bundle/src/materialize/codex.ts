import { join } from "node:path";
import type { AgentAdapter, ResolvedMcp } from "./types.ts";

const key = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));
const str = (value: string) => JSON.stringify(value);
const inlineTable = (map: Record<string, string>) => {
  const pairs = Object.entries(map).map(([k, v]) => `${key(k)} = ${str(v)}`);
  return pairs.length ? `{ ${pairs.join(", ")} }` : "{}";
};

/** Split a TOML dotted key, honoring basic and literal quoted segments. */
export function splitTomlKey(text: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < text.length) {
    while (text[i] === " " || text[i] === "\t") i++;
    let part = "";
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i]!;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (quote === '"' && text[i] === "\\") i++;
        part += text[i] ?? "";
        i++;
      }
      i++;
    } else {
      while (i < text.length && text[i] !== "." && text[i] !== " " && text[i] !== "\t") part += text[i++];
    }
    parts.push(part);
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] === ".") i++;
  }
  return parts;
}

const HEADER = /^\s*\[\[?([^\]]+)\]\]?\s*(#.*)?$/;

/** Drop `[mcp_servers.<name>]` tables (and their subtables) for each name, keeping everything else verbatim. */
export function removeMcpTables(text: string, names: ReadonlySet<string>): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    const header = HEADER.exec(line);
    if (header) {
      const path = splitTomlKey(header[1]!);
      skipping = path[0] === "mcp_servers" && path.length >= 2 && names.has(path[1]!);
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n");
}

function table(name: string, server: ResolvedMcp): string {
  const lines = [`[mcp_servers.${key(name)}]`];
  if (server.type === "stdio") {
    lines.push(`command = ${str(server.command)}`, `args = [${server.args.map(str).join(", ")}]`);
    if (Object.keys(server.env).length) lines.push(`env = ${inlineTable(server.env)}`);
  } else {
    lines.push(`url = ${str(server.url)}`);
    if (Object.keys(server.headers).length) lines.push(`http_headers = ${inlineTable(server.headers)}`);
  }
  return lines.join("\n");
}

/** Codex: `[mcp_servers.<name>]` tables in ~/.codex/config.toml, skills in ~/.codex/skills. */
export const codex: AgentAdapter = {
  agent: "codex",
  configPath: (home) => join(home, ".codex", "config.toml"),
  instructionsPath: (home) => join(home, ".codex", "AGENTS.md"),
  skillsDir: (home) => join(home, ".codex", "skills"),
  render(existing, servers, remove) {
    const kept = removeMcpTables(existing ?? "", new Set([...remove, ...Object.keys(servers)])).replace(/\s+$/, "");
    const tables = Object.entries(servers).map(([name, server]) => table(name, server));
    return `${[kept, ...tables].filter(Boolean).join("\n\n")}\n`;
  },
};
