import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { claudeCode } from "./claude.ts";
import { codex, removeMcpTables, splitTomlKey } from "./codex.ts";
import { materialize } from "./index.ts";
import { opencode } from "./opencode.ts";
import { resolveMcp, type ResolvedMcp } from "./types.ts";

const secrets = { "gitlab-token": "glpat-123" };
const servers: Record<string, ResolvedMcp> = {
  gitlab: resolveMcp({ type: "stdio", command: "/opt/mcp/gitlab-mcp", args: ["--read-only"], env: { GITLAB_TOKEN: "${secret:gitlab-token}", DROP: null } }, secrets),
  docs: resolveMcp({ type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${secret:gitlab-token}" } }, secrets),
};

describe("Claude Code adapter", () => {
  it("writes user-scope mcpServers", () => {
    expect(JSON.parse(claudeCode.render(undefined, servers, []))).toEqual({
      mcpServers: {
        gitlab: { type: "stdio", command: "/opt/mcp/gitlab-mcp", args: ["--read-only"], env: { GITLAB_TOKEN: "glpat-123" } },
        docs: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer glpat-123" } },
      },
    });
  });

  it("merges into an existing ~/.claude.json without clobbering other keys or servers", () => {
    const existing = JSON.stringify({
      numStartups: 4,
      projects: { "/w": { allowedTools: [] } },
      mcpServers: { mine: { type: "stdio", command: "/bin/mine" }, gitlab: { type: "stdio", command: "/old" }, stale: { type: "stdio", command: "/x" } },
    });
    const out = JSON.parse(claudeCode.render(existing, servers, ["stale"]));
    expect(out.numStartups).toBe(4);
    expect(out.projects).toEqual({ "/w": { allowedTools: [] } });
    expect(Object.keys(out.mcpServers)).toEqual(["mine", "gitlab", "docs"]);
    expect(out.mcpServers.gitlab.command).toBe("/opt/mcp/gitlab-mcp");
  });

  it("refuses to overwrite a file that is not JSON", () => {
    expect(() => claudeCode.render("{nope", servers, [])).toThrow(/not valid JSON/);
  });
});

describe("Codex adapter", () => {
  it("writes [mcp_servers.<name>] tables", () => {
    expect(codex.render(undefined, servers, [])).toBe(`[mcp_servers.gitlab]
command = "/opt/mcp/gitlab-mcp"
args = ["--read-only"]
env = { GITLAB_TOKEN = "glpat-123" }

[mcp_servers.docs]
url = "https://mcp.example.com/mcp"
http_headers = { Authorization = "Bearer glpat-123" }
`);
  });

  it("keeps the user's settings and replaces only Hangar's tables", () => {
    const existing = `model = "o3"

[mcp_servers.gitlab]
command = "/old"

[mcp_servers.gitlab.env]
OLD = "1"

[mcp_servers."mine"]
command = "/bin/mine"

[profiles.fast]
model = "mini"
`;
    const out = codex.render(existing, { gitlab: servers.gitlab! }, []);
    expect(out).toBe(`model = "o3"

[mcp_servers."mine"]
command = "/bin/mine"

[profiles.fast]
model = "mini"

[mcp_servers.gitlab]
command = "/opt/mcp/gitlab-mcp"
args = ["--read-only"]
env = { GITLAB_TOKEN = "glpat-123" }
`);
  });

  it("quotes keys that are not bare", () => {
    expect(codex.render(undefined, { "my server": { type: "stdio", command: "/x", args: [], env: { "A.B": "1" } } }, [])).toBe(
      `[mcp_servers."my server"]\ncommand = "/x"\nargs = []\nenv = { "A.B" = "1" }\n`,
    );
    expect(splitTomlKey(`mcp_servers."my server".env`)).toEqual(["mcp_servers", "my server", "env"]);
    expect(removeMcpTables(`[mcp_servers."my server"]\ncommand = "/x"\n`, new Set(["my server"]))).toBe("");
  });
});

describe("OpenCode adapter", () => {
  it("writes local and remote mcp entries", () => {
    expect(JSON.parse(opencode.render(undefined, servers, []))).toEqual({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        gitlab: { type: "local", command: ["/opt/mcp/gitlab-mcp", "--read-only"], environment: { GITLAB_TOKEN: "glpat-123" }, enabled: true },
        docs: { type: "remote", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer glpat-123" }, enabled: true },
      },
    });
  });

  it("keeps other settings", () => {
    const out = JSON.parse(opencode.render(JSON.stringify({ theme: "dark", mcp: { mine: { type: "local", command: ["/x"] } } }), servers, []));
    expect(out.theme).toBe("dark");
    expect(Object.keys(out.mcp)).toEqual(["mine", "gitlab", "docs"]);
  });
});

describe("materialize", () => {
  const fixture = join(import.meta.dirname, "..", "..", "test-fixtures", "skills", "hello");
  const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

  it("writes every agent's config at mode 0600, copies skills and drops stale entries on the next run", async () => {
    const home = mkdtempSync(join(tmpdir(), "hangar-mat-"));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ userID: "u1" }));
    const run = (hangar: Record<string, unknown>) =>
      materialize({
        spec: { customizations: { hangar } },
        secrets,
        home,
        owner,
        bundleHome: "/opt/hangar",
        tmp: join(home, "tmp"),
        log: () => {},
        runGit: async () => 1,
      });
    const report = await run({
      agents: ["claude-code", "codex", "opencode", "gemini"],
      mcp: { gitlab: { type: "stdio", command: "/opt/mcp/gitlab-mcp", env: { T: "${secret:gitlab-token}" } }, gone: null },
      skills: [`file://${fixture}`],
    });
    expect(report.agents).toEqual(["claude-code", "codex", "opencode"]);
    expect(report.mcp).toEqual([
      { name: "gitlab", type: "stdio", writtenTo: [join(home, ".claude.json"), join(home, ".codex/config.toml"), join(home, ".config/opencode/opencode.json")] },
    ]);
    expect(report.skills).toHaveLength(1);
    expect(report.skills[0]).toMatchObject({ name: "hello", digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    for (const path of report.mcp[0]!.writtenTo) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).userID).toBe("u1");
    expect(readFileSync(join(home, ".codex/skills/hello/SKILL.md"), "utf8")).toContain("hello from hangar");

    await run({ agents: ["claude-code"], mcp: {}, skills: [] });
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers).toEqual({});
    expect(() => statSync(join(home, ".claude/skills/hello"))).toThrow();
  });
});
