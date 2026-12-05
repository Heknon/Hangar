import type { Tree } from "../registry.ts";
import { adminCommands, adminGroups } from "./admin.ts";
import { agentCommands, agentGroups } from "./agent.ts";
import { commonCommands, commonGroups, VERSION } from "./index.ts";
import { serverCommands, serverGroups } from "./server.ts";

/** The whole tree: what every build has, plus running Islet itself, its providers, an agent, and the air gap. */
export const fullTree: Tree = {
  commands: [...commonCommands, ...adminCommands, ...agentCommands, ...serverCommands],
  groups: { ...commonGroups, ...adminGroups, ...agentGroups, ...serverGroups },
  version: VERSION,
  variant: "full",
};
