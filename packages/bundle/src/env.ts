import type { Spec } from "@hangar/protocol";
import { expandSecrets } from "@hangar/core";
import type { UserInfo } from "./user.ts";

type EnvMap = Record<string, string | null> | undefined;

/** containerEnv, then remoteEnv, then customizations.hangar.env; `${secret:x}` expanded, null removes a key. */
export function userEnv(
  base: NodeJS.ProcessEnv,
  spec: Spec,
  secrets: Record<string, string>,
  user: UserInfo,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  Object.assign(env, { HOME: user.home, USER: user.name, LOGNAME: user.name, SHELL: user.shell });
  const layers: EnvMap[] = [spec.containerEnv, spec.remoteEnv, spec.customizations?.hangar?.env];
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer ?? {})) {
      if (value === null) delete env[key];
      else env[key] = expandSecrets(value, secrets);
    }
  }
  return env;
}

/** Agent shims first, the image's PATH next, then the bundled tools (gh, glab) and node, so the image's own win. */
export function withBundlePath(
  env: Record<string, string>,
  paths: { agentsBin: string; nodeBin: string; toolsBin?: string },
  agents: boolean,
  tools = false,
): Record<string, string> {
  const parts = (env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin").split(":").filter(Boolean);
  const head = agents ? [paths.agentsBin] : [];
  const tail = [...(tools && paths.toolsBin ? [paths.toolsBin] : []), paths.nodeBin];
  const rest = parts.filter((part) => part !== paths.agentsBin && !tail.includes(part));
  return { ...env, PATH: [...head, ...rest, ...tail].join(":") };
}

/** `${NAME}` from `vars`; unknown names expand to "". */
export function substitute(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => vars[name] ?? "");
}
