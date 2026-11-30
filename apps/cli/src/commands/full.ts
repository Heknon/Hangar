import type { Tree } from "../registry.ts";
import { adminCommands, adminGroups } from "./admin.ts";
import { commonCommands, commonGroups, VERSION } from "./index.ts";
import { serverCommands, serverGroups } from "./server.ts";

/** The whole tree: what every build has, plus running Hangar itself, its providers, and the air gap. */
export const fullTree: Tree = {
  commands: [...commonCommands, ...adminCommands, ...serverCommands],
  groups: { ...commonGroups, ...adminGroups, ...serverGroups },
  version: VERSION,
  variant: "full",
};
