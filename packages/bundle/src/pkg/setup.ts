import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ECOSYSTEMS, type Ecosystem } from "@hangar/protocol";
import { artifactoryClient, type ArtifactoryClient } from "./client.ts";
import { configured, readText, writePrivate, type PkgConfig, type PkgCredentials, type PkgPaths } from "./config.ts";
import { detectDistro, osDefault, type Distro } from "./distro.ts";
import { aptAuth, aptSources, dockerConfig, goEnv, goProxy, mavenSettings, netrc, npmRegistry, npmrc, pipConf, pypiIndex, uvToml, yumRepo } from "./writers.ts";

export interface SetupContext {
  config: PkgConfig;
  paths: PkgPaths;
  credentials: PkgCredentials | undefined;
  /** Where /etc and /usr live; "/" except in tests. */
  sysRoot?: string;
  isRoot?: boolean;
  client?: ArtifactoryClient;
  log?: (line: string) => void;
}

export interface SetupResult {
  ecosystem: Ecosystem;
  ok: boolean;
  /** What was written, or why nothing was. */
  message: string;
  wrote: string[];
}

const sys = (ctx: SetupContext, path: string) => join(ctx.sysRoot ?? "/", path);
const has = (ctx: SetupContext, ...paths: string[]) => paths.some((path) => existsSync(sys(ctx, path)));

export const registryOf = (config: PkgConfig) => config.ecosystems.docker?.registry ?? new URL(config.url).host;
export const APT_GET = ["usr/bin/apt-get"];
export const DNF = ["usr/bin/dnf", "usr/bin/dnf5", "usr/bin/yum"];

/** The user's own config for a tool, merged into ours when ours doesn't exist yet. */
const base = (ours: string, ...theirs: string[]) => readText(ours) ?? theirs.map(readText).find((text) => text !== undefined);

function writeSystem(ctx: SetupContext, path: string, content: string, mode: number): string {
  const full = sys(ctx, path);
  mkdirSync(dirname(full), { recursive: true });
  const tmp = `${full}.hangar-tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, full);
  return full;
}

/** Move the image's own sources aside so Artifactory is the only one; reversible by renaming back. */
function disableOthers(ctx: SetupContext, dir: string, keep: string, match: RegExp, extra: string[] = []): string[] {
  const moved: string[] = [];
  const targets = [...extra.map((path) => sys(ctx, path)), ...(existsSync(sys(ctx, dir)) ? readdirSync(sys(ctx, dir)).sort().filter((name) => match.test(name) && name !== keep).map((name) => join(sys(ctx, dir), name)) : [])];
  for (const path of targets) {
    if (!existsSync(path)) continue;
    renameSync(path, `${path}.hangar-disabled`);
    moved.push(path);
  }
  return moved;
}

const notRoot = (ctx: SetupContext, ecosystem: "apt" | "rpm"): SetupResult => {
  const os = ctx.config.osPackages;
  const message = os.state === "allowed" ? `needs root: run \`sudo hangar package setup ${ecosystem}\`` : `OS packages: ${os.reason}`;
  return { ecosystem, ok: false, message, wrote: [] };
};

