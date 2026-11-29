import "@hangar/core/require-bun";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, closeSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { RuntimeManifest, type ComponentName } from "@hangar/protocol";
import { COMPONENT_COMMANDS, componentsScript, neededComponents } from "@hangar/core";
import { componentsText, type BundleComponent } from "./components.ts";
import { GIT_CREDENTIAL_HELPER } from "./forge.ts";
import { RUNTIME_VARIABLES } from "./image-env.ts";
import { treeDigest } from "./materialize/skills.ts";
import { sourceDigest } from "./source.ts";

export const AGENT_PACKAGES: Record<string, string> = {
  "claude-code": "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
};

/**
 * gh and glab for T3 Code's source-control features and agents' own use. Pinned: the archive must
 * match both the release's checksum file and the sha256 here.
 */
export const FORGE_CLIS = {
  gh: {
    version: "2.105.0",
    base: (v: string) => `https://github.com/cli/cli/releases/download/v${v}`,
    sums: (v: string) => `gh_${v}_checksums.txt`,
    archive: (v: string) => `gh_${v}_linux_amd64.tar.gz`,
    binary: (v: string) => `gh_${v}_linux_amd64/bin/gh`,
    sha256: "79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f",
  },
  glab: {
    version: "1.133.0",
    // glab publishes its releases on GitLab's package registry, not GitHub.
    base: (v: string) => `https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/packages/generic/glab/${v}`,
    sums: () => "checksums.txt",
    archive: (v: string) => `glab_${v}_linux_amd64.tar.gz`,
    binary: () => "bin/glab",
    sha256: "b17f858b8d700f1607f8ec02fe092a455da6a8dd18dac3eb6ccb09db1befd4bf",
  },
} as const;

/**
 * CPython for any glibc distro (python-build-standalone), and uv's static musl build. Pinned: each
 * archive must match both the release's checksum file and the sha256 here.
 */
export const PYTHON = {
  version: "3.13.18",
  base: "https://releases.astral.sh/github/python-build-standalone/releases/download/20261124",
  sums: "SHA256SUMS",
  archive: "cpython-3.13.18+20261124-x86_64-unknown-linux-gnu-install_only.tar.gz",
  sha256: "86ed5fcc8f99d3d85dad7336af68e914d9ce3559dc760dd6cf1f2d06df6601d5",
} as const;
export const UV = {
  version: "0.13.10",
  base: "https://releases.astral.sh/github/uv/releases/download/0.13.10",
  sums: "sha256.sum",
  archive: "uv-x86_64-unknown-linux-musl.tar.gz",
  sha256: "5597970380083a340b7983af05a84824b4db1c62b7059c796935b7fd6dc95fd2",
} as const;

/**
 * The official linux-x64 Node the bundle carries: it needs only glibc 2.28, unlike many distro builds. Pinned,
 * not the builder's own version (Bun reports a Node version of its own); the archive must match the release's
 * checksum file and the sha256 here.
 */
export const NODE = {
  version: "22.23.5",
  base: "https://nodejs.org/dist/v22.23.5",
  sums: "SHASUMS256.txt",
  archive: "node-v22.23.5-linux-x64.tar.gz",
  sha256: "c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1",
} as const;

/**
 * code-server's standalone linux-amd64 release (it carries its own Node 24, built for glibc 2.28, like the bundle's
 * Node). Its releases publish no checksum file, so the archive must match the sha256 pinned here.
 */
export const CODE_SERVER = {
  version: "4.146.0",
  base: "https://github.com/coder/code-server/releases/download/v4.146.0",
  archive: "code-server-4.146.0-linux-amd64.tar.gz",
  sha256: "cf7e82ca5fe1df664d43a43d900c3c9710f8f3403a5e8d0e18f6a12d10d7401b",
} as const;

/** The oldest image version each component may come from instead of the bundle (`*`: any). */
const RANGES: Record<Exclude<ComponentName, "t3">, string> = {
  // The agent CLIs run on it; Hangar's own programs do not.
  node: ">=22.18",
  "claude-code": "*",
  codex: "*",
  opencode: "*",
  python: ">=3.10",
  uv: "*",
  // A runtime, like T3 Code, but any version the image has will do.
  "code-server": "*",
};

/**
 * The machines the bundle's program is compiled for (`bun build --compile`), each at platform/<name>/hangar, with
 * Bun's target for each. x64 is the baseline build, which needs no AVX2: init is PID 1's child, and an illegal
 * instruction there is a pod that never starts. The components (Node, Python, uv, the agents, T3 Code) are
 * linux-x64 only for now, so the arm64 bundle image carries the core alone.
 */
