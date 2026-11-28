import { rmSync } from "node:fs";
import { join } from "node:path";
import type { MaterializedReport, Spec } from "@hangar/protocol";
import { claudeCode } from "./claude.ts";
import { codex } from "./codex.ts";
import { readIfExists, replaceDir, writeOwned, type Owner } from "./fsutil.ts";
import { withInstructions } from "./instructions.ts";
import { opencode } from "./opencode.ts";
import { defaultSkillName, discoverSkills, fetchSkillSource, parseSkillSource, treeDigest, type FetchContext } from "./skills.ts";
import { resolveMcp, type AgentAdapter, type ResolvedMcp } from "./types.ts";

export const ADAPTERS: Record<string, AgentAdapter> = {
  [claudeCode.agent]: claudeCode,
  [codex.agent]: codex,
  [opencode.agent]: opencode,
};

export interface MaterializeOptions extends FetchContext {
  spec: Spec;
  secrets: Record<string, string>;
  home: string;
  owner: Owner;
  bundleHome: string;
  log: (line: string) => void;
  /** The environment's instructions with placeholders filled; undefined removes Hangar's region. */
  instructions?: string | undefined;
  /** Servers Hangar adds for every agent (the Artifactory MCP server); the spec's own of the same name win. */
  extraMcp?: Record<string, ResolvedMcp>;
}

interface State {
  mcp: string[];
  skills: string[];
}

/** Write each agent's native user-scope config from customizations.hangar.mcp and .skills. Never touches the repo. */
export async function materialize(options: MaterializeOptions): Promise<MaterializedReport> {
  const hangar = options.spec.customizations?.hangar ?? {};
  const adapters: AgentAdapter[] = [];
  for (const agent of hangar.agents ?? []) {
    const adapter = ADAPTERS[agent];
    if (adapter) adapters.push(adapter);
    else options.log(`no materializer for agent ${agent}; skipped`);
  }

  const statePath = join(options.home, ".local", "state", "hangar", "materialized.json");
  const previous: State = JSON.parse(readIfExists(statePath) ?? '{"mcp":[],"skills":[]}');

  const servers: Record<string, ResolvedMcp> = { ...options.extraMcp };
  for (const [name, server] of Object.entries(hangar.mcp ?? {})) if (server) servers[name] = resolveMcp(server, options.secrets);
  const stale = previous.mcp.filter((name) => !(name in servers));

  const written = new Map<string, string>();
  for (const adapter of adapters) {
    const path = adapter.configPath(options.home);
    writeOwned(path, adapter.render(readIfExists(path), servers, stale), 0o600, options.owner);
    written.set(adapter.agent, path);
    options.log(`${adapter.agent}: wrote ${Object.keys(servers).length} MCP server(s) to ${path}`);
  }

  const instructions: string[] = [];
  for (const adapter of adapters) {
    const path = adapter.instructionsPath(options.home);
    const existing = readIfExists(path);
    const next = withInstructions(existing, options.instructions);
    if (next !== undefined && next !== existing) {
      writeOwned(path, next, 0o644, options.owner);
      options.log(`${adapter.agent}: ${options.instructions === undefined ? "removed Hangar's instructions from" : "wrote the environment's instructions to"} ${path}`);
    }
    if (options.instructions !== undefined) instructions.push(path);
  }

  const skills: MaterializedReport["skills"] = [];
  for (const [index, source] of (hangar.skills ?? []).entries()) {
    const parsed = parseSkillSource(source, options.bundleHome);
    const root = await fetchSkillSource(parsed, join(options.tmp, `skill-${index}`), options);
    for (const skill of discoverSkills(root, defaultSkillName(parsed), source)) {
      const digest = treeDigest(skill.dir);
      const writtenTo = adapters.map((adapter) => join(adapter.skillsDir(options.home), skill.name));
      for (const dest of writtenTo) replaceDir(skill.dir, dest, options.owner);
      skills.push({ name: skill.name, source, digest, writtenTo });
      options.log(`skill ${skill.name} (${digest}) from ${source}`);
    }
  }
  for (const name of previous.skills.filter((name) => !skills.some((skill) => skill.name === name))) {
    for (const adapter of adapters) rmSync(join(adapter.skillsDir(options.home), name), { recursive: true, force: true });
  }

  const state: State = { mcp: Object.keys(servers), skills: skills.map((skill) => skill.name) };
  writeOwned(statePath, `${JSON.stringify(state)}\n`, 0o600, options.owner);

  return {
    agents: adapters.map((adapter) => adapter.agent),
    mcp: Object.entries(servers).map(([name, server]) => ({
      name,
      type: server.type,
      writtenTo: adapters.map((adapter) => written.get(adapter.agent)!),
    })),
    skills,
    ...(instructions.length ? { instructions } : {}),
  };
}
