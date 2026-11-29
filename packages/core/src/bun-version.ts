/** The oldest Bun Hangar runs on: 1.2 never delivers what a node:http server writes to an upgraded socket, so the gateway's WebSocket proxy hangs. */
export const BUN_RANGE = ">=1.4.4";

/** Why this runtime cannot run Hangar, or undefined when it can. */
export function unsupportedRuntime(bun: string | undefined, node: string = process.version): string | undefined {
  if (!bun) return `Hangar needs Bun ${BUN_RANGE}, and this is Node ${node}`;
  return Bun.semver.satisfies(bun, BUN_RANGE) ? undefined : `Hangar needs Bun ${BUN_RANGE}, and this is Bun ${bun}`;
}
