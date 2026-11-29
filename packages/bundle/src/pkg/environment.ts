import { mkdirSync, rmSync } from "node:fs";
import { ECOSYSTEMS, type EnvironmentArtifactory, type OperatorEnvironment } from "@hangar/protocol";
import { fillPlaceholders } from "@hangar/core";
import type { UserInfo } from "../user.ts";
import { artifactoryClient } from "./client.ts";
import { pkgEnv, usable, writePrivate, type OsPackages, type PkgConfig, type PkgPaths } from "./config.ts";
import { detectDistro, osDefault } from "./distro.ts";
import { installCa, setup, type SetupResult } from "./setup.ts";
import { installSudo, osPackagesState } from "./sudo.ts";

export interface PackagesOptions {
  operator: OperatorEnvironment | undefined;
  user: UserInfo;
  isRoot: boolean;
  bundleHome: string;
  paths: PkgPaths;
  sysRoot?: string;
  log: (line: string) => void;
}

export interface Packages {
  /** For runtimes, hooks and /etc/profile.d. */
  env: Record<string, string>;
  config: PkgConfig | undefined;
  osPackages: OsPackages;
}

/** Bootstrap's packages step: the CA, the OS package rule (sudo), and hangar package's config. Tool configs follow in `configure`. */
export function preparePackages(options: PackagesOptions): Packages {
  const { operator, user, isRoot, paths, log } = options;
  const owner = { uid: user.uid, gid: user.gid };
  const osContext = { allowed: operator?.osPackages === "allow", isRoot, user: user.name, ...(options.sysRoot ? { sysRoot: options.sysRoot } : {}) };
  const osPackages = osPackagesState(osContext);
  const sudo = installSudo({ ...osContext, bundleHome: options.bundleHome, log });
  if (sudo.length) log(`OS packages: sudo rule ${sudo[0]} for ${user.name}`);
  log(`OS packages: ${osPackages.state}`);

  mkdirSync(paths.dir, { recursive: true, mode: 0o755 });
  if (operator?.ca) {
    installCa(operator.ca, paths, undefined, { isRoot, ...(options.sysRoot ? { sysRoot: options.sysRoot } : {}), log });
    log(`trusting the operator's CA (${paths.caBundle})`);
  }
  const artifactory = operator?.artifactory;
  let config: PkgConfig | undefined;
  if (artifactory) {
    config = { url: artifactory.url, ecosystems: artifactory.ecosystems, ca: !!operator?.ca, osPackages, user: { name: user.name, uid: user.uid, gid: user.gid, home: user.home } };
    writePrivate(paths.config, `${JSON.stringify(config, null, 2)}\n`, undefined, 0o644);
    log(`Artifactory ${artifactory.url}: ${ECOSYSTEMS.filter((eco) => artifactory.ecosystems[eco]).join(", ") || "no ecosystems"}`);
  }
  return { env: pkgEnv(paths, { artifactory: !!artifactory, ca: !!operator?.ca, ecosystems: artifactory?.ecosystems ?? {} }), config, osPackages };
}

/** The credential agent's hook: the owner's token (or none) to tmpfs, then every tool config rewritten with it. */
export async function configure(config: PkgConfig, paths: PkgPaths, credentials: EnvironmentArtifactory | undefined, options: { isRoot: boolean; sysRoot?: string; log?: (line: string) => void }): Promise<SetupResult[]> {
  const owner = { uid: config.user.uid, gid: config.user.gid };
  const usableCredentials = credentials && usable(credentials) ? credentials : undefined;
  if (credentials && !usableCredentials) options.log?.("ignoring an Artifactory credential with whitespace in it");
  for (const [path, fileOwner] of [[paths.credentials, options.isRoot ? owner : undefined], ...(options.isRoot ? [[paths.systemCredentials, undefined] as const] : [])] as const) {
    if (usableCredentials) writePrivate(path, `${JSON.stringify(usableCredentials)}\n`, fileOwner);
    else rmSync(path, { force: true });
  }
  return setup("all", { config, paths, credentials: usableCredentials, isRoot: options.isRoot, ...(options.sysRoot ? { sysRoot: options.sysRoot } : {}), ...(options.log ? { log: options.log } : {}) });
}

/** Values for the instructions' `{{…}}` placeholders, from this environment's real configuration. */
export async function placeholderValues(options: { config: PkgConfig | undefined; osPackages: OsPackages; paths: PkgPaths; network: string | undefined; forges: readonly string[]; workspace: string; sysRoot?: string; ca?: string | undefined }): Promise<Record<string, string>> {
  const { config } = options;
  const values: Record<string, string> = {
    "network.profile": options.network ?? "the default",
    forges: options.forges.length ? options.forges.join(", ") : "none connected",
    workspace: options.workspace,
    "artifactory.url": config?.url ?? "not configured",
  };
  const distro = detectDistro(options.sysRoot);
  const client = config ? artifactoryClient({ url: config.url, ca: options.ca }) : undefined;
  for (const ecosystem of ECOSYSTEMS) {
    const value = config?.ecosystems[ecosystem];
    let repo: string | undefined;
    if (value && typeof value.default === "string") repo = value.default;
    else if (value && config && distro && (ecosystem === "apt" || ecosystem === "rpm")) repo = (await osDefault(ecosystem, distro, config, options.paths, client).catch(() => undefined))?.repo;
    values[`artifactory.${ecosystem}.default`] = repo ?? (value ? "none for this release" : "not configured");
  }
  values.osPackages = fillPlaceholders(options.osPackages.reason, values);
  return values;
}
