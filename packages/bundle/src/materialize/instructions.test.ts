import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { materialize } from "./index.ts";
import { BEGIN, END, withInstructions } from "./instructions.ts";

describe("environment instructions", () => {
  it("replaces only Hangar's region, keeps the user's text byte for byte, and removes the region when there are none", () => {
    const first = withInstructions("My own notes.\n", "# Env\n\nUse Artifactory.")!;
    expect(first).toBe(`${BEGIN}\n<!-- Written by Hangar at every start; edit outside these markers. -->\n# Env\n\nUse Artifactory.\n${END}\n\nMy own notes.\n`);
    const edited = `${first}More notes.\n`;
    const second = withInstructions(edited, "# Env\n\nChanged.")!;
    expect(second).toBe(edited.replace("Use Artifactory.", "Changed."));
    expect(withInstructions(second, "# Env\n\nChanged.")).toBe(second);
    expect(withInstructions(second, undefined)).toBe("My own notes.\nMore notes.\n");
    expect(withInstructions(undefined, undefined)).toBeUndefined();
    expect(withInstructions(`Top\n${BEGIN}\nold\n${END}\nBottom\n`, "new")).toBe(`Top\n${BEGIN}\n<!-- Written by Hangar at every start; edit outside these markers. -->\nnew\n${END}\nBottom\n`);
  });

  it("materializes the instructions for every agent's user-scope file, and the Artifactory MCP server", async () => {
    const home = mkdtempSync(join(tmpdir(), "hangar-instr-"));
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "# Mine\n\nAlways use tabs.\n");
    const report = await materialize({
      spec: { customizations: { hangar: { agents: ["claude-code", "codex", "opencode"] } } },
      secrets: {},
      home,
      owner: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
      bundleHome: "/opt/hangar",
      tmp: join(home, "tmp"),
      log: () => {},
      runGit: async () => 1,
      instructions: "# Environment instructions (from Hangar)\n\nPackages come only from Artifactory (https://a.corp/artifactory).",
      extraMcp: { artifactory: { type: "stdio", command: "/opt/hangar/bin/hangar", args: ["package", "mcp"], env: {} } },
    });
    const files = [join(home, ".claude/CLAUDE.md"), join(home, ".codex/AGENTS.md"), join(home, ".config/opencode/AGENTS.md")];
    expect(report.instructions).toEqual(files);
    for (const file of files) expect(readFileSync(file, "utf8")).toContain("Packages come only from Artifactory (https://a.corp/artifactory).");
    expect(readFileSync(files[0]!, "utf8").endsWith(`${END}\n\n# Mine\n\nAlways use tabs.\n`)).toBe(true);
    expect(report.mcp.map((server) => server.name)).toEqual(["artifactory"]);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.artifactory).toEqual({ type: "stdio", command: "/opt/hangar/bin/hangar", args: ["package", "mcp"], env: {} });
    expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toContain('[mcp_servers.artifactory]\ncommand = "/opt/hangar/bin/hangar"');
  });
});
