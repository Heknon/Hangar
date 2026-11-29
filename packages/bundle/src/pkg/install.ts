import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PACKAGE_TYPE, RepoKey } from "@hangar/protocol";
import type { ArtifactoryClient } from "./client.ts";
import type { PkgConfig, PkgCredentials, PkgPaths } from "./config.ts";
import { detectDistro } from "./distro.ts";
import { listRepositories } from "./find.ts";
import { APT_GET, DNF } from "./setup.ts";
import { APT_OPTIONS, APT_PACKAGE, DNF_OPTIONS, RPM_PACKAGE } from "./sudo.ts";
import { aptAuth, aptPin, aptSources, yumRepo } from "./writers.ts";

export interface InstallContext {
  config: PkgConfig;
  paths: PkgPaths;
  credentials: PkgCredentials | undefined;
  client: ArtifactoryClient;
  isRoot: boolean;
  /** Where /etc, /usr and /var live; "/" except in tests. */
  sysRoot?: string;
  /** Runs a package manager, returning its exit status. */
  run?: (argv: string[]) => number;
  log?: (line: string) => void;
}

export interface InstallResult {
  code: number;
  message: string;
}

/** The package manager's environment under sudo: nothing of the caller's but the language. */
export function runManager(argv: string[]): number {
  const env = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", DEBIAN_FRONTEND: "noninteractive", ...(process.env.LANG ? { LANG: process.env.LANG } : {}) };
  return spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit", env }).status ?? 1;
}

type Parsed = { repo: string; packages: string[]; options: string[] } | { refused: string };

/** `<package>… --repo <repo>` plus the options the sudo wrappers allow; plain package names only. */
export function parseInstallArgs(ecosystem: "apt" | "rpm", args: readonly string[]): Parsed {
  const refuse = (why: string): Parsed => ({ refused: `hangar package install: ${why}` });
  const allowed = ecosystem === "apt" ? APT_OPTIONS : DNF_OPTIONS;
  const pattern = ecosystem === "apt" ? APT_PACKAGE : RPM_PACKAGE;
  let repo: string | undefined;
  const packages: string[] = [];
  const options: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--repo" || arg.startsWith("--repo=")) {
      repo = arg === "--repo" ? args[++i] : arg.slice("--repo=".length);
      if (!repo || !RepoKey.safeParse(repo).success) return refuse(`--repo needs an Artifactory repository key, got ${repo ?? "nothing"}`);
    } else if (arg.startsWith("-")) {
      if (!allowed.has(arg)) return refuse(`option ${arg} is not allowed`);
      options.push(arg);
    } else if (!pattern.test(arg)) return refuse(`${arg} is not a package name (files and URLs are not allowed)`);
    else packages.push(arg);
  }
  if (!repo) return refuse(`name the repository: hangar package install ${ecosystem} <package>… --repo <repository>`);
  if (!packages.length) return refuse("name at least one package");
  return { repo, packages, options };
}

