import type { LifecycleCommand } from "@hangar/protocol";

/**
 * Lifecycle hooks as argv lists. Object form runs sequentially in key order (numeric-aware), not in
 * parallel as the devcontainer spec says, so a template's hook finishes before the repo's.
 */
export function hookCommands(hook: LifecycleCommand | undefined): string[][] {
  if (hook === undefined) return [];
  if (typeof hook === "string") return hook.trim() ? [["/bin/sh", "-c", hook]] : [];
  if (Array.isArray(hook)) return [hook];
  return Object.keys(hook)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .flatMap((key) => hookCommands(hook[key]));
}