export const PLATFORMS = { "linux-x64": "bun-linux-x64-baseline", "linux-arm64": "bun-linux-arm64" } as const;
export type Platform = keyof typeof PLATFORMS;
/** The image platform (Docker's name) of each. */
const IMAGE_PLATFORMS: Record<Platform, string> = { "linux-x64": "linux/amd64", "linux-arm64": "linux/arm64" };

/**
 * lib/hangar: runs the bundle's program for this machine with the given command. It needs only a shell and glibc:
 * no Node or Bun in the image.
 */
export const LAUNCHER = `#!/bin/sh
HANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"
export HANGAR_HOME
case $(uname -m) in
  x86_64 | amd64) arch=x64 loader=/lib64/ld-linux-x86-64.so.2 ;;
  aarch64 | arm64) arch=arm64 loader=/lib/ld-linux-aarch64.so.1 ;;
  *) echo "hangar: the bundle has no program for this machine ($(uname -m)); it has linux x64 and arm64" >&2; exit 126 ;;
esac
program="$HANGAR_HOME/platform/linux-$arch/hangar"
if [ ! -x "$program" ]; then
  echo "hangar: this bundle has no program for linux-$arch (it has: $(ls "$HANGAR_HOME/platform" 2>/dev/null | tr '\\n' ' '))" >&2
  exit 126
fi
if [ ! -e "$loader" ]; then
  echo "hangar: this image has no glibc ($loader is missing; musl, as on Alpine?). The bundle needs glibc 2.17 or later" >&2
  exit 126
fi
${RUNTIME_VARIABLES.map((name) => `if [ -n "\${${name}+x}" ]; then HANGAR_IMAGE_${name}=$${name}; export HANGAR_IMAGE_${name}; unset ${name}; fi`).join("\n")}
exec "$program" "$@"
`;

/** A bin/ command that runs the program's `command`, resolving its bundle from its own location (on PATH, under sudo, from /usr/local/sbin). */
const wrapper = (command: string) => `#!/bin/sh
HANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"
export HANGAR_HOME
exec /bin/sh "$HANGAR_HOME/lib/hangar" ${command} "$@"
`;

const HANGAR_INIT = `#!/bin/sh
HANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"
export HANGAR_HOME
if [ "$$" != 1 ]; then
  exec /bin/sh "$HANGAR_HOME/lib/hangar" init "$@"
fi
# As PID 1, stay in front of init: wait in sh reaps orphaned processes (init cannot), and the trap forwards signals.
trap 'kill -TERM "$child" 2>/dev/null' TERM INT
/bin/sh "$HANGAR_HOME/lib/hangar" init "$@" &
child=$!
while :; do
  wait "$child"
  status=$?
  kill -0 "$child" 2>/dev/null || break
done
exit "$status"
`;

/** The bundle's Node when it carries one (Kubernetes copies it only when the image has no compatible one), else the image's. */
const pickNode = (home: string) => `node="${home}/components/node/bin/node"
[ -x "$node" ] || node=node`;

/**
 * Compiles src/main.ts (init, pkg, zone and the echo runtime) into platform/<name>/hangar for each of PLATFORMS.
 * A .env or bunfig.toml in the directory it runs in is never read: hangar-pkg and hangar-zone run in the user's repo.
 */
