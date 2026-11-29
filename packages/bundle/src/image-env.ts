/**
 * Variables an image sets for its own Node and Bun (BUN_OPTIONS, BUN_BE_BUN, NODE_OPTIONS) would change how
 * Hangar's program starts: a preload of the image's, or BUN_BE_BUN turning the program into Bun itself. lib/hangar
 * moves each one to HANGAR_IMAGE_<name> before it starts the program (build.ts RUNTIME_VARIABLES), and this puts
 * them back, so the hooks, runtimes and shells the program starts see the image's environment as it was.
 */
export function restoreImageEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (!key.startsWith("HANGAR_IMAGE_")) continue;
    env[key.slice("HANGAR_IMAGE_".length)] = env[key];
    delete env[key];
  }
}
