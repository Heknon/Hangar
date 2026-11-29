import type { Command, Tree } from "../registry.ts";
import { accountCommands, accountGroups } from "./account.ts";
import { environmentCommands } from "./environments.ts";
import { insideCommands, insideGroups } from "./inside.ts";
import { plannedCommands } from "./planned.ts";
import { projectCommands, projectGroups } from "./project.ts";
import { snapshotCommands, snapshotGroups } from "./snapshots.ts";

export const VERSION = "0.1.0";

/**
 * The commands of every build, the environment's slim one included (next.md section 16). A new command is
 * one more entry here; a `planned` one is replaced by its real command in place. What only the full build
 * has (server, gateway, provider, airgap) is in full.ts.
 */
export const commonCommands: Command[] = [...environmentCommands, ...snapshotCommands, ...accountCommands, ...projectCommands, ...insideCommands, ...plannedCommands];

export const commonGroups: Record<string, string> = {
  port: "preview URLs and forwarded ports",
  network: "environment networks across providers",
  share: "who else may use an environment",
  budget: "monthly budgets",
  ...snapshotGroups,
  ...accountGroups,
  ...projectGroups,
  ...insideGroups,
  environment: "the environment's own commands",
};

/** The slim build that ships in the environment bundle: the same tree without server, gateway, provider and airgap. */
export const environmentTree: Tree = { commands: commonCommands, groups: commonGroups, version: VERSION, variant: "environment" };
