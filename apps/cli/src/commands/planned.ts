import { planned, type Command } from "../registry.ts";

/**
 * Section 2 commands whose backend does not exist yet. Each is one line: the phase that builds the backend
 * replaces its line with the real command. Typing one says it is not available yet and exits 1; help leaves
 * them out, and typo suggestions never point at them, so no one is sent to a command that only fails.
 */
export const plannedCommands: Command[] = [
  planned(["logs"], "Environments", "2b", "bootstrap and runtime logs"),
  planned(["fork"], "Environments", "3", "forking an environment"),
  planned(["move"], "Environments", "4b", "moving an environment to another provider"),

  // Phase 2b replaces these three with the control runtime's commands.
  planned(["shell"], "Work inside", "2b", "an interactive shell"),
  planned(["run"], "Work inside", "2b", "running one command"),
  planned(["ssh"], "Work inside", "2b", "SSH through the gateway"),

  planned(["port", "preview"], "Ports", "2b", "preview URLs"),
  planned(["port", "forward"], "Ports", "2b", "port forwarding"),
  planned(["port", "list"], "Ports", "2b", "ports"),
  planned(["port", "close"], "Ports", "2b", "ports"),

  planned(["network", "create"], "Networks", "4b", "environment networks"),
  planned(["network", "list"], "Networks", "4b", "environment networks"),
  planned(["network", "delete"], "Networks", "4b", "environment networks"),
  planned(["network", "add"], "Networks", "4b", "environment networks"),
  planned(["network", "remove"], "Networks", "4b", "environment networks"),
  planned(["network", "expose"], "Networks", "4b", "environment networks"),
  planned(["network", "unexpose"], "Networks", "4b", "environment networks"),
  planned(["network", "status"], "Networks", "4b", "environment networks"),

  planned(["snapshot", "save"], "Snapshots", "3", "named snapshots"),
  planned(["snapshot", "restore"], "Snapshots", "3", "named snapshots"),
  planned(["snapshot", "delete"], "Snapshots", "3", "named snapshots"),

  planned(["share", "add"], "Sharing", "4", "sharing"),
  planned(["share", "list"], "Sharing", "4", "sharing"),
  planned(["share", "remove"], "Sharing", "4", "sharing"),

  planned(["cost"], "Cost and storage", "7", "cost"),
  planned(["storage"], "Cost and storage", "6a", "storage usage"),
  planned(["budget", "list"], "Cost and storage", "7", "budgets"),
  planned(["budget", "set"], "Cost and storage", "7", "budgets"),
];