/** apt's file name in /var/lib/apt/lists for a URI (apt-pkg's URItoFileName). */
export function aptListName(uri: string): string {
  const { host, pathname } = new URL(uri);
  const quoted = [...`${host}${pathname}`].map((char) => (/[\\|{}[\]<>"^~_=!@#$%*]/.test(char) || char <= " " || char >= "\x7f" ? `%${char.charCodeAt(0).toString(16).padStart(2, "0")}` : char)).join("");
  return quoted.replace(/\//g, "_");
}

const RELEASE_FIELDS = [
  ["o", "Origin"],
  ["l", "Label"],
  ["a", "Suite"],
  ["n", "Codename"],
] as const;

export function releaseFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [short, long] of RELEASE_FIELDS) {
    const value = new RegExp(`^${long}:[ \\t]*(\\S+)[ \\t]*$`, "m").exec(text)?.[1];
    if (value && !value.includes(",")) fields[short] = value;
  }
  return fields;
}

/**
 * `sudo hangar package install <apt|rpm> <package>… --repo <repo>`: a package from an Artifactory repository
 * that isn't the environment's source. The repository is added for this one install, limited to the
 * packages named (an apt pin, yum's includepkgs) so nothing else comes from it, and removed afterwards.
 */
export async function installFromRepo(ecosystem: "apt" | "rpm", args: readonly string[], ctx: InstallContext): Promise<InstallResult> {
  const fail = (message: string, code = 1): InstallResult => ({ code, message });
  const parsed = parseInstallArgs(ecosystem, args);
  if ("refused" in parsed) return fail(parsed.refused, 2);
  const os = ctx.config.osPackages;
  if (os.state !== "allowed") return fail(`OS packages ${os.reason}`);
  if (!ctx.isRoot) return fail(`needs root: run \`sudo hangar package install ${ecosystem} ${args.join(" ")}\``);
  if (!ctx.config.ecosystems[ecosystem]) return fail(`the operator has not configured ${ecosystem} in Artifactory`);
  const root = ctx.sysRoot ?? "/";
  const sys = (path: string) => join(root, path);
  const manager = (ecosystem === "apt" ? APT_GET : DNF).find((path) => existsSync(sys(path)));
  if (!manager) return fail(`${ecosystem === "apt" ? "apt-get is" : "dnf and yum are"} not installed in this image`);

  const listed = await listRepositories(ctx.client, ecosystem);
  if (listed.error) return fail(`Artifactory: ${listed.error}`);
  if (!listed.repos.some((repo) => repo.key === parsed.repo)) return fail(`${parsed.repo} is not a ${PACKAGE_TYPE[ecosystem]} repository in Artifactory (hangar package repos ${ecosystem} lists them)`);

  const run = ctx.run ?? runManager;
  const id = `hangar-extra-${process.pid}`;
  const written: string[] = [];
  const write = (path: string, content: string, mode: number) => {
    mkdirSync(dirname(sys(path)), { recursive: true });
    writeFileSync(sys(path), content, { mode });
    written.push(sys(path));
    return sys(path);
  };
  const host = new URL(ctx.config.url).host;
  try {
    if (ecosystem === "rpm") {
      const rpm = ctx.config.ecosystems.rpm!;
      const keyPath = "etc/pki/rpm-gpg/RPM-GPG-KEY-hangar";
      if (rpm.gpgKey && !existsSync(sys(keyPath))) writeFileSync(sys(keyPath), rpm.gpgKey, { mode: 0o644 });
      const repoId = `hangar-extra-${parsed.repo}`;
      write(`etc/yum.repos.d/${id}.repo`, yumRepo(ctx.config.url, parsed.repo, ctx.credentials, rpm.gpgKey ? `/${keyPath}` : undefined, ctx.config.ca ? ctx.paths.caBundle : undefined, { id: repoId, includepkgs: parsed.packages }), 0o600);
      const code = run([`/${manager}`, ...parsed.options, "install", `--enablerepo=${repoId}`, ...parsed.packages]);
      return { code, message: code === 0 ? `installed ${parsed.packages.join(" ")} from ${parsed.repo}` : `${manager.split("/").at(-1)} failed (exit ${code})` };
    }

    const distro = detectDistro(ctx.sysRoot);
    if (!distro?.codename) return fail("cannot tell this image's Debian/Ubuntu release from /etc/os-release");
    const apt = ctx.config.ecosystems.apt!;
    const keyPath = "etc/apt/keyrings/hangar.asc";
    if (apt.signingKey && !existsSync(sys(keyPath))) {
      mkdirSync(dirname(sys(keyPath)), { recursive: true });
      writeFileSync(sys(keyPath), apt.signingKey, { mode: 0o644 });
    }
    const source = write(`etc/apt/sources.list.d/${id}.sources`, aptSources(ctx.config.url, parsed.repo, distro.codename, apt.components ?? ["main"], apt.signingKey ? `/${keyPath}` : undefined, `${parsed.repo} for one hangar package install, then removed`), 0o644);
    if (ctx.credentials) write(`etc/apt/auth.conf.d/${id}.conf`, aptAuth(host, ctx.credentials), 0o600);
    if (ctx.config.ca) write(`etc/apt/apt.conf.d/50${id}-ca`, `Acquire::https::${host.replace(/:\d+$/, "")}::CaInfo "${ctx.paths.caBundle}";\n`, 0o644);

    // Only this source: the others' lists stay as they are.
    const updated = run([`/${manager}`, "-o", `Dir::Etc::sourcelist=${source}`, "-o", "Dir::Etc::sourceparts=-", "-o", "APT::Get::List-Cleanup=0", "update"]);
    if (updated !== 0) return fail(`apt-get update of ${parsed.repo} failed (exit ${updated})`);

    const lists = sys("var/lib/apt/lists");
    const releases = (existsSync(lists) ? readdirSync(lists).sort() : []).filter((file) => /_(In)?Release$/.test(file));
    const ours = aptListName(`${ctx.config.url}/${parsed.repo}/dists/${distro.codename}/`);
    const mine = releases.find((file) => file.startsWith(ours));
    if (!mine) return fail(`apt-get update found no Release file for ${parsed.repo} (suite ${distro.codename})`);
    const fields = releaseFields(readFileSync(join(lists, mine), "utf8"));
    if (!Object.keys(fields).length) return fail(`${parsed.repo}'s Release file has no Origin, Label, Suite or Codename to pin it by`);
    const same = (file: string) => {
      const other = releaseFields(readFileSync(join(lists, file), "utf8"));
      return Object.entries(fields).every(([key, value]) => other[key] === value);
    };
    const twin = releases.find((file) => !file.startsWith(ours) && same(file));
    if (twin) return fail(`${parsed.repo}'s Release (${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(",")}) is indistinguishable from another source's (${twin}), so apt cannot limit it to ${parsed.packages.join(" ")}; ask for it to become the default (customizations.hangar.packages.apt)`);
    const names = [...new Set(parsed.packages.map((spec) => spec.split("=")[0]!.split(":")[0]!))];
    write(`etc/apt/preferences.d/${id}.pref`, aptPin(Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(","), names), 0o644);
    const code = run([`/${manager}`, ...parsed.options, "install", ...parsed.packages]);
    return { code, message: code === 0 ? `installed ${parsed.packages.join(" ")} from ${parsed.repo}` : `apt-get install failed (exit ${code})` };
  } finally {
    for (const path of written) rmSync(path, { force: true });
  }
}