async function setupOne(ecosystem: Ecosystem, ctx: SetupContext, distro: Distro | undefined): Promise<SetupResult> {
  const { config, paths, credentials } = ctx;
  const owner = config.user;
  const url = config.url;
  const host = new URL(url).host;
  const cert = config.ca ? paths.caBundle : undefined;
  const done = (wrote: string[], message: string): SetupResult => ({ ecosystem, ok: true, message, wrote });
  const home = (...parts: string[]) => join(config.user.home, ...parts);

  switch (ecosystem) {
    case "pypi": {
      const repo = config.ecosystems.pypi!.default;
      const index = pypiIndex(url, repo);
      writePrivate(paths.pipConf, pipConf(readText(paths.pipConf), index, cert), owner);
      writePrivate(paths.uvToml, uvToml(base(paths.uvToml, home(".config", "uv", "uv.toml")), index), owner);
      writePrivate(paths.netrc, netrc(base(paths.netrc, home(".netrc")), host, credentials), owner);
      return done([paths.pipConf, paths.uvToml, paths.netrc], `pip and uv use ${repo}`);
    }
    case "npm": {
      const repo = config.ecosystems.npm!.default;
      writePrivate(paths.npmrc, npmrc(base(paths.npmrc, home(".npmrc")), url, npmRegistry(url, repo), credentials, cert), owner);
      return done([paths.npmrc], `npm uses ${repo}`);
    }
    case "docker": {
      const registry = registryOf(config);
      const wrote = [paths.dockerConfig];
      writePrivate(paths.dockerConfig, dockerConfig(base(paths.dockerConfig, home(".docker", "config.json")), registry, credentials), owner);
      if (ctx.isRoot && config.ca) {
        for (const dir of ["etc/docker/certs.d", "etc/containers/certs.d"]) wrote.push(writeSystem(ctx, join(dir, registry, "ca.crt"), readFileSync(paths.ca, "utf8"), 0o644));
      }
      return done(wrote, `docker and podman log in to ${registry}; pull images as ${registry}/${config.ecosystems.docker!.default}/<image>`);
    }
    case "go": {
      const repo = config.ecosystems.go!.default;
      writePrivate(paths.goEnv, goEnv(base(paths.goEnv, home(".config", "go", "env")), goProxy(url, repo)), owner);
      writePrivate(paths.netrc, netrc(base(paths.netrc, home(".netrc")), host, credentials), owner);
      return done([paths.goEnv, paths.netrc], `go uses ${repo}`);
    }
    case "maven": {
      const repo = config.ecosystems.maven!.default;
      writePrivate(paths.maven, mavenSettings(url, repo, credentials), owner);
      return done([paths.maven], `maven mirrors everything through ${repo}`);
    }
    case "apt": {
      if (!has(ctx, ...APT_GET)) return { ecosystem, ok: false, message: "apt-get is not installed in this image", wrote: [] };
      if (!ctx.isRoot) return notRoot(ctx, "apt");
      if (!distro?.codename) return { ecosystem, ok: false, message: "cannot tell this image's Debian/Ubuntu release from /etc/os-release", wrote: [] };
      const chosen = await osDefault("apt", distro, config, paths, ctx.client);
      if (!chosen) return { ecosystem, ok: false, message: `no Debian repository is configured for ${distro.keys[0]} and none is named after ${distro.codename}`, wrote: [] };
      const apt = config.ecosystems.apt!;
      const key = apt.signingKey ? writeSystem(ctx, "etc/apt/keyrings/hangar.asc", apt.signingKey, 0o644) : undefined;
      const wrote = [
        writeSystem(ctx, "etc/apt/sources.list.d/hangar.sources", aptSources(url, chosen.repo, distro.codename, apt.components ?? ["main"], key ? "/etc/apt/keyrings/hangar.asc" : undefined), 0o644),
        writeSystem(ctx, "etc/apt/auth.conf.d/hangar.conf", aptAuth(host, credentials), 0o600),
        ...(config.ca ? [writeSystem(ctx, "etc/apt/apt.conf.d/50hangar-ca", `Acquire::https::${host.replace(/:\d+$/, "")}::CaInfo "${paths.caBundle}";\n`, 0o644)] : []),
        ...(key ? [key] : []),
      ];
      const moved = disableOthers(ctx, "etc/apt/sources.list.d", "hangar.sources", /\.(list|sources)$/, ["etc/apt/sources.list"]);
      return done(wrote, `apt uses ${chosen.repo} (${chosen.how})${moved.length ? `; moved aside ${moved.length} other source(s)` : ""}`);
    }
    case "rpm": {
      if (!has(ctx, ...DNF)) return { ecosystem, ok: false, message: "dnf and yum are not installed in this image", wrote: [] };
      if (!ctx.isRoot) return notRoot(ctx, "rpm");
      if (!distro) return { ecosystem, ok: false, message: "cannot tell this image's release from /etc/os-release", wrote: [] };
      const chosen = await osDefault("rpm", distro, config, paths, ctx.client);
      if (!chosen) return { ecosystem, ok: false, message: `no RPM repository is configured for ${distro.keys[0]} and none is named after it`, wrote: [] };
      const rpm = config.ecosystems.rpm!;
      const keyPath = "/etc/pki/rpm-gpg/RPM-GPG-KEY-hangar";
      const key = rpm.gpgKey ? writeSystem(ctx, keyPath, rpm.gpgKey, 0o644) : undefined;
      if (key && !ctx.sysRoot && existsSync("/usr/bin/rpm")) {
        // Packages signed with the operator's key then verify from any repository, including --repofrompath ones.
        try {
          execFileSync("/usr/bin/rpm", ["--import", keyPath], { stdio: "ignore" });
        } catch {
          ctx.log?.("rpm --import of the operator's key failed");
        }
      }
      const wrote = [writeSystem(ctx, "etc/yum.repos.d/hangar.repo", yumRepo(url, chosen.repo, credentials, key ? keyPath : undefined, config.ca ? paths.caBundle : undefined), 0o600), ...(key ? [key] : [])];
      const moved = disableOthers(ctx, "etc/yum.repos.d", "hangar.repo", /\.repo$/);
      return done(wrote, `dnf/yum use ${chosen.repo} (${chosen.how})${moved.length ? `; moved aside ${moved.length} other repo file(s)` : ""}`);
    }
  }
}

