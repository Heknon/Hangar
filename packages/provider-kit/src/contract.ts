import { HangarError, type Capabilities, type EnvironmentContext, type Placement, type Spec } from "@hangar/protocol";
import { unmetFields } from "@hangar/core";

/**
 * Refuse, before anything is created, a spec this provider cannot meet as its capabilities describe it:
 * `unsupported_field` naming the first such field and why. A provider may do less, never differently.
 */
export function refuseUnmet(spec: Spec, capabilities: Capabilities): void {
  const [first, ...rest] = unmetFields(spec, capabilities);
  if (!first) return;
  const more = rest.length ? ` (and ${rest.length} more: ${rest.map((u) => u.field).join(", ")})` : "";
  throw new HangarError("unsupported_field", `${first.reason}${more}`, { path: first.field });
}

/** What inputs.json tells the environment about itself: the broker's context, and the region the provider picked. */
export function inputsContext(context: EnvironmentContext | undefined, placement: Placement | undefined): { name?: string; url?: string; region?: string } | undefined {
  const out = { ...(context?.name ? { name: context.name } : {}), ...(context?.url ? { url: context.url } : {}), ...(placement?.region ? { region: placement.region } : {}) };
  return Object.keys(out).length ? out : undefined;
}
