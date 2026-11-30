import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import type { OsPackages } from "./config.ts";
import { APT_GET, DNF } from "./setup.ts";

/**
 * Limited sudo for OS packages. A sudoers rule for `apt-get install *` would be root for anyone
 * (`-o Dpkg::Pre-Invoke=…`, local .deb files), so sudo runs Hangar's wrappers in /usr/local/sbin, which
 * sudo's secure_path finds before /usr/bin: `sudo apt-get install jq` works as typed, and the wrapper
 * lets through only install/update of plain package names before running the real package manager.
 */
export const WRAPPER_DIR = "usr/local/sbin";
export const SUDOERS = "etc/sudoers.d/hangar";

export interface OsContext {
  allowed: boolean;
  isRoot: boolean;
  user: string;
  sysRoot?: string;
}

const present = (root: string, paths: readonly string[]) => paths.map((path) => join(root, path)).find((path) => existsSync(path));

/** What the agent can do about OS packages here, in words for its instructions. */
export function osPackagesState(ctx: OsContext): OsPackages {
  const root = ctx.sysRoot ?? "/";
  const apt = present(root, APT_GET);
  const manager = apt ? "apt-get" : present(root, DNF) ? "dnf" : undefined;
  const repo = apt ? "{{artifactory.apt.default}}" : "{{artifactory.rpm.default}}";
  const fromImage = "so OS packages must come with the image or the template";
  if (!ctx.allowed) return { state: "denied", reason: `not allowed by policy here, ${fromImage} (ask your operator)`, sudo: "" };
  if (!ctx.isRoot) return { state: "unavailable", reason: `not available here: this environment does not start as root (a restricted platform such as OpenShift's restricted SCC), ${fromImage}`, sudo: "" };
  if (!manager) return { state: "unavailable", reason: `not available here: the image has neither apt-get nor dnf, ${fromImage}`, sudo: "" };
  const ecosystem = apt ? "apt" : "rpm";
  const update = apt ? "update" : "makecache";
  if (ctx.user === "root") return { state: "allowed", reason: `allowed: you are root; install with \`${manager} install <package>\` from ${repo} (run \`hangar package setup ${ecosystem}\` first if ${manager} can't reach it)`, sudo: "" };
  if (!present(root, ["usr/bin/sudo", "bin/sudo"])) return { state: "unavailable", reason: `not available here: the image has no sudo, ${fromImage}`, sudo: "" };
  return {
    state: "allowed",
    reason: `allowed: install with \`sudo ${manager} install <package>\` (and \`sudo ${manager} ${update}\`) from ${repo}; run \`sudo hangar package setup ${ecosystem}\` first if ${manager} can't reach it, and \`sudo hangar package install ${ecosystem} <package> --repo <repository>\` for a package find_package found elsewhere. sudo runs nothing else`,
    sudo: "sudo ",
  };
}

const wrapper = (name: string, real: string, bundle: string) => `#!/bin/sh
# Written by Hangar: under sudo, OS package installs are checked by hangar package first.
if [ -n "$SUDO_UID" ] && [ "$(id -u)" = 0 ]; then exec ${bundle}/bin/hangar package os ${name} "$@"; fi
exec ${real} "$@"
`;

export function sudoersRule(user: string, commands: readonly string[]): string {
  return `# Written by Hangar: policy allows OS packages, through Hangar's checked wrappers only.
Defaults:${user} secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
${user} ALL=(root) NOPASSWD: ${commands.join(", ")}
`;
}