function compileProgram(root: string): Record<Platform, number> {
  const sizes = {} as Record<Platform, number>;
  for (const [platform, target] of Object.entries(PLATFORMS) as [Platform, string][]) {
    const outfile = join(root, "platform", platform, "hangar");
    mkdirSync(dirname(outfile), { recursive: true });
    execFileSync(
      process.execPath,
      ["build", "--compile", "--minify", `--target=${target}`, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", join(packageRoot, "src", "main.ts"), "--outfile", outfile],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    sizes[platform] = lstatSync(outfile).size;
  }
  return sizes;
}

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** components.json in the arm64 image, which carries no components. */
const NO_COMPONENTS = `${JSON.stringify({ components: [] }, null, 2)}\n`;

/**
 * The core's size on each platform, as its bundle image carries it: what every platform shares (wrappers, runtime
 * manifests, sshd, components.sh), its own program, and on x64 also what the arm64 image leaves out or replaces:
 * gh and glab (tools/, x64 builds) and the component lists (`x64Only`), for NO_COMPONENTS and an empty
 * components.txt.
 */
export function coreSizes(shared: number, program: Record<Platform, number>, x64Only: number): Record<Platform, { size: number }> {
  return {
    "linux-x64": { size: shared + program["linux-x64"] },
    "linux-arm64": { size: shared - x64Only + Buffer.byteLength(NO_COMPONENTS) + program["linux-arm64"] },
  };
}

/** What the Docker in use can build: buildx, and the containerd image store, which holds a multi-platform image. */
export interface DockerBuild {
  buildx: boolean;
  containerdStore: boolean;
  /** The daemon's own platform. */
  native: Platform;
}

/** Which platforms the bundle image is built for, and when it cannot be both, why and what to do about it. */
export function imagePlan(requested: Platform | undefined, docker: DockerBuild): { platforms: Platform[]; note?: string } {
  if (requested) return { platforms: [requested] };
  if (docker.buildx && docker.containerdStore) return { platforms: Object.keys(PLATFORMS) as Platform[] };
  const why = !docker.buildx
    ? "docker buildx is not installed (install the buildx plugin)"
    : 'Docker\'s image store cannot hold an image for several platforms (turn on the containerd image store: "features": { "containerd-snapshotter": true } in daemon.json)';
  return {
    platforms: [docker.native],
    note: `building the bundle image for ${IMAGE_PLATFORMS[docker.native]} only: ${why}, or build each platform you need with --platform and a --tag of its own`,
  };
}

function dockerBuild(): DockerBuild {
  const run = (args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
  const info = run(["info", "--format", "{{.Architecture}} {{json .DriverStatus}}"]);
  if (info.status !== 0) throw new Error(`docker info failed, so no bundle image can be built: ${(info.stderr || info.stdout).trim()}`);
  return {
    buildx: run(["buildx", "version"]).status === 0,
    containerdStore: info.stdout.includes("io.containerd.snapshotter"),
    native: /aarch64|arm64/.test(info.stdout.split(" ")[0] ?? "") ? "linux-arm64" : "linux-x64",
  };
}

/**
 * The bundle image, busybox plus /opt/hangar with one platform's program only. Built for both platforms, it is one
 * image per platform under one tag (a manifest list, with buildx), so each node pulls its own; built for one
 * (`--platform`, or when this Docker cannot hold both), plain `docker build`. The arm64 one carries the core alone
 * (no components, no gh or glab), as those are linux-x64 builds; its environments take their tools from the image.
 * Only COPY, so building the arm64 image needs no emulation.
 */
function buildImage(root: string, stage: string, tag: string, requested: Platform | undefined): Platform[] {
  const { platforms, note } = imagePlan(requested, dockerBuild());
  if (note) process.stderr.write(`hangar: ${note}\n`);
  rmSync(stage, { recursive: true, force: true });
  for (const platform of platforms) {
    const tree = join(stage, IMAGE_PLATFORMS[platform].split("/")[1]!, "hangar");
    mkdirSync(dirname(tree), { recursive: true });
    // Hard links: the trees are gigabytes, and nothing below writes to a linked file (it removes, then writes).
    execFileSync("cp", ["-al", root, tree]);
    for (const other of Object.keys(PLATFORMS)) if (other !== platform) rmSync(join(tree, "platform", other), { recursive: true, force: true });
    if (platform !== "linux-x64") {
      for (const name of ["components", "tools", "components.json", "components.txt"]) rmSync(join(tree, name), { recursive: true, force: true });
      writeFileSync(join(tree, "components.json"), NO_COMPONENTS);
      writeFileSync(join(tree, "components.txt"), "");
    }
  }
  const arch = (platform: Platform) => IMAGE_PLATFORMS[platform].split("/")[1]!;
  try {
    if (platforms.length === 1) {
      // Named, not $TARGETARCH: the legacy builder does not set it.
      const dockerfile = `FROM mirror.gcr.io/library/busybox\nCOPY ${arch(platforms[0]!)}/hangar /opt/hangar\n`;
      execFileSync("docker", ["build", "-q", "--platform", IMAGE_PLATFORMS[platforms[0]!], "-t", tag, "-f", "-", stage], { input: dockerfile, stdio: ["pipe", "inherit", "inherit"] });
    } else {
      const dockerfile = "FROM mirror.gcr.io/library/busybox\nARG TARGETARCH\nCOPY $TARGETARCH/hangar /opt/hangar\n";
      const list = platforms.map((platform) => IMAGE_PLATFORMS[platform]).join(",");
      execFileSync("docker", ["buildx", "build", "-q", "--platform", list, "--load", "-t", tag, "-f", "-", stage], { input: dockerfile, stdio: ["pipe", "inherit", "inherit"] });
    }
  } catch (error) {
    const which = platforms.map((platform) => IMAGE_PLATFORMS[platform]).join(" and ");
    const next = requested ? "" : "; to build one platform, pass --platform linux/amd64 or linux/arm64 (and a --tag of its own for each)";
    throw new Error(`building the bundle image ${tag} for ${which} failed (${(error as Error).message.split("\n")[0]})${next}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return platforms;
}

function npmInstall(prefix: string, specs: string[]): void {
  mkdirSync(prefix, { recursive: true });
  writeFileSync(join(prefix, "package.json"), `${JSON.stringify({ name: "hangar-bundled", private: true }, null, 2)}\n`);
  execFileSync("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--omit=dev", "--loglevel=error", ...specs], { stdio: "inherit" });
}

function readPackage(dir: string): { name: string; version: string; bin?: string | Record<string, string> } {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
}

function binEntries(pkg: ReturnType<typeof readPackage>): [string, string][] {
  if (typeof pkg.bin === "string") return [[pkg.name.replace(/^@[^/]+\//, ""), pkg.bin]];
  return Object.entries(pkg.bin ?? {});
}

function isElf(path: string): boolean {
  const fd = openSync(path, "r");
  const head = Buffer.alloc(4);
  readSync(fd, head, 0, 4, 0);
  closeSync(fd);
  return head.toString("latin1") === "\x7fELF";
}

/** Shims in `<dir>/bin` for the package's bins, wherever the bundle is mounted; JS bins run on the bundle's node, else the image's. */
function writeShims(dir: string, packageName: string): string {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const pkgDir = join(dir, "node_modules", packageName);
  const pkg = readPackage(pkgDir);
  for (const [bin, target] of binEntries(pkg)) {
    const path = `"$HANGAR_HOME/${relative(dirname(dirname(dir)), join(pkgDir, target))}"`;
    const exec = isElf(join(pkgDir, target)) ? `exec ${path} "$@"` : `${pickNode("$HANGAR_HOME")}\nexec "$node" ${path} "$@"`;
    const shim = `#!/bin/sh\nHANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/../../.." && pwd)}"\nexport HANGAR_HOME\n${exec}\n`;
    writeFileSync(join(binDir, bin), shim, { mode: 0o755 });
  }
  return pkg.version;
}

function walk(dir: string, visit: (path: string) => void): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, visit);
    else visit(path);
  }
}

/** Bytes the tree takes (files and symlinks), for sizing what a provider copies. */
function treeSize(dir: string): number {
  let total = 0;
  walk(dir, (path) => (total += lstatSync(path).size));
  return total;
}

/** npm postinstalls hardlink native binaries (claude, opencode); `cp -R` would copy each link in full. */
function symlinkHardlinks(dir: string): void {
  const first = new Map<string, string>();
  walk(dir, (path) => {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink < 2) return;
    const key = `${stat.dev}:${stat.ino}`;
    const target = first.get(key);
    if (!target) return void first.set(key, path);
    rmSync(path);
    symlinkSync(relative(dirname(path), target), path);
  });
}

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Download `base/archive`, checked against the sha256 listed for it in `base/sums` (and `pinned`); cached in `cacheDir`. */
async function downloadVerified(base: string, sums: string, archive: string, cacheDir: string, pinned?: string): Promise<Buffer> {
  const cached = join(cacheDir, archive);
  if (pinned && existsSync(cached) && digest(readFileSync(cached)) === pinned) return readFileSync(cached);
  const list = await (await fetch(`${base}/${sums}`)).text();
  const expected = list
    .split(/\r?\n/)
    .map((line) => /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim()))
    .find((match) => match?.[2] === archive)?.[1]
    ?.toLowerCase();
  if (!expected) throw new Error(`${archive} is not listed in ${base}/${sums}`);
  if (pinned && expected !== pinned) throw new Error(`${base}/${sums} lists ${expected} for ${archive}, not the pinned ${pinned}`);
  if (existsSync(cached) && digest(readFileSync(cached)) === expected) return readFileSync(cached);
  const response = await fetch(`${base}/${archive}`);
  if (!response.ok) throw new Error(`downloading ${base}/${archive} returned ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (digest(data) !== expected) throw new Error(`${archive} checksum mismatch`);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, data);
  return data;
}

/** Download `base/archive`, which must match `pinned` (for releases that publish no checksum file); cached in `cacheDir`. */
async function downloadPinned(base: string, archive: string, cacheDir: string, pinned: string): Promise<Buffer> {
  const cached = join(cacheDir, archive);
  if (existsSync(cached) && digest(readFileSync(cached)) === pinned) return readFileSync(cached);
  const response = await fetch(`${base}/${archive}`);
  if (!response.ok) throw new Error(`downloading ${base}/${archive} returned ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (digest(data) !== pinned) throw new Error(`${archive} does not match the pinned sha256 ${pinned}`);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, data);
  return data;
}

