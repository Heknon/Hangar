import { join } from "node:path";
import { mergeEntries, parseJsonConfig, type AgentAdapter, type ResolvedMcp } from "./types.ts";

const entry = (server: ResolvedMcp) =>
  server.type === "stdio"
    ? { type: "local", command: [server.command, ...server.args], environment: server.env, enabled: true }
    : { type: "remote", url: server.url, headers: server.headers, enabled: true };

/** OpenCode: global config ~/.config/opencode/opencode.json `mcp`, global skills in ~/.config/opencode/skills. */
export const opencode: AgentAdapter = {
  agent: "opencode",
  configPath: (home) => join(home, ".config", "opencode", "opencode.json"),
  instructionsPath: (home) => join(home, ".config", "opencode", "AGENTS.md"),
  skillsDir: (home) => join(home, ".config", "opencode", "skills"),
  render(existing, servers, remove) {
    const config = parseJsonConfig("~/.config/opencode/opencode.json", existing);
    const entries = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, entry(server)]));
    const out = { $schema: "https://opencode.ai/config.json", ...config, mcp: mergeEntries(config.mcp, entries, remove) };
    return `${JSON.stringify(out, null, 2)}\n`;
  },
};
