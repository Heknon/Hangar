import { join } from "node:path";
import { mergeEntries, parseJsonConfig, type AgentAdapter, type ResolvedMcp } from "./types.ts";

const entry = (server: ResolvedMcp) =>
  server.type === "stdio"
    ? { type: "stdio", command: server.command, args: server.args, env: server.env }
    : { type: "http", url: server.url, ...(Object.keys(server.headers).length ? { headers: server.headers } : {}) };

/** Claude Code: user-scope `mcpServers` in ~/.claude.json (which also holds unrelated app state), skills in ~/.claude/skills. */
export const claudeCode: AgentAdapter = {
  agent: "claude-code",
  configPath: (home) => join(home, ".claude.json"),
  instructionsPath: (home) => join(home, ".claude", "CLAUDE.md"),
  skillsDir: (home) => join(home, ".claude", "skills"),
  render(existing, servers, remove) {
    const config = parseJsonConfig("~/.claude.json", existing);
    const entries = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, entry(server)]));
    config.mcpServers = mergeEntries(config.mcpServers, entries, remove);
    return `${JSON.stringify(config, null, 2)}\n`;
  },
};
