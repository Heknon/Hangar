import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { treeDigest } from "./materialize/skills.ts";

export const AGENT_PACKAGES: Record<string, string> = {
  "claude-code": "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
};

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

/**
 * The official linux-x64 build of this Node version (glibc 2.28 baseline), verified against
 * SHASUMS256 and cached. The running node may be built against a newer glibc than images have.
 */
async function officialNode(cacheDir: string): Promise<string> {
  const version = process.version;
  const name = `node-${version}-linux-x64`;
  const binary = join(cacheDir, name, "bin", "node");
  if (existsSync(binary)) return binary;
  const base = `https://nodejs.org/dist/${version}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const expected = sums.split("\n").find((line) => line.endsWith(`  ${name}.tar.gz`))?.split(" ")[0];
  if (!expected) throw new Error(`no checksum for ${name}.tar.gz in ${base}/SHASUMS256.txt`);
  const response = await fetch(`${base}/${name}.tar.gz`);
  if (!response.ok) throw new Error(`downloading ${name}.tar.gz returned ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`${name}.tar.gz checksum mismatch: ${actual} != ${expected}`);
  mkdirSync(cacheDir, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", cacheDir, `${name}/bin/node`], { input: archive });
  return binary;
}

export interface BuildOptions {
  /** Node binary to ship; default is the official build of the running version. */
  node?: string;
  agents?: string[];
  t3?: string;
  image?: boolean;
}

export async function buildBundle(options: BuildOptions = {}) {
  const dist = join(packageRoot, "dist");
  const root = join(dist, "opt", "hangar");
  rmSync(root, { recursive: true, force: true });
  for (const dir of ["bin", "lib", "runtimes"]) mkdirSync(join(root, dir), { recursive: true });

  copyFileSync(options.node ?? (await officialNode(join(dist, ".cache"))), join(root, "bin", "node"));
  chmodSync(join(root, "bin", "node"), 0o755);
  writeFileSync(join(root, "bin", "hangar-init"), HANGAR_INIT, { mode: 0o755 });

  const { build } = await import("esbuild");
  const common = { bundle: true, format: "esm", platform: "node", target: "node22", mainFields: ["module", "main"], banner: { js: REQUIRE_BANNER }, logLevel: "warning" } as const;
  await build({ ...common, entryPoints: [join(packageRoot, "src", "init.ts")], outfile: join(root, "lib", "init.mjs") });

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

  let t3Version: string | undefined;
  if (options.t3) {
    const dir = join(root, "runtimes", "t3-server");
    npmInstall(dir, [`t3@${options.t3}`]);
    const pkgDir = join(dir, "node_modules", "t3");
    const pkg = readPackage(pkgDir);
    t3Version = pkg.version;
    const bin = binEntries(pkg).find(([name]) => name === "t3")?.[1];
    if (!bin) throw new Error("the t3 package has no t3 bin");
    const manifestPath = join(dir, "runtime.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.version = pkg.version;
    manifest.start.command[1] = `\${HANGAR_HOME}/runtimes/t3-server/${relative(dir, join(pkgDir, bin))}`;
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
    options: { node: { type: "string" }, agents: { type: "string" }, t3: { type: "string" }, image: { type: "boolean", default: false } },
  });
  const { root, manifest } = await buildBundle({
    ...(values.node ? { node: values.node } : {}),
    ...(values.agents ? { agents: values.agents.split(",").map((agent) => agent.trim()).filter(Boolean) } : {}),
    ...(values.t3 ? { t3: values.t3 } : {}),
    image: values.image,
  });
  process.stdout.write(`built ${root}\n${JSON.stringify(manifest, null, 2)}\n`);
}
