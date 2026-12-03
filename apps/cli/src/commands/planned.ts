import { planned, type Command } from "../registry.ts";
import { runCommand } from "./run.ts";
import { forkCommandEntry } from "./snapshots.ts";
import { shareCommands } from "./sharing.ts";
import { shellCommand } from "./shell.ts";
import { sshCommand } from "./ssh.ts";
import { moveCommandEntry, networkCommands } from "./networks.ts";
import { storageCommand } from "./storage.ts";
import { bucketCommands } from "./buckets.ts";
import { portCommands } from "./ports.ts";
import { costCommands } from "./cost.ts";

/**
 * Section 2 commands whose backend does not exist yet. Each is one line: the phase that builds the backend
 * replaces its line with the real command. Typing one says it is not available yet and exits 1; help leaves
 * them out, and typo suggestions never point at them, so no one is sent to a command that only fails.
 */
export const plannedCommands: Command[] = [
  planned(["logs"], "Environments", "2b", "bootstrap and runtime logs"),
  forkCommandEntry,
  moveCommandEntry,

  // The control runtime's commands (phase 2b).
  shellCommand,
  runCommand,
  sshCommand,

  // Ports and previews (phase 2e).
  ...portCommands,

  // Environment networks (phase 4b).
  ...networkCommands,

  // Sharing (phase 4).
  ...shareCommands,

  // Cost and budgets (phase 7); storage and buckets (phase 6a).
  ...costCommands,
  storageCommand,
  ...bucketCommands,
];
