import { dirname, join } from "node:path";
import { BootstrapReport, ECOSYSTEMS, Ecosystem, HangarError, type ComponentStatus } from "@hangar/protocol";
import { artifactoryClient } from "./client.ts";
import { loadConfig, loadCredentials, pkgPaths, readText, type PkgConfig, type PkgPaths } from "./config.ts";
import { detectDistro, osDefault } from "./distro.ts";
import { doctor, type DoctorReport } from "./doctor.ts";
import { dockerTags, findPackage, listRepositories, searchPackages, type FindContext, type FindResult } from "./find.ts";
import { installFromRepo, runManager } from "./install.ts";
import { serveMcp, type ToolName } from "./mcp.ts";
import { setup, type SetupResult } from "./setup.ts";
import { checkOsCommand } from "./sudo.ts";

export const VERSION = "0.1.0";

const USAGE = `hangar package: packages from Artifactory, the only package source in this environment

  hangar package setup <ecosystem|all>       write or repair tool configs (${ECOSYSTEMS.join(", ")})
  hangar package doctor                      what is configured, and how to fix what isn't
  hangar package find <ecosystem> <name> [version]
                                         the default repository first, then every repository of that type
  sudo hangar package install <apt|rpm> <package>… --repo <repository>
                                         an OS package from a repository that isn't this environment's source
  hangar package search <ecosystem> <query>  package names across every repository of that type
  hangar package tags <image>                an image's tags in every docker repository
  hangar package repos [ecosystem]           repositories, with each ecosystem's default
  hangar package mcp                         the same as MCP tools over stdio

Add --json for machine-readable output.`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  paths?: PkgPaths;
  sysRoot?: string;
  isRoot?: boolean;
  /** bootstrap.json, for the tools section of doctor; default beside the pkg directory. */
  report?: string;
}

/** Where bootstrap took each tool from; empty before bootstrap wrote it or outside an environment. */
function readComponents(path: string): ComponentStatus[] {
  const parsed = BootstrapReport.safeParse(JSON.parse(readText(path) ?? "{}"));
  return parsed.success ? (parsed.data.components ?? []) : [];
}

export function formatComponents(components: ComponentStatus[]): string {
  if (!components.length) return "Tools        not recorded (bootstrap.json has no components)";
  return table([["TOOL", "SOURCE", "VERSION", "PATH", "NOTE"], ...components.map((c) => [c.name, c.source, c.version ?? "", c.path ?? "", c.note ?? ""])]);
}

export function runtime(paths: PkgPaths, sysRoot?: string) {
  const config = loadConfig(paths);
  if (!config) throw new HangarError("not_found", "Artifactory is not configured for this environment (no /run/hangar/pkg/config.json): packages come from wherever the image points");
  const credentials = loadCredentials(paths);
  const client = artifactoryClient({ url: config.url, credentials, ca: config.ca ? readText(paths.ca) : undefined });
  const distro = detectDistro(sysRoot);
  const osRepo = async (ecosystem: "apt" | "rpm") => (distro && config.ecosystems[ecosystem] ? (await osDefault(ecosystem, distro, config, paths, client))?.repo : undefined);
  const findContext = async (ecosystem?: Ecosystem): Promise<FindContext> => ({
    client,
    config,
    osDefault: ecosystem === "apt" || ecosystem === "rpm" ? await osRepo(ecosystem) : undefined,
  });
  return { config, credentials, client, osRepo, findContext };
}

const table = (rows: string[][]): string => {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => (row[i] ?? "").length)));
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n");
};

export function formatFind(result: FindResult): string {
  const lines = [result.summary];
  for (const location of result.found) {
    lines.push("", `${location.repo}${location.default ? " (default)" : ""}${location.type && location.type !== "DEFAULT" ? ` [${location.type.toLowerCase()}]` : ""}: ${location.versions.join(", ")}`);
    for (const command of location.commands) lines.push(`  $ ${command}`);
    for (const snippet of location.snippets ?? []) lines.push(...snippet.split("\n").map((line) => `    ${line}`));
    if (location.note) lines.push(`  note: ${location.note}`);
  }
  if (result.skipped.length) lines.push("", "Not searched:", ...result.skipped.map((skip) => `  ${skip.repo}: ${skip.reason}`));
  return lines.join("\n");
}

export function formatSetup(results: SetupResult[]): string {
  return table([["ECOSYSTEM", "RESULT", ""], ...results.map((r) => [r.ecosystem, r.ok ? "ok" : "not set up", r.message])]);
}

export function formatDoctor(report: DoctorReport): string {
  return [
    `Artifactory  ${report.artifactory.url}: ${report.artifactory.detail}`,
    `Credential   ${report.artifactory.credential}`,
    `OS packages  ${report.osPackages}`,
    "",
    table([["ECOSYSTEM", "DEFAULT", "STATE", "DETAIL", "FIX"], ...report.ecosystems.map((row) => [row.ecosystem, row.default, row.state, row.detail, row.fix ?? ""])]),
  ].join("\n");
}

const ecosystemArg = (value: string | undefined, allowAll = false): Ecosystem | "all" => {
  if (allowAll && value === "all") return "all";
  const parsed = Ecosystem.safeParse(value);
  if (!parsed.success) throw new HangarError("invalid_spec", `expected an ecosystem (${ECOSYSTEMS.join(", ")}${allowAll ? " or all" : ""}), got ${value ?? "nothing"}`);
  return parsed.data;
};

