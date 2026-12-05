import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * `bun run vercel:build` (vercel.json's buildCommand) builds what a deployment serves:
 *
 * 1. the function: deploy/vercel/function.ts bundled into api/_islet/function.js, which api/islet.js serves
 *    (bundleFunction);
 * 2. the static output (vercel.json's `outputDirectory`): the console, the docs and the landing page, built as
 *    `islet server start` serves them (apps/web's build, which builds apps/site into the same place), laid out for
 *    Vercel's static serving, which costs no function time:
 *
 * - the console's index.html becomes console.html: `/` is not the console for everyone (vercel.json rewrites `/`
 *   to it with a session cookie, to site/index.html without), and every other path the console routes to falls
 *   back to it;
 * - the docs' 404 page is also the root 404.html, which Vercel serves for a path under /docs that is no page.
 *
 * `--skip-web` reuses an apps/web/dist already built; `--function-only` builds the function alone.
 */
const root = resolve(import.meta.dir, "../..");
const out = join(root, "vercel-static");

/** Bundles the function: one ES module for Bun, with every workspace package and dependency in it. */
export function bundleFunction(outDir: string = join(root, "api", "_islet")): string {
  const outfile = join(outDir, "function.js");
  rmSync(outDir, { recursive: true, force: true });
  const built = Bun.spawnSync(["bun", "build", join(root, "deploy", "vercel", "function.ts"), "--target=bun", "--format=esm", `--outfile=${outfile}`], { cwd: root, stdout: "ignore", stderr: "inherit" });
  if (built.exitCode !== 0) throw new Error("bundling the function failed");
  return outfile;
}

export function layOut(dist: string, target: string): void {
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist} has no index.html: build apps/web first`);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(dist, target, { recursive: true });
  renameSync(join(target, "index.html"), join(target, "console.html"));
  const notFound = join(target, "docs", "404.html");
  if (existsSync(notFound)) cpSync(notFound, join(target, "404.html"));
}

if (import.meta.main) {
  bundleFunction();
  if (process.argv.includes("--function-only")) process.exit(0);
  const dist = join(root, "apps", "web", "dist");
  if (!process.argv.includes("--skip-web")) {
    const built = Bun.spawnSync(["bun", "run", "build"], { cwd: join(root, "apps", "web"), stdout: "inherit", stderr: "inherit" });
    if (built.exitCode !== 0) process.exit(built.exitCode ?? 1);
  }
  layOut(dist, out);
  process.stdout.write(`static output in ${out}\n`);
}
