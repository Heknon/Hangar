import "@hangar/core/require-bun";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";

/**
 * The hangar CLI as one executable per platform, compiled with `bun build --compile` from this one machine
 * (Bun fetches each target's runtime once):
 *
 *   bun apps/cli/src/build.ts [--target linux-x64 ...] [--out <dir>] [--environment]
 *
 * writes `<out>/hangar-<target>` (`.exe` on Windows), and a copy of this machine's as `<out>/hangar`, so one path
 * works on any platform; `<out>` defaults to apps/cli/dist. --environment builds
 * the slim program the environment bundle ships instead (`hangar-environment-<target>`); the bundle's own
 * build compiles that one into platform/<target>/hangar.
 */
export const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"] as const;
export type Target = (typeof TARGETS)[number];
/** Bun's target for each: x64 linux is the baseline build, which runs on CPUs without AVX2 (older servers, some VMs). */
const BUN_TARGETS: Record<Target, string> = { "linux-x64": "bun-linux-x64-baseline", "linux-arm64": "bun-linux-arm64", "darwin-x64": "bun-darwin-x64", "darwin-arm64": "bun-darwin-arm64", "windows-x64": "bun-windows-x64" };

/** The full CLI, and the slim one the environment bundle ships (no server, gateway, provider or airgap). */
export const ENTRIES = { full: join(import.meta.dirname, "bin.ts"), environment: join(import.meta.dirname, "environment-bin.ts") } as const;
export type Build = keyof typeof ENTRIES;

/** Compiles `entry` for Bun's `bunTarget` into `outfile`. A .env or bunfig.toml where it later runs is never read: it runs in people's repositories. */
export function compileEntry(entry: string, bunTarget: string, outfile: string): string {
  mkdirSync(dirname(outfile), { recursive: true });
  execFileSync(
    process.execPath,
    ["build", "--compile", "--minify", `--target=${bunTarget}`, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", entry, "--outfile", outfile],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return outfile;
}

const WEB = join(import.meta.dirname, "..", "..", "web");
const SITE_BUILD = join(import.meta.dirname, "..", "..", "site", "src", "build.ts");

/** The workspace's own vite, the version bun.lock pins for apps/web, never one `bun x` would fetch. */
export function viteBin(): string {
  // vite's exports map has its package.json but not its bin, so find the bin from the package.json.
  const manifest = createRequire(join(WEB, "package.json")).resolve("vite/package.json");
  const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: { vite: string } };
  return join(dirname(manifest), bin.vite);
}
/** Where the full build puts the console it embeds and its generated entry: under apps/cli/dist, which git ignores. */
const CONSOLE_BUILD = join(import.meta.dirname, "..", "dist", ".console");

/**
 * The full build's entry: apps/web built into its own directory (never apps/web/dist, which a source checkout's
 * broker would serve instead), each file embedded with a Bun file import and registered before bin.ts runs.
 * Built once per process.
 */
let consoleEntry: string | undefined;
export function consoleEntryFile(): string {
  if (consoleEntry) return consoleEntry;
  const web = join(CONSOLE_BUILD, "web");
  rmSync(CONSOLE_BUILD, { recursive: true, force: true });
  mkdirSync(CONSOLE_BUILD, { recursive: true });
  execFileSync(process.execPath, [viteBin(), "build", "--outDir", web, "--emptyOutDir", "--logLevel", "error"], { cwd: WEB, stdio: ["ignore", "ignore", "inherit"] });
  // The docs and cloud mode's landing page, beside the console (apps/site): the binary serves them offline.
  execFileSync(process.execPath, [SITE_BUILD, "--out", web], { stdio: ["ignore", "ignore", "inherit"] });
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(relative(web, path).split(sep).join("/"));
    }
  };
  walk(web);
  // The build id: every file's path and contents, so a new console is a new directory.
  const hash = createHash("sha256");
  for (const file of files) hash.update(file).update("\0").update(readFileSync(join(web, file))).update("\0");
  const id = hash.digest("hex").slice(0, 16);
  const imports = files.map((file, i) => `import f${i} from ${JSON.stringify(join(web, file))} with { type: "file" };`);
  const map = files.map((file, i) => `  ${JSON.stringify(file)}: f${i},`);
  const entry = join(CONSOLE_BUILD, "entry.ts");
  writeFileSync(
    entry,
    [
      "// Generated by apps/cli/src/build.ts: the web console, embedded in the full build.",
      `import { setEmbeddedConsole } from ${JSON.stringify(join(import.meta.dirname, "console.ts"))};`,
      ...imports,
      `setEmbeddedConsole({\n${map.join("\n")}\n}, ${JSON.stringify(id)});`,
      `await import(${JSON.stringify(ENTRIES.full)});`,
      "",
    ].join("\n"),
  );
  consoleEntry = entry;
  return entry;
}

/** This machine's target, if Hangar builds for it. */
export function hostTarget(platform: string = process.platform, arch: string = process.arch): Target | undefined {
  const target = `${platform === "win32" ? "windows" : platform}-${arch}`;
  return TARGETS.find((t) => t === target);
}

/** Compiles the CLI (or its environment build) for `target` into `outDir` and returns the executable's path. */
export function compileCli(target: Target, outDir: string, build: Build = "full"): string {
  const outfile = join(outDir, `hangar-${build === "environment" ? "environment-" : ""}${target}${target.startsWith("windows") ? ".exe" : ""}`);
  return compileEntry(build === "full" ? consoleEntryFile() : ENTRIES[build], BUN_TARGETS[target], outfile);
}

if (import.meta.main) {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { target: { type: "string", multiple: true }, out: { type: "string" }, environment: { type: "boolean" } } });
  const targets = (values.target ?? TARGETS) as Target[];
  const unknown = targets.filter((target) => !TARGETS.includes(target));
  if (unknown.length) throw new Error(`unknown target ${unknown.join(", ")}; known: ${TARGETS.join(", ")}`);
  const outDir = resolve(values.out ?? join(import.meta.dirname, "..", "dist"));
  for (const target of targets) {
    const path = compileCli(target, outDir, values.environment ? "environment" : "full");
    process.stdout.write(`${path} ${(statSync(path).size / 1e6).toFixed(1)} MB\n`);
    if (!values.environment && target === hostTarget()) {
      const host = join(outDir, `hangar${target.startsWith("windows") ? ".exe" : ""}`);
      copyFileSync(path, host);
      process.stdout.write(`${host} (this machine's)\n`);
    }
  }
}
