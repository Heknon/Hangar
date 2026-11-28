import { readFileSync } from "node:fs";
import type { ComponentName, HangarCustomizations } from "@hangar/protocol";

/** The command that shows a component is in the image. */
export const COMPONENT_COMMANDS: Record<ComponentName, string> = {
  node: "node",
  t3: "t3",
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  python: "python3",
  uv: "uv",
};

export const AGENT_COMPONENTS = ["claude-code", "codex", "opencode"] as const satisfies readonly ComponentName[];

/**
 * What an environment needs from its image or the bundle: node (init runs on it), python and uv always,
 * the agents the spec names (all when it names none), and t3 when t3-server runs. With `runtimes`
 * unknown (a pod template that serves any request) t3 counts.
 */
export function neededComponents(hangar: Pick<HangarCustomizations, "agents">, runtimes?: readonly string[]): ComponentName[] {
  const agents = hangar.agents ? AGENT_COMPONENTS.filter((agent) => hangar.agents!.includes(agent)) : AGENT_COMPONENTS;
  return ["node", ...(runtimes === undefined || runtimes.includes("t3-server") ? (["t3"] as const) : []), ...agents, "python", "uv"];
}

/**
 * components.sh: POSIX sh, run as `sh -c "$script" hangar-components <command> …` in Kubernetes init
 * containers and from the bundle as lib/components.sh (hangar-init, bootstrap), so every place decides alike.
 */
let script: string | undefined;
export const componentsScript = () => (script ??= readFileSync(new URL("./components.sh", import.meta.url), "utf8"));
