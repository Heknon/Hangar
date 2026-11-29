/**
 * Variables an image sets for its own Node and Bun, which Bun reads when Hangar's program starts (a preload of the
 * image's, or BUN_BE_BUN turning the program into Bun itself). lib/hangar moves each to HANGAR_IMAGE_<name> before
 * it starts the program (build.ts), and restoreImageEnv puts them back.
 */
export const RUNTIME_VARIABLES = ["BUN_OPTIONS", "BUN_BE_BUN", "NODE_OPTIONS"] as const;

/**
 * Puts the image's RUNTIME_VARIABLES back, so the hooks, runtimes and shells the program starts see the image's
 * environment as it was. Only those: any other HANGAR_IMAGE_* variable is the image's own and stays as it is.
 */
export function restoreImageEnv(env: NodeJS.ProcessEnv): void {
  for (const name of RUNTIME_VARIABLES) {
    const moved = `HANGAR_IMAGE_${name}`;
    if (!(moved in env)) continue;
    env[name] = env[moved];
    delete env[moved];
  }
}
