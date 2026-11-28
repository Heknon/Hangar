import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const ACTIVITY_POLL_MS = 30_000;

export interface ActivityFs {
  readdir(dir: string): string[];
  mtimeMs(path: string): number | undefined;
}

const nodeFs: ActivityFs = {
  readdir: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  mtimeMs: (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return undefined;
    }
  },
};

/** The newest mtime of the files runtimes touch while busy (stat only; contents are ignored). */
export function newestActivity(dir: string, fs: ActivityFs = nodeFs): number | undefined {
  let newest: number | undefined;
  for (const name of fs.readdir(dir)) {
    const mtime = fs.mtimeMs(join(dir, name));
    if (mtime !== undefined && (newest === undefined || mtime > newest)) newest = mtime;
  }
  return newest;
}

/** Report the newest activity whenever it advances. Returns a stop function. */
export function pollActivity(options: { dir: string; onActive: (at: string) => void; intervalMs?: number; fs?: ActivityFs }): () => void {
  let last = 0;
  const tick = () => {
    const newest = newestActivity(options.dir, options.fs);
    if (newest === undefined || newest <= last) return;
    last = newest;
    options.onActive(new Date(newest).toISOString());
  };
  tick();
  const timer = setInterval(tick, options.intervalMs ?? ACTIVITY_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
