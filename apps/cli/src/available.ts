/**
 * Which commands this build can run, so a result can name a next step that works: after `new`, `hangar shell`
 * once that command exists, else `hangar open`. The dispatcher fills it from the tree before a command runs.
 */
const available = new Set<string>();

export function setAvailable(paths: Iterable<string>): void {
  available.clear();
  for (const path of paths) available.add(path);
}

export const isAvailable = (path: string) => available.has(path);