/** `hangar package setup <ecosystem|all>`: writes or merges each tool's config. Idempotent; never touches the repo or the user's own files. */
export async function setup(which: Ecosystem | "all", ctx: SetupContext): Promise<SetupResult[]> {
  const wanted = which === "all" ? ECOSYSTEMS.filter((ecosystem) => configured(ctx.config, ecosystem)) : [which];
  const client = ctx.client ?? artifactoryClient({ url: ctx.config.url, credentials: ctx.credentials, ca: ctx.config.ca ? readText(ctx.paths.ca) : undefined });
  const distro = detectDistro(ctx.sysRoot);
  const results: SetupResult[] = [];
  for (const ecosystem of wanted) {
    if (!configured(ctx.config, ecosystem)) {
      results.push({ ecosystem, ok: false, message: `the operator has not configured ${ecosystem} in Artifactory`, wrote: [] });
      continue;
    }
    // In `all`, OS package managers the image lacks are not worth a line each.
    if (which === "all" && ecosystem === "apt" && !has(ctx, ...APT_GET)) continue;
    if (which === "all" && ecosystem === "rpm" && !has(ctx, ...DNF)) continue;
    try {
      results.push(await setupOne(ecosystem, { ...ctx, client }, distro));
    } catch (error) {
      results.push({ ecosystem, ok: false, message: error instanceof Error ? error.message : String(error), wrote: [] });
    }
  }
  return results;
}

/** The operator's CA: a file for NODE_EXTRA_CA_CERTS, a combined bundle for everything else, and (as root) the system trust store. */
export function installCa(pem: string, paths: PkgPaths, owner: { uid: number; gid: number } | undefined, options: { isRoot: boolean; sysRoot?: string; log?: (line: string) => void }): string[] {
  const root = options.sysRoot ?? "/";
  const systemBundle = ["etc/ssl/certs/ca-certificates.crt", "etc/pki/tls/certs/ca-bundle.crt", "etc/ssl/cert.pem"].map((path) => join(root, path)).find((path) => existsSync(path));
  const combined = `${systemBundle ? readFileSync(systemBundle, "utf8").replace(/\s*$/, "\n") : ""}${pem}`;
  writePrivate(paths.ca, pem, owner, 0o644);
  writePrivate(paths.caBundle, combined, owner, 0o644);
  const wrote = [paths.ca, paths.caBundle];
  if (!options.isRoot) return wrote;
  const run = (command: string, args: string[]) => {
    try {
      execFileSync(command, args, { stdio: "ignore" });
    } catch {
      options.log?.(`${command} failed; tools still use ${paths.caBundle}`);
    }
  };
  if (existsSync(join(root, "usr/sbin/update-ca-certificates"))) {
    mkdirSync(join(root, "usr/local/share/ca-certificates"), { recursive: true });
    writeFileSync(join(root, "usr/local/share/ca-certificates/hangar.crt"), pem, { mode: 0o644 });
    wrote.push(join(root, "usr/local/share/ca-certificates/hangar.crt"));
    if (root === "/") run("update-ca-certificates", []);
  } else if (existsSync(join(root, "usr/bin/update-ca-trust"))) {
    mkdirSync(join(root, "etc/pki/ca-trust/source/anchors"), { recursive: true });
    writeFileSync(join(root, "etc/pki/ca-trust/source/anchors/hangar.pem"), pem, { mode: 0o644 });
    wrote.push(join(root, "etc/pki/ca-trust/source/anchors/hangar.pem"));
    if (root === "/") run("update-ca-trust", ["extract"]);
  }
  return wrote;
}
