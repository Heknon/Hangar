import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** The repository root, from packages/bundle/src. */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** The workspaces compiled into the bundle's program, and the bundle's runtimes. */
const WORKSPACES = ["packages/bundle", "packages/core", "packages/protocol", "packages/telemetry"];
const SOURCES = ["packages/bundle/src", "packages/bundle/runtimes", "packages/core/src", "packages/protocol/src", "packages/telemetry/src", ...WORKSPACES.map((w) => `${w}/package.json`)];

/** Tests and test helpers are not built into the bundle. */
const isSource = (path: string) => !/\.test\.ts$/.test(path) && !/\/testing\.ts$/.test(path) && !path.includes("/test-fixtures/");

/** The sources under `root`: the files git tracks when it is a checkout (so editor swap files never count), else every file. */
function sourceFiles(root: string): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", "--", ...SOURCES], { cwd: root, encoding: "utf8" });
  if (listed.status === 0 && listed.stdout) {
    return listed.stdout.split("\0").filter(Boolean).filter(isSource).map((path) => join(root, path)).filter((path) => existsSync(path));
  }
  const walk = (path: string): string[] =>
    statSync(path).isFile() ? [path] : readdirSync(path, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  return SOURCES.map((source) => join(root, source)).filter((path) => existsSync(path)).flatMap(walk).filter(isSource);
}

type Lock = { workspaces?: Record<string, { dependencies?: Record<string, string> }>; packages?: Record<string, unknown[]> };

/**
 * The lockfile entries the bundle's program is built from: its workspaces' dependencies and everything they need,
 * not the whole of bun.lock (a broker or console dependency changes nothing in the bundle).
 */
export function lockEntries(text: string): string {
  const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as Lock;
  const seen = new Map<string, unknown>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    const entry = lock.packages?.[name];
    if (!entry) return;
    seen.set(name, entry);
    const meta = (entry[2] ?? {}) as { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    for (const dep of Object.keys({ ...meta.dependencies, ...meta.optionalDependencies })) visit(dep);
  };
  const roots = WORKSPACES.map((workspace) => lock.workspaces?.[workspace]?.dependencies ?? {});
  for (const deps of roots) for (const [name, range] of Object.entries(deps)) if (!range.startsWith("workspace:")) visit(name);
  return JSON.stringify([roots, [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : 1))]);
}

/**
 * A digest of the sources a bundle is built from, as `source` in its manifest.json and /opt/hangar/source.txt: a
 * test can tell a packages/bundle/dist (or bundle image) built from another tree from one built from this one.
 */
export function sourceDigest(root = REPO_ROOT): string {
  const hash = createHash("sha256");
  for (const path of sourceFiles(root).sort()) hash.update(`${relative(root, path)}\0`).update(readFileSync(path)).update("\0");
  const lock = join(root, "bun.lock");
  if (existsSync(lock)) hash.update("bun.lock\0").update(lockEntries(readFileSync(lock, "utf8")));
  return `sha256:${hash.digest("hex")}`;
}

const rebuild = "rebuild the bundle: bun packages/bundle/src/build.ts (with --image --tag <tag> for an image, then import it into the cluster)";

/** The build flag that leaves each runtime out, for the message that says what a test needs. */
const LEFT_OUT_BY: Record<string, string> = { agents: "--no-agents", "t3-server": "--no-t3 or --no-agents", "code-server": "the absence of --code-server" };

export interface BundleNeeds {
  /** Runtimes the test runs, which the bundle must carry (a build's flags can leave them out). */
  runtimes?: readonly string[];
}

/** Why the bundle at `bundleRoot` lacks what a test needs, or undefined. */
export function missingRuntimes(bundleRoot: string, needs: BundleNeeds): string | undefined {
  const missing = (needs.runtimes ?? []).filter((name) => !existsSync(join(bundleRoot, "runtimes", name, "runtime.json")));
  if (!missing.length) return undefined;
  const why = missing.map((name) => `${name} (left out by ${LEFT_OUT_BY[name] ?? "its build options"})`).join(", ");
  return `${bundleRoot} was built without ${why}, which this test runs; ${rebuild}`;
}

/**
 * Why the bundle at `bundleRoot` (a dist's opt/hangar) cannot be trusted to be this tree's, or lacks what a test
 * needs, or undefined when it is fine. A bundle built before sources were recorded, or from other sources, is stale.
 */
export function staleBundle(bundleRoot: string, root = REPO_ROOT, needs: BundleNeeds = {}): string | undefined {
  const path = join(bundleRoot, "source.txt");
  if (!existsSync(path)) return `${bundleRoot} records no source digest (it was built before this check); ${rebuild}`;
  const built = readFileSync(path, "utf8").split("\n")[0]!.trim();
  const now = sourceDigest(root);
  if (built !== now) return `${bundleRoot} was built from other sources than this tree's (${built.slice(0, 19)}…, this tree is ${now.slice(0, 19)}…); ${rebuild}`;
  return missingRuntimes(bundleRoot, needs);
}

/**
 * The same for a bundle image: its /opt/hangar/source.txt, read with Docker. An image Docker does not hold (imported
 * into a cluster alone) cannot be read here: `checked` is false then, and the caller should say nothing was checked.
 */
export function staleBundleImage(image: string, root = REPO_ROOT): { checked: boolean; stale?: string } {
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0) return { checked: false };
  const read = spawnSync("docker", ["run", "--rm", "--entrypoint", "cat", image, "/opt/hangar/source.txt"], { encoding: "utf8" });
  if (read.status !== 0) return { checked: true, stale: `bundle image ${image} has no /opt/hangar/source.txt, or Docker cannot run it (${(read.stderr || "").trim().split("\n").at(-1)}); ${rebuild}` };
  const built = read.stdout.split("\n")[0]!.trim();
  return built === sourceDigest(root) ? { checked: true } : { checked: true, stale: `bundle image ${image} was built from other sources than this tree's; ${rebuild}` };
}

/** Throws with what is wrong and how to fix it: for tests that run packages/bundle/dist. */
export function assertFreshBundle(bundleRoot: string, needs: BundleNeeds = {}): void {
  const stale = staleBundle(bundleRoot, REPO_ROOT, needs);
  if (stale) throw new Error(stale);
}

/** For tests that run a bundle image: throws when it is stale, and says so when it could not be checked. */
export function assertFreshBundleImage(image: string, log: (line: string) => void = (line) => console.warn(line)): void {
  const { checked, stale } = staleBundleImage(image);
  if (stale) throw new Error(stale);
  if (!checked) log(`bundle image ${image} is not in Docker (imported into the cluster alone?), so whether it was built from this tree was not checked`);
}
