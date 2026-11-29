/**
 * The slim build of hangar that the environment bundle ships (next.md section 16): the same command tree without
 * server, gateway, provider and airgap, compiled into the bundle's platform/linux-<arch>/hangar. The bundle's
 * bin/hangar starts it, and as the container's entrypoint (`hangar environment boot`) it runs init.
 */
import { restoreImageEnv } from "@hangar/bundle/image-env";
import { environmentTree } from "./commands/index.ts";
import { processCtx, run } from "./main.ts";

// Bun has read its own variables by now; what the program starts gets the image's back.
restoreImageEnv(process.env);
process.exitCode = await run(environmentTree, process.argv.slice(2), processCtx());
