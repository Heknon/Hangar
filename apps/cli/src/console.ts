import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The web console in the compiled binary. The full build (build.ts) builds apps/web into its own directory and
 * compiles an entry that registers each file, embedded with Bun's file imports, and a build id (a hash of the
 * files' contents), before the CLI runs. A server then writes them out once per build id into a directory of
 * its own, removes the console of any other build, and serves it, as it serves apps/web/dist from source.
 */
let embedded: { files: Record<string, string>; id: string } | undefined;

/** Called by the generated entry of the full build: console path (index.html, assets/…) to embedded file, and the build id. */
export function setEmbeddedConsole(files: Record<string, string>, id: string): void {
  embedded = { files, id };
}

/** The embedded console written out under `root` (once per build), or undefined when this binary has none. */
export async function embeddedConsoleDir(root: string): Promise<string | undefined> {
  if (!embedded) return undefined;
  const name = `console-${embedded.id}`;
  const dir = join(root, name);
  if (!existsSync(join(dir, "index.html"))) {
    const temp = `${dir}.${process.pid}.tmp`;
    rmSync(temp, { recursive: true, force: true });
    for (const [path, file] of Object.entries(embedded.files)) {
      if (path.split("/").includes("..")) continue;
      const target = join(temp, path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, await Bun.file(file).bytes(), { mode: 0o600 });
    }
    rmSync(dir, { recursive: true, force: true });
    renameSync(temp, dir);
  }
  // An upgraded binary must not leave an older console behind, nor serve one.
  for (const entry of readdirSync(root)) if (entry.startsWith("console-") && entry !== name) rmSync(join(root, entry), { recursive: true, force: true });
  return dir;
}