export async function main(argv: string[], io: Io): Promise<number> {
  const paths = io.paths ?? pkgPaths();
  const isRoot = io.isRoot ?? process.getuid?.() === 0;
  const asJson = argv.includes("--json");
  const args = argv.filter((arg) => arg !== "--json");
  const [command, ...rest] = args;
  const print = (value: unknown, text: string) => io.out(asJson ? JSON.stringify(value, null, 2) : text);

  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.out(USAGE);
    return command ? 0 : 2;
  }
  if (command === "os") {
    const [manager = "", ...managerArgs] = rest;
    const checked = checkOsCommand(manager, managerArgs, loadConfig(paths)?.url ?? "");
    if ("refused" in checked) {
      io.err(checked.refused);
      return 1;
    }
    return runManager(checked.argv);
  }

  const components = () => readComponents(io.report ?? join(dirname(paths.dir), "bootstrap.json"));
  if (command === "doctor" && !loadConfig(paths)) {
    const tools = components();
    print({ artifactory: null, components: tools }, `${formatComponents(tools)}\n\nArtifactory  not configured for this environment: packages come from wherever the image points`);
    return 0;
  }
  const rt = runtime(paths, io.sysRoot);
  const call = async (name: ToolName, input: Record<string, unknown>): Promise<unknown> => {
    switch (name) {
      case "find_package": {
        const ecosystem = input.ecosystem as Ecosystem;
        return findPackage(await rt.findContext(ecosystem), ecosystem, String(input.name), input.version === undefined ? undefined : String(input.version));
      }
      case "search_packages":
        return searchPackages(await rt.findContext(input.ecosystem as Ecosystem), input.ecosystem as Ecosystem, String(input.query));
      case "docker_tags":
        return dockerTags(await rt.findContext("docker"), String(input.image));
      case "list_repositories": {
        const ecosystem = input.ecosystem as Ecosystem | undefined;
        const listed = await listRepositories(rt.client, ecosystem);
        const defaults = new Set<string>();
        for (const eco of ECOSYSTEMS) {
          const value = rt.config.ecosystems[eco];
          if (!value) continue;
          const repo = typeof value.default === "string" ? value.default : await rt.osRepo(eco as "apt" | "rpm");
          if (repo) defaults.add(repo);
        }
        return { repositories: listed.repos.map((repo) => ({ ...repo, default: defaults.has(repo.key) })), ...(listed.error ? { error: listed.error } : {}) };
      }
      case "configure":
        return setup(input.ecosystem as Ecosystem | "all", { config: rt.config, paths, credentials: rt.credentials, client: rt.client, isRoot, ...(io.sysRoot ? { sysRoot: io.sysRoot } : {}) });
      case "doctor":
        return doctor(rt.config, paths, rt.credentials, rt.client, { ...(io.sysRoot ? { sysRoot: io.sysRoot } : {}), osDefault: rt.osRepo });
    }
  };

  switch (command) {
    case "setup": {
      const results = (await call("configure", { ecosystem: ecosystemArg(rest[0], true) })) as SetupResult[];
      print(results, formatSetup(results));
      return results.every((result) => result.ok) ? 0 : 1;
    }
    case "doctor": {
      const report = (await call("doctor", {})) as DoctorReport;
      const tools = components();
      print({ ...report, components: tools }, `${formatDoctor(report)}\n\n${formatComponents(tools)}`);
      return report.ecosystems.every((row) => row.state === "ok" || row.state === "unavailable") ? 0 : 1;
    }
    case "find": {
      const [eco, name, version] = rest;
      if (!name) throw new HangarError("invalid_spec", "usage: hangar package find <ecosystem> <name> [version]");
      const result = (await call("find_package", { ecosystem: ecosystemArg(eco), name, ...(version ? { version } : {}) })) as FindResult;
      print(result, formatFind(result));
      return result.found.length ? 0 : 1;
    }
    case "install": {
      const [eco, ...installArgs] = rest;
      if (eco !== "apt" && eco !== "rpm") throw new HangarError("invalid_spec", "usage: sudo hangar package install <apt|rpm> <package>… --repo <repository>");
      const installed = await installFromRepo(eco, installArgs, { config: rt.config, paths, credentials: rt.credentials, client: rt.client, isRoot, ...(io.sysRoot ? { sysRoot: io.sysRoot } : {}) });
      (installed.code === 0 ? io.out : io.err)(installed.message);
      return installed.code;
    }
    case "search": {
      const [eco, query] = rest;
      if (!query) throw new HangarError("invalid_spec", "usage: hangar package search <ecosystem> <query>");
      const found = (await call("search_packages", { ecosystem: ecosystemArg(eco), query })) as { name: string; repos: string[] }[];
      print(found, found.length ? table([["NAME", "REPOSITORIES"], ...found.map((f) => [f.name, f.repos.join(", ")])]) : `nothing matches ${query}`);
      return 0;
    }
    case "tags": {
      if (!rest[0]) throw new HangarError("invalid_spec", "usage: hangar package tags <image>");
      const tags = (await call("docker_tags", { image: rest[0] })) as { repo: string; tags: string[] }[];
      print(tags, tags.length ? table([["REPOSITORY", "TAGS"], ...tags.map((t) => [t.repo, t.tags.join(", ")])]) : `${rest[0]} is in no docker repository`);
      return tags.length ? 0 : 1;
    }
    case "repos": {
      const listed = (await call("list_repositories", rest[0] ? { ecosystem: ecosystemArg(rest[0]) } : {})) as { repositories: { key: string; type: string; packageType: string; default: boolean }[]; error?: string };
      print(listed, listed.error ?? table([["KEY", "TYPE", "PACKAGE TYPE", ""], ...listed.repositories.map((r) => [r.key, r.type.toLowerCase(), r.packageType, r.default ? "default" : ""])]));
      return listed.error ? 1 : 0;
    }
    case "mcp":
      await serveMcp((name, input) => call(name, input as Record<string, unknown>), VERSION);
      return 0;
    default:
      io.err(`unknown command ${command}\n\n${USAGE}`);
      return 2;
  }
}