/** code-server's pinned release into `dir`: bin/code-server runs it on the Node in lib/. */
async function installCodeServer(dir: string, cacheDir: string): Promise<void> {
  const data = await downloadPinned(CODE_SERVER.base, CODE_SERVER.archive, cacheDir, CODE_SERVER.sha256);
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", dir, "--strip-components=1", "--no-same-owner"], { input: data, maxBuffer: Infinity });
}

/** The pinned official Node (NODE), unpacked into the cache. */
async function officialNode(cacheDir: string): Promise<string> {
  const name = NODE.archive.replace(/\.tar\.gz$/, "");
  const binary = join(cacheDir, name, "bin", "node");
  if (existsSync(binary)) return binary;
  const archive = await downloadVerified(NODE.base, NODE.sums, NODE.archive, cacheDir, NODE.sha256);
  execFileSync("tar", ["-xzf", "-", "-C", cacheDir, `${name}/bin/node`], { input: archive });
  return binary;
}

/** Where T3 Code's linux-x64 archive comes from. */
export type T3Source =
  /** A prebuilt `t3-<version>-linux-x64.tar.gz`, e.g. from an internal mirror. */
  | { archive: string }
  /** A T3 Code checkout, built with its own toolchain (Node, vp, cargo, patchelf) on PATH. */
  | { from: string }
  /** An npm range of the `t3` package; its GitHub release's archive is downloaded. */
  | { range: string };

