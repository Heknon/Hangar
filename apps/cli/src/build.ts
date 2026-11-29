import "@hangar/core/require-bun";
import { execFileSync } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

/**
 * The hangar CLI as one executable per platform, compiled with `bun build --compile` from this one machine
 * (Bun fetches each target's runtime once):
 *
 *   bun apps/cli/src/build.ts [--target linux-x64 ...] [--out <dir>] [--environment]
 *
 * writes `<out>/hangar-<target>` (`.exe` on Windows); `<out>` defaults to apps/cli/dist. --environment builds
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

/** Compiles the CLI (or its environment build) for `target` into `outDir` and returns the executable's path. */
export function compileCli(target: Target, outDir: string, build: Build = "full"): string {
  const outfile = join(outDir, `hangar-${build === "environment" ? "environment-" : ""}${target}${target.startsWith("windows") ? ".exe" : ""}`);
  return compileEntry(ENTRIES[build], BUN_TARGETS[target], outfile);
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
  }
}
