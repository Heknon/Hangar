import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GIT_CREDENTIAL_HELPER } from "./forge.ts";
import { treeDigest } from "./materialize/skills.ts";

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

const HANGAR_INIT = `#!/bin/sh
HANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"
export HANGAR_HOME
if [ "$$" != 1 ]; then
  exec "$HANGAR_HOME/bin/node" "$HANGAR_HOME/lib/init.mjs" "$@"
fi
# As PID 1, stay in front of node: wait in sh reaps orphaned processes (node cannot), and the trap forwards signals.
trap 'kill -TERM "$child" 2>/dev/null' TERM INT
"$HANGAR_HOME/bin/node" "$HANGAR_HOME/lib/init.mjs" "$@" &
child=$!
while :; do
  wait "$child"
  status=$?
  kill -0 "$child" 2>/dev/null || break
done
exit "$status"
`;

/** Resolves its bundle from its own location, so it works on PATH, under sudo and from the /usr/local/sbin wrappers. */
const HANGAR_PKG = `#!/bin/sh
HANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"
exec "$HANGAR_HOME/bin/node" "$HANGAR_HOME/lib/pkg.mjs" "$@"
`;

// ESM bundles of CommonJS deps (ws) need a real `require` for node builtins.
const REQUIRE_BANNER = `import { createRequire as __hangarCreateRequire } from "node:module"; const require = __hangarCreateRequire(import.meta.url);`;

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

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

