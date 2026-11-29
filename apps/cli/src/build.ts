import "@hangar/core/require-bun";
import { execFileSync } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

/**
 * The hangar CLI as one executable per platform, compiled with `bun build --compile` from this one machine
 * (Bun fetches each target's runtime once):
 *
 *   bun apps/cli/src/build.ts [--target linux-x64 ...] [--out <dir>]
 *
 * writes `<out>/hangar-<target>` (`.exe` on Windows); `<out>` defaults to apps/cli/dist.
 */
export const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"] as const;
export type Target = (typeof TARGETS)[number];
/** Bun's target for each: x64 linux is the baseline build, which runs on CPUs without AVX2 (older servers, some VMs). */
const BUN_TARGETS: Record<Target, string> = { "linux-x64": "bun-linux-x64-baseline", "linux-arm64": "bun-linux-arm64", "darwin-x64": "bun-darwin-x64", "darwin-arm64": "bun-darwin-arm64", "windows-x64": "bun-windows-x64" };

const ENTRY = join(import.meta.dirname, "bin.ts");

/**
 * Compiles the CLI for `target` into `outDir` and returns the executable's path. A .env or bunfig.toml where it
 * later runs is never read: the CLI runs in people's repositories.
 */
export function compileCli(target: Target, outDir: string): string {
  const outfile = join(outDir, `hangar-${target}${target.startsWith("windows") ? ".exe" : ""}`);
  mkdirSync(dirname(outfile), { recursive: true });
  execFileSync(
    process.execPath,
    ["build", "--compile", "--minify", `--target=${BUN_TARGETS[target]}`, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", ENTRY, "--outfile", outfile],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return outfile;
}

if (import.meta.main) {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { target: { type: "string", multiple: true }, out: { type: "string" } } });
  const targets = (values.target ?? TARGETS) as Target[];
  const unknown = targets.filter((target) => !TARGETS.includes(target));
  if (unknown.length) throw new Error(`unknown target ${unknown.join(", ")}; known: ${TARGETS.join(", ")}`);
  const outDir = resolve(values.out ?? join(import.meta.dirname, "..", "dist"));
  for (const target of targets) {
    const path = compileCli(target, outDir);
    process.stdout.write(`${path} ${(statSync(path).size / 1e6).toFixed(1)} MB\n`);
  }
}
