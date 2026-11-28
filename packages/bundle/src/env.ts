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

/** `${NAME}` from `vars`; unknown names expand to "". */
export function substitute(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => vars[name] ?? "");
}
