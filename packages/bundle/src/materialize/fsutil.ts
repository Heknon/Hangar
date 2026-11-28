import { chownSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { listFiles } from "./skills.ts";

export interface Owner {
  uid: number;
  gid: number;
}

const asRoot = () => process.getuid?.() === 0;

/** mkdir -p, chowning only the directories it creates. */
export function mkdirOwned(dir: string, owner: Owner): void {
  if (existsSync(dir)) return;
  mkdirOwned(dirname(dir), owner);
  mkdirSync(dir, { mode: 0o755 });
  if (asRoot()) chownSync(dir, owner.uid, owner.gid);
}

export function writeOwned(path: string, content: string | Buffer, mode: number, owner: Owner): void {
  mkdirOwned(dirname(path), owner);
  const tmp = `${path}.hangar-tmp`;
  writeFileSync(tmp, content, { mode });
  if (asRoot()) chownSync(tmp, owner.uid, owner.gid);
  renameSync(tmp, path);
}

export function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** Replace `dest` with a copy of the regular files under `src` (no links, no .git). */
export function replaceDir(src: string, dest: string, owner: Owner): void {
  rmSync(dest, { recursive: true, force: true });
  mkdirOwned(dest, owner);
  for (const file of listFiles(src)) {
    const target = join(dest, relative(src, file));
    writeOwned(target, readFileSync(file), lstatSync(file).mode & 0o111 ? 0o755 : 0o644, owner);
  }
}