/** Shims that run JS bins with the bundle's node, wherever the bundle is mounted. */
function writeShims(agentsDir: string, packages: string[]): Record<string, string> {
  const binDir = join(agentsDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const versions: Record<string, string> = {};
  for (const name of packages) {
    const pkgDir = join(agentsDir, "node_modules", name);
    const pkg = readPackage(pkgDir);
    versions[name] = pkg.version;
    for (const [bin, target] of binEntries(pkg)) {
      const path = `"$HANGAR_HOME/agents/${relative(agentsDir, join(pkgDir, target))}"`;
      const exec = isElf(join(pkgDir, target)) ? `exec ${path} "$@"` : `exec "$HANGAR_HOME/bin/node" ${path} "$@"`;
      const shim = `#!/bin/sh\nHANGAR_HOME="\${HANGAR_HOME:-$(cd "$(dirname "$0")/../.." && pwd)}"\nexport HANGAR_HOME\n${exec}\n`;
      writeFileSync(join(binDir, bin), shim, { mode: 0o755 });
    }
  }
  return versions;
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

/** The official linux-x64 Node of the running version: it needs only glibc 2.28, unlike many distro builds. */
async function officialNode(cacheDir: string): Promise<string> {
  const name = `node-${process.version}-linux-x64`;
  const binary = join(cacheDir, name, "bin", "node");
  if (existsSync(binary)) return binary;
  const archive = await downloadVerified(`https://nodejs.org/dist/${process.version}`, "SHASUMS256.txt", `${name}.tar.gz`, cacheDir);
  execFileSync("tar", ["-xzf", "-", "-C", cacheDir, `${name}/bin/node`], { input: archive });
  return binary;
}

/**
 * The `t3` npm package is a launcher that downloads T3 Code's self-contained executable from the
 * GitHub release on first run. Fetch that executable now so the environment never downloads at runtime.
 */
async function installT3(dir: string, range: string, cacheDir: string): Promise<string> {
  npmInstall(dir, [`t3@${range}`]);
  const { version } = readPackage(join(dir, "node_modules", "t3"));
  const archive = `t3-${version}-linux-x64.tar.gz`;
  const data = await downloadVerified(`https://github.com/pingdotgg/t3code/releases/download/v${version}`, "SHA256SUMS", archive, cacheDir);
  const target = join(dir, "t3");
  mkdirSync(target, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", target, "--strip-components=1", "--no-same-owner"], { input: data });
  return version;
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

export interface BuildOptions {
  /** Node binary to ship; default is the official build of the running version. */
  node?: string;
  agents?: string[];
  t3?: string;
  image?: boolean;
  /** gh and glab in tools/bin; on by default for image builds. */
  forgeClis?: boolean;
}

export async function buildBundle(options: BuildOptions = {}) {
  const dist = join(packageRoot, "dist");
  const root = join(dist, "opt", "hangar");
  rmSync(root, { recursive: true, force: true });
  for (const dir of ["bin", "lib", "runtimes"]) mkdirSync(join(root, dir), { recursive: true });

  copyFileSync(options.node ?? (await officialNode(join(dist, ".cache"))), join(root, "bin", "node"));
  chmodSync(join(root, "bin", "node"), 0o755);
  writeFileSync(join(root, "bin", "hangar-init"), HANGAR_INIT, { mode: 0o755 });
  writeFileSync(join(root, "bin", "git-credential-hangar"), GIT_CREDENTIAL_HELPER, { mode: 0o755 });
  writeFileSync(join(root, "bin", "hangar-pkg"), HANGAR_PKG, { mode: 0o755 });

  const { build } = await import("esbuild");
  const common: import("esbuild").BuildOptions = {
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    mainFields: ["module", "main"],
    banner: { js: REQUIRE_BANNER },
    logLevel: "warning",
  };
  await build({ ...common, entryPoints: [join(packageRoot, "src", "init.ts")], outfile: join(root, "lib", "init.mjs") });
  await build({ ...common, entryPoints: [join(packageRoot, "src", "pkg", "bin.ts")], outfile: join(root, "lib", "pkg.mjs") });

  for (const name of ["agents", "echo", "sshd", ...(options.t3 ? ["t3-server"] : [])]) {
    cpSync(join(packageRoot, "runtimes", name), join(root, "runtimes", name), { recursive: true });
  }
  await build({ ...common, entryPoints: [join(packageRoot, "src", "echo-server.ts")], outfile: join(root, "runtimes", "echo", "server.mjs") });

  let agentVersions: Record<string, string> = {};
  if (options.agents?.length) {
    const specs = options.agents.map((agent) => {
      const [name, version] = agent.split(/@(?=[^@]*$)/);
      const pkg = AGENT_PACKAGES[name!];
      if (!pkg) throw new Error(`unknown agent ${name}; known: ${Object.keys(AGENT_PACKAGES).join(", ")}`);
      return { pkg, spec: `${pkg}@${version ?? "latest"}` };
    });
    npmInstall(join(root, "agents"), specs.map((entry) => entry.spec));
    agentVersions = writeShims(join(root, "agents"), specs.map((entry) => entry.pkg));
  }

  const forgeClis = (options.forgeClis ?? options.image) ? await installForgeClis(join(root, "tools", "bin"), join(dist, ".cache")) : undefined;

  let t3Version: string | undefined;
  if (options.t3) {
    const dir = join(root, "runtimes", "t3-server");
    t3Version = await installT3(dir, options.t3, join(dist, ".cache"));
    const manifestPath = join(dir, "runtime.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = t3Version;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  const manifest = {
    name: "hangar-bundle",
    version: readPackage(packageRoot).version,
    digest: treeDigest(root),
    node: process.version,
    libc: "glibc",
    agents: agentVersions,
    ...(t3Version ? { t3: t3Version } : {}),
    ...(forgeClis ? { tools: forgeClis } : {}),
    ...(options.image ? { image: "hangar-bundle:dev" } : {}),
  };
  if (options.image) {
    const dockerfile = "FROM mirror.gcr.io/library/busybox\nCOPY hangar /opt/hangar\n";
    execFileSync("docker", ["build", "-q", "-t", "hangar-bundle:dev", "-f", "-", dirname(root)], { input: dockerfile, stdio: ["pipe", "inherit", "inherit"] });
  }
  writeFileSync(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, manifest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      node: { type: "string" },
      agents: { type: "string" },
      t3: { type: "string" },
      image: { type: "boolean", default: false },
      "forge-clis": { type: "boolean" },
      "no-forge-clis": { type: "boolean" },
    },
  });
  const { root, manifest } = await buildBundle({
    ...(values.node ? { node: values.node } : {}),
    ...(values.agents ? { agents: values.agents.split(",").map((agent) => agent.trim()).filter(Boolean) } : {}),
    ...(values.t3 ? { t3: values.t3 } : {}),
    image: values.image,
    ...(values["forge-clis"] || values["no-forge-clis"] ? { forgeClis: !!values["forge-clis"] && !values["no-forge-clis"] } : {}),
  });
  process.stdout.write(`built ${root}\n${JSON.stringify(manifest, null, 2)}\n`);
}