/** As root, when policy allows OS packages: the wrappers and the sudoers drop-in. Otherwise make sure neither exists. */
export function installSudo(ctx: OsContext & { bundleHome: string; log?: (line: string) => void }): string[] {
  const root = ctx.sysRoot ?? "/";
  const sudoers = join(root, SUDOERS);
  const managers = [...APT_GET, ...DNF].filter((path) => existsSync(join(root, path)));
  const wrappers = ["hangar", ...managers.map((path) => path.split("/").at(-1)!)].map((name) => join(root, WRAPPER_DIR, name));
  if (!ctx.isRoot || !ctx.allowed || ctx.user === "root" || !managers.length) {
    if (ctx.isRoot && existsSync(sudoers)) rmSync(sudoers);
    return [];
  }
  mkdirSync(join(root, WRAPPER_DIR), { recursive: true });
  writeFileSync(join(root, WRAPPER_DIR, "hangar"), `#!/bin/sh\nexec ${ctx.bundleHome}/bin/hangar "$@"\n`, { mode: 0o755 });
  for (const path of managers) {
    const name = path.split("/").at(-1)!;
    writeFileSync(join(root, WRAPPER_DIR, name), wrapper(name, `/${path}`, ctx.bundleHome), { mode: 0o755 });
  }
  const names = managers.map((path) => path.split("/").at(-1)!);
  const setups = [...(managers.some((path) => APT_GET.includes(path)) ? ["apt"] : []), ...(managers.some((path) => DNF.includes(path)) ? ["rpm"] : [])];
  // `install` checks its own arguments as root, like the wrappers do.
  const commands = [...names.map((name) => `/${WRAPPER_DIR}/${name}`), ...setups.flatMap((ecosystem) => [`/${WRAPPER_DIR}/hangar package setup ${ecosystem}`, `/${WRAPPER_DIR}/hangar package install ${ecosystem} *`])];
  mkdirSync(dirname(sudoers), { recursive: true });
  const tmp = `${sudoers}.hangar-tmp`;
  writeFileSync(tmp, sudoersRule(ctx.user, commands), { mode: 0o440 });
  const visudo = ["usr/sbin/visudo", "sbin/visudo"].map((path) => join(root, path)).find((path) => existsSync(path));
  if (visudo && root === "/") {
    try {
      execFileSync(visudo, ["-cf", tmp], { stdio: "ignore" });
    } catch {
      rmSync(tmp);
      ctx.log?.("visudo rejected the sudoers rule; OS packages stay unavailable");
      return [];
    }
  }
  renameSync(tmp, sudoers);
  return [sudoers, ...wrappers];
}

export const APT_OPTIONS = new Set(["-y", "--yes", "--assume-yes", "-q", "-qq", "--quiet", "--no-install-recommends"]);
export const DNF_OPTIONS = new Set(["-y", "--assumeyes", "-q", "--quiet", "--setopt=install_weak_deps=False"]);
export const APT_PACKAGE = /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9-]+)?(=[A-Za-z0-9.+~:-]+)?$/;
export const RPM_PACKAGE = /^[A-Za-z0-9_][A-Za-z0-9_.+:-]*$/;

/**
 * `hangar package os <manager> …` (the sudo wrappers): the argv for the real package manager, or why it is refused.
 * Only install and update/makecache of plain names: no options that run commands, no files or URLs.
 */
export function checkOsCommand(manager: string, args: readonly string[], artifactoryUrl: string): { argv: string[] } | { refused: string } {
  const refuse = (why: string) => ({ refused: `hangar: sudo here only installs OS packages from Artifactory: ${why}` });
  if (manager === "apt-get") {
    const options = args.filter((arg) => arg.startsWith("-"));
    const words = args.filter((arg) => !arg.startsWith("-"));
    const bad = options.find((option) => !APT_OPTIONS.has(option));
    if (bad) return refuse(`option ${bad} is not allowed`);
    const [command, ...packages] = words;
    if (command === "update" && !packages.length) return { argv: ["/usr/bin/apt-get", ...options, "update"] };
    if (command !== "install") return refuse("use `sudo apt-get install <package>…` or `sudo apt-get update`");
    if (!packages.length) return refuse("name at least one package");
    const invalid = packages.find((name) => !APT_PACKAGE.test(name));
    if (invalid) return refuse(`${invalid} is not a package name (files and URLs are not allowed)`);
    return { argv: ["/usr/bin/apt-get", ...options, "install", ...packages] };
  }
  if (manager === "dnf" || manager === "dnf5" || manager === "yum") {
    const real = `/usr/bin/${manager}`;
    const options: string[] = [];
    for (const arg of args.filter((a) => a.startsWith("-"))) {
      const from = /^--repofrompath=([A-Za-z0-9._-]+),(.+)$/.exec(arg);
      if (from && from[2]!.startsWith(`${artifactoryUrl.replace(/\/+$/, "")}/`) && !from[2]!.includes("..")) options.push(arg);
      else if (DNF_OPTIONS.has(arg)) options.push(arg);
      else return refuse(`option ${arg} is not allowed`);
    }
    const [command, ...packages] = args.filter((arg) => !arg.startsWith("-"));
    if (command === "makecache" && !packages.length) return { argv: [real, ...options, "makecache"] };
    if (command !== "install") return refuse(`use \`sudo ${manager} install <package>…\` or \`sudo ${manager} makecache\``);
    if (!packages.length) return refuse("name at least one package");
    const invalid = packages.find((name) => !RPM_PACKAGE.test(name));
    if (invalid) return refuse(`${invalid} is not a package name (files and URLs are not allowed)`);
    return { argv: [real, ...options, "install", ...packages] };
  }
  return refuse(`${manager} is not a package manager Hangar knows`);
}