export interface T3Archive {
  version: string;
  source: "archive" | "checkout" | "release";
  sha256: string;
  data: Buffer;
}

const T3_ARCHIVE_NAME = /^t3-(.+)-linux-x64\.tar\.gz$/;

/** The archive's sha256 must match a SHA256SUMS beside it when there is one. */
export function localT3Archive(path: string): Omit<T3Archive, "source"> {
  const version = T3_ARCHIVE_NAME.exec(basename(path))?.[1];
  if (!version) throw new Error(`${path} is not named t3-<version>-linux-x64.tar.gz`);
  const data = readFileSync(path);
  const sha256 = digest(data);
  const sums = join(dirname(path), "SHA256SUMS");
  if (existsSync(sums)) {
    const listed = readFileSync(sums, "utf8").split(/\r?\n/).map((line) => /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim())).find((m) => m?.[2] === basename(path))?.[1];
    if (listed && listed.toLowerCase() !== sha256) throw new Error(`${path} does not match ${sums}`);
  }
  return { version, sha256, data };
}

/** Runs the checkout's own release steps for linux-x64 (see its release-desktop workflow). */
function buildT3Checkout(checkout: string, cacheDir: string): string {
  const run = (command: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync(command, args, { cwd: checkout, stdio: "inherit", env: { ...process.env, PATH: `${join(checkout, "node_modules", ".bin")}:${process.env.PATH}`, T3CODE_TELEMETRY_CHANNEL: "dev", ...env } });
  const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
  const version = `${readPackage(join(checkout, "apps", "server")).version}-dev.${sha}`;
  const monitor = join(cacheDir, "t3-resource-monitor");
  run("cargo", ["build", "--locked", "--release", "--manifest-path", "native/resource-monitor/Cargo.toml"], { CARGO_TARGET_DIR: join(monitor, "target") });
  mkdirSync(join(monitor, "linux-x64"), { recursive: true });
  copyFileSync(join(monitor, "target", "release", "t3-resource-monitor"), join(monitor, "linux-x64", "t3-resource-monitor"));
  run("vp", ["run", "--filter", "t3", "build"]);
  run("node", ["apps/server/scripts/cli.ts", "build-exe"]);
  const out = join(cacheDir, "t3-from");
  run("node", ["scripts/build-cli-archive.ts", "--platform", "linux", "--arch", "x64", "--version", version, "--resource-monitor-dir", monitor, "--output-dir", out]);
  return join(out, `t3-${version}-linux-x64.tar.gz`);
}

/** The newest published `t3` matching `range`, and its release archive, checked against the release's SHA256SUMS. */
async function releaseT3Archive(range: string, cacheDir: string): Promise<Omit<T3Archive, "source">> {
  const listed = JSON.parse(execFileSync("npm", ["view", `t3@${range}`, "version", "--json"], { encoding: "utf8" })) as string | string[];
  const version = Array.isArray(listed) ? listed.at(-1) : listed;
  if (!version) throw new Error(`no published t3 matches ${range}`);
  const data = await downloadVerified(`https://github.com/pingdotgg/t3code/releases/download/v${version}`, "SHA256SUMS", `t3-${version}-linux-x64.tar.gz`, cacheDir);
  return { version, sha256: digest(data), data };
}

async function t3Archive(source: T3Source, cacheDir: string): Promise<T3Archive> {
  if ("archive" in source) return { ...localT3Archive(source.archive), source: "archive" };
  if ("from" in source) return { ...localT3Archive(buildT3Checkout(source.from, cacheDir)), source: "checkout" };
  return { ...(await releaseT3Archive(source.range, cacheDir)), source: "release" };
}

/** gh and glab into `binDir`, from their pinned, verified linux-x64 release archives. */
async function installForgeClis(binDir: string, cacheDir: string): Promise<Record<string, string>> {
  mkdirSync(binDir, { recursive: true });
  const versions: Record<string, string> = {};
  for (const [name, cli] of Object.entries(FORGE_CLIS)) {
    const { version } = cli;
    const data = await downloadVerified(cli.base(version), cli.sums(version), cli.archive(version), cacheDir, cli.sha256);
    const binary = cli.binary(version);
    execFileSync("tar", ["-xzf", "-", "-C", binDir, "--no-same-owner", `--strip-components=${binary.split("/").length - 1}`, binary], { input: data });
    chmodSync(join(binDir, name), 0o755);
    versions[name] = version;
  }
  return versions;
}

/** CPython into `dir` (python-build-standalone's install_only layout), with `python` and `pip` beside `python3` and `pip3`. */
async function installPython(dir: string, cacheDir: string): Promise<void> {
  const data = await downloadVerified(PYTHON.base, PYTHON.sums, PYTHON.archive, cacheDir, PYTHON.sha256);
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", dir, "--strip-components=1", "--no-same-owner"], { input: data, maxBuffer: Infinity });
  for (const [link, target] of [["python", "python3"], ["pip", "pip3"]] as const) {
    if (!existsSync(join(dir, "bin", link)) && existsSync(join(dir, "bin", target))) symlinkSync(target, join(dir, "bin", link));
  }
}

async function installUv(binDir: string, cacheDir: string): Promise<void> {
  const data = await downloadVerified(UV.base, UV.sums, UV.archive, cacheDir, UV.sha256);
  mkdirSync(binDir, { recursive: true });
  const top = UV.archive.replace(/\.tar\.gz$/, "");
  execFileSync("tar", ["-xzf", "-", "-C", binDir, "--no-same-owner", "--strip-components=1", `${top}/uv`, `${top}/uvx`], { input: data });
}

export interface BuildOptions {
  /** Node binary to ship; default is the pinned official build (NODE). */
  node?: string;
  /** Agent CLIs, as `name` or `name@version`; default every one in AGENT_PACKAGES, `[]` for none. */
  agents?: string[];
  /** T3 Code's server (the t3-server runtime); default the latest release, `false` for none. */
  t3?: T3Source | false;
  /** Build the bundle image (busybox plus /opt/hangar), tagged `imageTag`. */
  image?: boolean;
  /** The bundle image's tag; default hangar-bundle:dev. */
  imageTag?: string;
  /** Build the image for this platform only; default both, when this Docker can (see imagePlan). */
  imagePlatform?: Platform;
  /** code-server (the code-server runtime), from its pinned release; off by default, as it adds about 740 MB. */
  codeServer?: boolean;
  /** CPython and uv; on by default, `false` for neither. */
  python?: boolean;
  /** gh and glab in tools/bin; on by default for image builds. */
  forgeClis?: boolean;
  /** Where the bundle (`<outDir>/opt/hangar`) and its manifest go; default packages/bundle/dist. */
  outDir?: string;
}

export async function buildBundle(options: BuildOptions = {}) {
  const dist = resolve(options.outDir ?? join(packageRoot, "dist"));
  const cacheDir = join(packageRoot, "dist", ".cache");
  const root = join(dist, "opt", "hangar");
  const t3 = options.t3 ?? { range: "latest" };
  const agents = options.agents ?? Object.keys(AGENT_PACKAGES);
  const imageTag = options.imageTag ?? "hangar-bundle:dev";
  rmSync(root, { recursive: true, force: true });
  for (const dir of ["bin", "lib", "runtimes"]) mkdirSync(join(root, dir), { recursive: true });

  writeFileSync(join(root, "bin", "hangar-init"), HANGAR_INIT, { mode: 0o755 });
  writeFileSync(join(root, "bin", "git-credential-hangar"), GIT_CREDENTIAL_HELPER, { mode: 0o755 });
  writeFileSync(join(root, "bin", "hangar-pkg"), wrapper("pkg"), { mode: 0o755 });
  writeFileSync(join(root, "bin", "hangar-zone"), wrapper("zone"), { mode: 0o755 });
  writeFileSync(join(root, "lib", "hangar"), LAUNCHER, { mode: 0o755 });
  writeFileSync(join(root, "lib", "components.sh"), componentsScript(), { mode: 0o644 });
  // Which tree it was built from, so tests can refuse a stale bundle with a clear message (source.ts).
  const source = sourceDigest();
  const program = compileProgram(root);

  // A runtime's manifest ships only with what it runs: t3-server with T3 Code, code-server with code-server.
  // agents ships only with agent CLIs; t3-server needs them too.
  const runtimeNames = ["control", ...(agents.length ? ["agents"] : []), "echo", "sshd", ...(t3 && agents.length ? ["t3-server"] : []), ...(options.codeServer ? ["code-server"] : [])];
  for (const name of runtimeNames) {
    cpSync(join(packageRoot, "runtimes", name), join(root, "runtimes", name), { recursive: true });
  }
  const forgeClis = (options.forgeClis ?? options.image) ? await installForgeClis(join(root, "tools", "bin"), cacheDir) : undefined;

  const components: BundleComponent[] = [];
  const component = (name: ComponentName) => join(root, "components", name);
  const record = (name: ComponentName, version: string, entry: string, range: string, bin?: string) =>
    components.push({
      name,
      version,
      digest: treeDigest(component(name)),
      size: treeSize(component(name)),
      entry,
      ...(bin ? { bin } : {}),
      provides: bin ? readdirSync(join(component(name), bin)).sort() : [basename(entry)],
      detect: { command: COMPONENT_COMMANDS[name], range },
    });

  // Node is for the agent CLIs alone: without them the bundle carries none.
  let nodeVersion: string | undefined;
  if (agents.length) {
    const nodeBinary = join(component("node"), "bin", "node");
    mkdirSync(dirname(nodeBinary), { recursive: true });
    copyFileSync(options.node ?? (await officialNode(cacheDir)), nodeBinary);
    chmodSync(nodeBinary, 0o755);
    nodeVersion = execFileSync(nodeBinary, ["--version"], { encoding: "utf8" }).trim();
    record("node", nodeVersion.replace(/^v/, ""), "bin/node", RANGES.node, "bin");
  }

  let t3Info: Omit<T3Archive, "data"> | undefined;
  if (t3) {
    const { data, ...info } = await t3Archive(t3, cacheDir);
    t3Info = info;
    mkdirSync(component("t3"), { recursive: true });
    execFileSync("tar", ["-xzf", "-", "-C", component("t3"), "--strip-components=1", "--no-same-owner"], { input: data, maxBuffer: Infinity });
    const manifestPath = join(root, "runtimes", "t3-server", "runtime.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = info.version;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    // T3 Code is a runtime, not a tool: it stays off PATH.
    record("t3", info.version, "t3", `=${info.version}`);
  }

  const agentVersions: Record<string, string> = {};
  for (const agent of agents) {
    const [name, version] = agent.split(/@(?=[^@]*$)/) as [ComponentName, string | undefined];
    const pkg = AGENT_PACKAGES[name];
    if (!pkg) throw new Error(`unknown agent ${name}; known: ${Object.keys(AGENT_PACKAGES).join(", ")}`);
    npmInstall(component(name), [`${pkg}@${version ?? "latest"}`]);
    symlinkHardlinks(component(name));
    const installed = writeShims(component(name), pkg);
    agentVersions[pkg] = installed;
    const shims = readdirSync(join(component(name), "bin")).sort();
    record(name, installed, `bin/${shims.includes(COMPONENT_COMMANDS[name]) ? COMPONENT_COMMANDS[name] : shims[0]}`, RANGES[name as keyof typeof RANGES], "bin");
  }

  if (options.codeServer) {
    await installCodeServer(component("code-server"), cacheDir);
    const manifestPath = join(root, "runtimes", "code-server", "runtime.json");
    writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: CODE_SERVER.version }, null, 2)}\n`);
    // A runtime, not a tool: it stays off PATH, and bootstrap points HANGAR_CODE_SERVER at it.
    record("code-server", CODE_SERVER.version, "bin/code-server", RANGES["code-server"]);
  }

  if (options.python ?? true) {
    await installPython(component("python"), cacheDir);
    record("python", PYTHON.version, "bin/python3", RANGES.python, "bin");
    await installUv(join(component("uv"), "bin"), cacheDir);
    record("uv", UV.version, "bin/uv", RANGES.uv, "bin");
  }

  writeFileSync(join(root, "components.json"), `${JSON.stringify({ components }, null, 2)}\n`);
  // The sources and the options it was built with: a test can tell a stale bundle, or one that leaves out what it runs.
  const built = { agents: Object.keys(agentVersions), t3: t3Info?.version ?? false, codeServer: !!options.codeServer, python: options.python ?? true, forgeClis: !!forgeClis };
  writeFileSync(join(root, "source.txt"), `${source}\n${JSON.stringify(built)}\n`, { mode: 0o644 });
  writeFileSync(join(root, "components.txt"), componentsText(components));
  const size = treeSize(root);
  const shared = size - components.reduce((sum, entry) => sum + entry.size, 0) - Object.values(program).reduce((sum, bytes) => sum + bytes, 0);
  const manifest = {
    name: "hangar-bundle",
    version: readPackage(packageRoot).version,
    source,
    options: built,
    digest: treeDigest(root),
    size,
    ...(nodeVersion ? { node: nodeVersion } : {}),
    libc: "glibc",
    /** The compiled program's size per platform. */
    program,
    agents: agentVersions,
    ...(t3Info ? { t3: t3Info } : {}),
    ...(options.python ?? true ? { python: PYTHON.version, uv: UV.version } : {}),
    ...(forgeClis ? { tools: forgeClis } : {}),
    /** What every environment on each platform gets, as its bundle image carries it (coreSizes). */
    core: coreSizes(shared, program, (forgeClis ? treeSize(join(root, "tools")) : 0) + lstatSync(join(root, "components.json")).size + lstatSync(join(root, "components.txt")).size),
    components,
    /** Each runtime this bundle carries, what it needs (root) and the bytes of the components only it brings. */
    runtimes: runtimeSummaries(root, runtimeNames, components),
  };
  const image = options.image ? { tag: imageTag, platforms: buildImage(root, join(dist, "image"), imageTag, options.imagePlatform).map((platform) => IMAGE_PLATFORMS[platform]) } : undefined;
  Object.assign(manifest, image ? { image } : {});
  writeFileSync(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, manifest };
}

/**
 * What a console shows for each runtime: its manifest's kind, version and description, whether it needs root, and
 * `size`, the bytes of its own components (t3-server's is T3 Code's; the agents it requires count under agents, listed
 * in `requires`). python and uv go to every environment, so they count for none.
 */
export function runtimeSummaries(root: string, names: readonly string[], components: readonly BundleComponent[]) {
  const base = new Set<string>(neededComponents({}, []));
  return names.map((name) => {
    const manifest = RuntimeManifest.parse(JSON.parse(readFileSync(join(root, "runtimes", name, "runtime.json"), "utf8")));
    // Its own components only: what a runtime it requires ships is that runtime's size, so a sum counts it once.
    const inherited = new Set<string>(neededComponents({}, manifest.requires));
    const own = neededComponents({}, [name]).filter((component) => !base.has(component) && !inherited.has(component));
    const size = components.filter((component) => own.includes(component.name)).reduce((sum, component) => sum + component.size, 0);
    return {
      name,
      version: manifest.version,
      kind: manifest.kind,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.always ? { always: true } : {}),
      root: !!manifest.start?.root,
      size,
      ...(manifest.requires.length ? { requires: manifest.requires } : {}),
    };
  });
}

/** `--platform`: Docker's name for a platform (linux/amd64, linux/arm64). */
function imagePlatformOf(value: string): Platform {
  const found = (Object.keys(IMAGE_PLATFORMS) as Platform[]).find((platform) => IMAGE_PLATFORMS[platform] === value);
  if (!found) throw new Error(`--platform ${value}: the bundle image is built for ${Object.values(IMAGE_PLATFORMS).join(" or ")}`);
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      node: { type: "string" },
      agents: { type: "string" },
      "no-agents": { type: "boolean" },
      "no-python": { type: "boolean" },
      "code-server": { type: "boolean" },
      t3: { type: "string" },
      "t3-archive": { type: "string" },
      "t3-from": { type: "string" },
      "no-t3": { type: "boolean" },
      out: { type: "string" },
      image: { type: "boolean", default: false },
      tag: { type: "string" },
      platform: { type: "string" },
      "forge-clis": { type: "boolean" },
      "no-forge-clis": { type: "boolean" },
    },
  });
  const t3Flags = (["t3", "t3-archive", "t3-from", "no-t3"] as const).filter((flag) => values[flag] !== undefined);
  if (t3Flags.length > 1) throw new Error(`pass one of --${t3Flags.join(", --")}`);
  if (values.agents && values["no-agents"]) throw new Error("pass --agents or --no-agents, not both");
  // Paths are relative to the working directory: run it as `bun packages/bundle/src/build.ts` from where they are
  // relative to (`bun run build` runs in packages/bundle, and Bun, unlike npm, sets no INIT_CWD).
  const path = (value: string) => resolve(process.cwd(), value);
  const t3: T3Source | false | undefined = values["no-t3"]
    ? false
    : values["t3-archive"]
      ? { archive: path(values["t3-archive"]) }
      : values["t3-from"]
        ? { from: path(values["t3-from"]) }
        : values.t3
          ? { range: values.t3 }
          : undefined;
  const { root, manifest } = await buildBundle({
    ...(values.node ? { node: values.node } : {}),
    ...(values["no-agents"] ? { agents: [] } : values.agents ? { agents: values.agents.split(",").map((agent) => agent.trim()).filter(Boolean) } : {}),
    ...(t3 !== undefined ? { t3 } : {}),
    ...(values.out ? { outDir: path(values.out) } : {}),
    image: values.image,
    ...(values.tag ? { imageTag: values.tag } : {}),
    ...(values.platform ? { imagePlatform: imagePlatformOf(values.platform) } : {}),
    ...(values["no-python"] ? { python: false } : {}),
    ...(values["code-server"] ? { codeServer: true } : {}),
    ...(values["forge-clis"] || values["no-forge-clis"] ? { forgeClis: !!values["forge-clis"] && !values["no-forge-clis"] } : {}),
  });
  process.stdout.write(`built ${root}\n${JSON.stringify(manifest, null, 2)}\n`);
}
