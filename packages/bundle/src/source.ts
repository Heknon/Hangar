import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** The repository root, from packages/bundle/src. */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** What the bundle is built from: its program's sources (and the packages compiled into it), its runtimes and the lockfile. */
const SOURCES = ["packages/bundle/src", "packages/bundle/runtimes", "packages/core/src", "packages/protocol/src", "packages/telemetry/src", "bun.lock"];

const isSource = (path: string) => !/\.test\.ts$/.test(path) && !path.includes("/test-fixtures/");

function files(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(isSource);
}

/**
 * A digest of the sources a bundle is built from, as `source` in its manifest.json and /opt/hangar/source.txt: a
 * test can tell a packages/bundle/dist (or bundle image) built from another tree from one built from this one.
 */
export function sourceDigest(root = REPO_ROOT): string {
  const hash = createHash("sha256");
  const all = SOURCES.map((source) => join(root, source)).filter((path) => existsSync(path)).flatMap(files).sort();
  for (const path of all) hash.update(`${relative(root, path)}\0`).update(readFileSync(path)).update("\0");
  return `sha256:${hash.digest("hex")}`;
}

const rebuild = "rebuild the bundle: bun packages/bundle/src/build.ts (with --image --tag <tag> for an image, then import it into the cluster)";

/**
 * Why the bundle at `bundleRoot` (a dist's opt/hangar) cannot be trusted to be this tree's, or undefined when it is.
 * A bundle built before sources were recorded, or from other sources, is stale.
 */
export function staleBundle(bundleRoot: string, root = REPO_ROOT): string | undefined {
  const path = join(bundleRoot, "source.txt");
  if (!existsSync(path)) return `${bundleRoot} records no source digest (it was built before this check); ${rebuild}`;
  const built = readFileSync(path, "utf8").trim();
  const now = sourceDigest(root);
  return built === now ? undefined : `${bundleRoot} was built from other sources than this tree's (${built.slice(0, 19)}…, this tree is ${now.slice(0, 19)}…); ${rebuild}`;
}

/** The same for a bundle image: its /opt/hangar/source.txt, read with Docker. */
export function staleBundleImage(image: string, root = REPO_ROOT): string | undefined {
  // Only an image Docker holds can be read here (a cluster may have it imported alone): nothing to tell otherwise.
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0) return undefined;
  const read = spawnSync("docker", ["run", "--rm", "--entrypoint", "cat", image, "/opt/hangar/source.txt"], { encoding: "utf8" });
  if (read.status !== 0) return `bundle image ${image} has no /opt/hangar/source.txt, or Docker cannot run it (${(read.stderr || "").trim().split("\n").at(-1)}); ${rebuild}`;
  const built = read.stdout.trim();
  const now = sourceDigest(root);
  return built === now ? undefined : `bundle image ${image} was built from other sources than this tree's; ${rebuild}`;
}

/** Throws with how to fix it when the bundle is stale: for tests that run packages/bundle/dist. */
export function assertFreshBundle(bundleRoot: string): void {
  const stale = staleBundle(bundleRoot);
  if (stale) throw new Error(stale);
}
