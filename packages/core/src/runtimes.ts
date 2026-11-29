import { parseRuntimeRef, type RuntimeRequest } from "@hangar/protocol";

/** The control runtime: in every environment, first, whatever the spec asks for (shell, run and tcp). */
export const CONTROL_RUNTIME = "control";

/** What runs besides control when no layer of the spec names runtimes. */
export const DEFAULT_RUNTIMES: readonly string[] = ["agents"];

/**
 * The runtimes an environment runs for `runtimes` (the resolved spec's `customizations.hangar.runtimes`): control
 * first, then the spec's in order, or `defaults` when the spec names none. An empty list is control alone. A name
 * given twice (a template's and a repo's) must meet both ranges: they are joined (`>=0.1 >=0.2`).
 */
export function chosenRuntimes(runtimes: readonly (string | RuntimeRequest)[] | undefined, defaults: readonly string[] = DEFAULT_RUNTIMES): RuntimeRequest[] {
  const byName = new Map<string, RuntimeRequest>([[CONTROL_RUNTIME, { name: CONTROL_RUNTIME }]]);
  for (const ref of runtimes ?? defaults) {
    const runtime = parseRuntimeRef(ref);
    const ranges = [...new Set([byName.get(runtime.name)?.version, runtime.version].filter((range): range is string => !!range && range !== "*"))];
    byName.set(runtime.name, { name: runtime.name, ...(ranges.length ? { version: ranges.join(" ") } : {}) });
  }
  return [...byName.values()];
}
