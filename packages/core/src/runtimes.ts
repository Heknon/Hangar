import { parseRuntimeRef, type RuntimeRequest } from "@hangar/protocol";

/** The control runtime: in every environment, first, whatever the spec asks for (shell, run and tcp). */
export const CONTROL_RUNTIME = "control";

/** What runs besides control when no layer of the spec names runtimes. */
export const DEFAULT_RUNTIMES: readonly string[] = ["agents"];

/**
 * The runtimes an environment runs for `runtimes` (the resolved spec's `customizations.hangar.runtimes`): control
 * first, then the spec's in order, or the default set when the spec names none. An empty list is control alone.
 * A name given twice keeps its last version range.
 */
export function chosenRuntimes(runtimes: readonly (string | RuntimeRequest)[] | undefined): RuntimeRequest[] {
  const byName = new Map<string, RuntimeRequest>([[CONTROL_RUNTIME, { name: CONTROL_RUNTIME }]]);
  for (const ref of runtimes ?? DEFAULT_RUNTIMES) {
    const runtime = parseRuntimeRef(ref);
    byName.set(runtime.name, runtime);
  }
  return [...byName.values()];
}
