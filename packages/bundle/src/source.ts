import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** The repository root, from packages/bundle/src. */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** The bundle's program: the slim build of the hangar CLI. */
export const PROGRAM_ENTRY = "apps/cli/src/environment-bin.ts";

/** What the bundle carries besides the program: its runtimes, the components script and the build that lays it out. */
const EXTRA = ["packages/bundle/runtimes", "packages/core/src/components.sh", "packages/bundle/src/build.ts"];

/** The files git tracks under `paths` (every file under them outside a checkout is not counted: a fixture tree passes them). */
function tracked(root: string, paths: readonly string[]): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", "--", ...paths], { cwd: root, encoding: "utf8" });
  return listed.status === 0 ? listed.stdout.split("\0").filter(Boolean) : [];
}

/**
 * The files the program is compiled from, as Bun's bundler resolves them from the entry: exactly what `bun build
 * --compile` reads, so a change to the broker, a test or an editor's swap file never counts, and a dependency's
 * resolved version (its path under node_modules) does.
 */
async function programInputs(root: string, entry: string): Promise<string[]> {
  const built = await Bun.build({ entrypoints: [join(root, entry)], target: "bun", metafile: true } as Parameters<typeof Bun.build>[0]);
  if (!built.success) throw new Error(`resolving the bundle's program from ${entry} failed: ${built.logs.map((log) => String(log)).join("; ")}`);
  const inputs = Object.keys((built as unknown as { metafile: { inputs: Record<string, unknown> } }).metafile.inputs);
  // The metafile's paths are relative to the working directory, not to `root`: read as relative to `root`, a tree
  // outside the working directory (a test's, under /tmp, run from a checkout under /tmp) named files that do not
  // exist, and their content went uncounted.
  return inputs.map((input) => relative(root, isAbsolute(input) ? input : resolve(process.cwd(), input)));
}

/**
 * A digest of what a bundle is built from, as `source` in its manifest.json and /opt/hangar/source.txt: a test can
 * tell a packages/bundle/dist (or bundle image) built from another tree from one built from this one. Sources in
 * the repository count by content; a dependency counts by its resolved path, which names its version.
 */
export async function sourceDigest(root = REPO_ROOT, entry = PROGRAM_ENTRY): Promise<string> {
  const hash = createHash("sha256");
  const inputs = await programInputs(root, entry);
  const files = [...new Set([...inputs, ...tracked(root, EXTRA)])].sort();
  for (const path of files) {
    hash.update(`${path}\0`);
    if (!path.includes("node_modules/") && existsSync(join(root, path))) hash.update(readFileSync(join(root, path)));
    hash.update("\0");
  }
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
export async function staleBundle(bundleRoot: string, root = REPO_ROOT, needs: BundleNeeds = {}, entry = PROGRAM_ENTRY): Promise<string | undefined> {
  const path = join(bundleRoot, "source.txt");
  if (!existsSync(path)) return `${bundleRoot} records no source digest (it was built before this check); ${rebuild}`;
  const built = readFileSync(path, "utf8").split("\n")[0]!.trim();
  const now = await sourceDigest(root, entry);
  if (built !== now) return `${bundleRoot} was built from other sources than this tree's (${built.slice(0, 19)}…, this tree is ${now.slice(0, 19)}…); ${rebuild}`;
  return missingRuntimes(bundleRoot, needs);
}

/**
 * The same for a bundle image: its /opt/hangar/source.txt, read with Docker. An image Docker does not hold (imported
 * into a cluster alone) cannot be read here: `checked` is false then, and the caller should say nothing was checked.
 */
export async function staleBundleImage(image: string, root = REPO_ROOT): Promise<{ checked: boolean; stale?: string }> {
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0) return { checked: false };
  const read = spawnSync("docker", ["run", "--rm", "--entrypoint", "cat", image, "/opt/hangar/source.txt"], { encoding: "utf8" });
  if (read.status !== 0) return { checked: true, stale: `bundle image ${image} has no /opt/hangar/source.txt, or Docker cannot run it (${(read.stderr || "").trim().split("\n").at(-1)}); ${rebuild}` };
  const built = read.stdout.split("\n")[0]!.trim();
  return built === (await sourceDigest(root)) ? { checked: true } : { checked: true, stale: `bundle image ${image} was built from other sources than this tree's; ${rebuild}` };
}

/** Throws with what is wrong and how to fix it: for tests that run packages/bundle/dist. */
export async function assertFreshBundle(bundleRoot: string, needs: BundleNeeds = {}): Promise<void> {
  const stale = await staleBundle(bundleRoot, REPO_ROOT, needs);
  if (stale) throw new Error(stale);
}

/** For tests that run a bundle image: throws when it is stale, and says so when it could not be checked. */
export async function assertFreshBundleImage(image: string, log: (line: string) => void = (line) => console.warn(line)): Promise<void> {
  const { checked, stale } = await staleBundleImage(image);
  if (stale) throw new Error(stale);
  if (!checked) log(`bundle image ${image} is not in Docker (imported into the cluster alone?), so whether it was built from this tree was not checked`);
}
