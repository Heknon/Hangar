import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The web console in the compiled binary. The full build (build.ts) builds apps/web into its own directory and
 * compiles an entry that registers each file, embedded with Bun's file imports, before the CLI runs. A server
 * then writes them out once into a directory of its own and serves that, as it serves apps/web/dist from source.
 */
let embedded: Record<string, string> | undefined;

/** Called by the generated entry of the full build: console path (index.html, assets/…) to embedded file. */
export function setEmbeddedConsole(files: Record<string, string>): void {
  embedded = files;
}

export const hasEmbeddedConsole = () => !!embedded;

/** The embedded console written out under `root` (once per build), or undefined when this binary has none. */
export async function embeddedConsoleDir(root: string): Promise<string | undefined> {
  if (!embedded) return undefined;
  const id = createHash("sha256").update(JSON.stringify(Object.keys(embedded).sort())).digest("hex").slice(0, 12);
  const dir = join(root, `console-${id}`);
  if (existsSync(join(dir, "index.html"))) return dir;
  const temp = `${dir}.${process.pid}.tmp`;
  rmSync(temp, { recursive: true, force: true });
  for (const [path, file] of Object.entries(embedded)) {
    if (path.split("/").includes("..")) continue;
    const target = join(temp, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, await Bun.file(file).bytes(), { mode: 0o600 });
  }
  rmSync(dir, { recursive: true, force: true });
  renameSync(temp, dir);
  return dir;
}
