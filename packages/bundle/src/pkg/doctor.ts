import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ECOSYSTEMS, type Ecosystem } from "@hangar/protocol";
import type { ArtifactoryClient } from "./client.ts";
import { configured, readText, type PkgConfig, type PkgCredentials, type PkgPaths } from "./config.ts";
import { APT_GET, DNF, registryOf } from "./setup.ts";
import { npmRegistry, pypiIndex } from "./writers.ts";

export interface DoctorRow {
  ecosystem: Ecosystem;
  default: string;
  state: "ok" | "needs-setup" | "unavailable" | "not-configured";
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  artifactory: { url: string; reachable: boolean; detail: string; credential: string };
  osPackages: string;
  ecosystems: DoctorRow[];
}

export function which(names: readonly string[], path = process.env.PATH ?? ""): string | undefined {
  for (const dir of path.split(delimiter).filter(Boolean)) for (const name of names) if (existsSync(join(dir, name))) return name;
  return undefined;
}

export async function doctor(config: PkgConfig, paths: PkgPaths, credentials: PkgCredentials | undefined, client: ArtifactoryClient, options: { sysRoot?: string; osDefault?: (eco: "apt" | "rpm") => Promise<string | undefined> } = {}): Promise<DoctorReport> {
  const ping = await client.get("/api/system/ping", "text/plain").then(
    (result) => ({ reachable: result.status === 200, detail: result.status === 200 ? "reachable" : `answered HTTP ${result.status}` }),
    (error: unknown) => ({ reachable: false, detail: error instanceof Error ? error.message : String(error) }),
  );
  const credential = credentials
    ? `${credentials.username ?? "token"}${credentials.expiresAt ? ` (expires ${credentials.expiresAt})` : ""}`
    : "none: anonymous reads only (connect Artifactory under Account → Connected accounts in the Hangar console)";
  const root = options.sysRoot ?? "/";
  const contains = (path: string, text: string) => (readText(path) ?? "").includes(text);
  const rows: DoctorRow[] = [];
  for (const ecosystem of ECOSYSTEMS) {
    if (!configured(config, ecosystem)) continue;
    const value = config.ecosystems[ecosystem] as { default: string | Record<string, string> };
    const repo = typeof value.default === "string" ? value.default : ((await options.osDefault?.(ecosystem as "apt" | "rpm")) ?? "(none for this release)");
    const row = (state: DoctorRow["state"], detail: string, fix?: string): DoctorRow => ({ ecosystem, default: repo, state, detail, ...(fix ? { fix } : {}) });
    const setupFix = `hangar-pkg setup ${ecosystem}`;
    switch (ecosystem) {
      case "pypi": {
        const ok = contains(paths.pipConf, pypiIndex(config.url, repo)) && contains(paths.uvToml, pypiIndex(config.url, repo));
        const tool = which(["uv", "pip", "pip3"]);
        rows.push(ok ? row("ok", `pip.conf and uv.toml point at ${repo}${tool ? "" : "; neither pip nor uv is installed"}`) : row("needs-setup", "pip.conf or uv.toml is missing or points elsewhere", setupFix));
        break;
      }
      case "npm": {
        const ok = contains(paths.npmrc, `registry=${npmRegistry(config.url, repo)}`);
        rows.push(ok ? row("ok", `.npmrc points at ${repo}${which(["npm"]) ? "" : "; npm is not installed"}`) : row("needs-setup", ".npmrc is missing or points elsewhere", setupFix));
        break;
      }
      case "docker": {
        const registry = registryOf(config);
        const ok = existsSync(paths.dockerConfig) && (!credentials || contains(paths.dockerConfig, `"${registry}"`));
        rows.push(ok ? row("ok", `logged in to ${registry}${which(["docker", "podman"]) ? "" : "; neither docker nor podman is installed"}`) : row("needs-setup", `no login for ${registry}`, setupFix));
        break;
      }
      case "go":
        rows.push(contains(paths.goEnv, "GOPROXY=") ? row("ok", `GOPROXY is ${repo}`) : row("needs-setup", "go.env is missing", setupFix));
        break;
      case "maven":
        rows.push(existsSync(paths.maven) ? row("ok", `settings.xml mirrors through ${repo}`) : row("needs-setup", "settings.xml is missing", setupFix));
        break;
      case "apt":
      case "rpm": {
        const managers = ecosystem === "apt" ? APT_GET : DNF;
        if (!managers.some((path) => existsSync(join(root, path)))) continue;
        const file = join(root, ecosystem === "apt" ? "etc/apt/sources.list.d/hangar.sources" : "etc/yum.repos.d/hangar.repo");
        const os = config.osPackages;
        if (os.state !== "allowed") rows.push(row("unavailable", os.reason));
        else if (!existsSync(file) || !contains(file, `/${repo}`)) rows.push(row("needs-setup", `${file} is missing or points elsewhere`, `${os.sudo}hangar-pkg setup ${ecosystem}`));
        else rows.push(row("ok", `${ecosystem === "apt" ? "apt" : "dnf/yum"} uses ${repo}`));
        break;
      }
    }
  }
  return { artifactory: { url: config.url, ...ping, credential }, osPackages: `${config.osPackages.state}: ${config.osPackages.reason}`, ecosystems: rows };
}
