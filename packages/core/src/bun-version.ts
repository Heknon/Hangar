/** The oldest Bun Hangar runs on: 1.2 never delivers what a node:http server writes to an upgraded socket, so the gateway's WebSocket proxy hangs. */
export const BUN_RANGE = ">=1.4.4";
const OLDEST = [1, 4, 4] as const;

/**
 * Why this runtime cannot run Hangar, or undefined when it can. A prerelease counts by its version: 1.5.0-canary
 * and 2.0.0-beta run it (semver's rule would refuse every prerelease); 1.4.4-canary, from before 1.4.4, does not.
 */
export function unsupportedRuntime(bun: string | undefined, node: string = process.version): string | undefined {
  if (!bun) return `Hangar needs Bun ${BUN_RANGE}, and this is Node ${node}`;
  const [core, pre] = bun.split(/-(.*)/s);
  const parts = (core ?? "").split(".").map(Number);
  let order = 0;
  for (let i = 0; i < 3 && order === 0; i++) order = Math.sign((parts[i] ?? 0) - OLDEST[i]!);
  const ok = parts.length >= 3 && parts.every(Number.isInteger) && (order > 0 || (order === 0 && !pre));
  return ok ? undefined : `Hangar needs Bun ${BUN_RANGE}, and this is Bun ${bun}`;
}
