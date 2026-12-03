import { OPTIONAL_FIELDS, PORTABLE_REGION, REQUIRED_FIELDS, type Arch, type Capabilities, type Capacity, type Placement, type Spec, type UnmetField } from "@hangar/protocol";
import { chosenRuntimes } from "./runtimes.ts";
import { parseSize } from "./util.ts";

const KNOWN_FIELDS: ReadonlySet<string> = new Set([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);
/** The optional field the broker meets itself, never asking the provider. */
const HANGAR_FIELDS = "forwardPorts";

/** Whether a region is the portable form (`eu`, `eu-de`), which every provider maps to its own locations. */
export const isPortableRegion = (region: string) => PORTABLE_REGION.test(region);

/**
 * The provider region that meets `requested`: the same name, or for a portable region one inside it
 * (`eu` is met by `eu-de`). The first such region in the provider's own order.
 */
export function pickRegion(requested: string, regions: readonly string[]): string | undefined {
  if (regions.includes(requested)) return requested;
  if (!isPortableRegion(requested)) return undefined;
  return regions.find((region) => region.startsWith(`${requested}-`));
}

type Hangar = { arch?: Arch | undefined; capacity?: Capacity | undefined; region?: string | undefined };
const hangarOf = (spec: Spec): Hangar => (spec.customizations?.hangar ?? {}) as Hangar;

/**
 * Everything in `spec` the provider cannot meet, from its capabilities alone, each with the reason: top-level
 * fields it does not support, sizes beyond its largest, an architecture, capacity or region it cannot give.
 * A provider may do less than a spec asks only by refusing it, never by quietly giving less.
 */
export function unmetFields(spec: Spec, capabilities: Capabilities, name = capabilities.provider.name, options: UnmetOptions = {}): UnmetField[] {
  const out: UnmetField[] = [];
  // The broker passes the name the caller chose the provider by (`local`), not its kind (`memory`).
  const provider = name;
  // The devcontainer fields Hangar knows; anything else is passed through for the provider to use or refuse at create.
  for (const field of Object.keys(spec)) {
    if (!KNOWN_FIELDS.has(field) || (spec as Record<string, unknown>)[field] === undefined) continue;
    // Hangar meets forwardPorts itself, on every provider: the ports become previews through the gateway.
    if (field === HANGAR_FIELDS) continue;
    if (!capabilities.supportedFields.includes(field)) out.push({ field, reason: `the ${provider} provider does not support ${field}` });
  }
  const size = spec.hostRequirements ?? {};
  const max = capabilities.maxResources;
  if (size.cpus !== undefined && max.cpus !== undefined && size.cpus > max.cpus) out.push({ field: "hostRequirements.cpus", reason: `the ${provider} provider gives at most ${max.cpus} CPUs` });
  for (const key of ["memory", "storage"] as const) {
    const wanted = size[key];
    const limit = max[key];
    if (wanted !== undefined && limit !== undefined && parseSize(wanted) > parseSize(limit)) out.push({ field: `hostRequirements.${key}`, reason: `the ${provider} provider gives at most ${limit} of ${key === "storage" ? "disk" : key}` });
  }
  if (size.gpu === true && !max.gpu) out.push({ field: "hostRequirements.gpu", reason: `the ${provider} provider has no GPUs` });

  const { arch, capacity, region } = hangarOf(spec);
  const placement = capabilities.placement;
  if (arch && !placement.arch.includes(arch)) {
    out.push({ field: "customizations.hangar.arch", reason: placement.arch.length ? `the ${provider} provider runs ${placement.arch.join(" and ")}, not ${arch}` : `the ${provider} provider cannot promise an architecture` });
  }
  if (capacity === "spot" && !placement.capacity.includes("spot")) out.push({ field: "customizations.hangar.capacity", reason: `the ${provider} provider has no spot capacity` });
  if (capacity === "on-demand" && !placement.capacity.includes("on-demand")) out.push({ field: "customizations.hangar.capacity", reason: `the ${provider} provider has only spot capacity` });
  if (region && !pickRegion(region, placement.regions)) {
    out.push({ field: "customizations.hangar.region", reason: placement.regions.length ? `the ${provider} provider places environments in ${placement.regions.join(", ")}, not ${region}` : `the ${provider} provider has no region to offer` });
  }
  if (capabilities.root === false && options.rootRuntimes?.length) {
    const runtimes = (spec.customizations?.hangar as { runtimes?: string[] } | undefined)?.runtimes;
    for (const runtime of chosenRuntimes(runtimes)) {
      if (options.rootRuntimes.includes(runtime.name)) {
        out.push({ field: "customizations.hangar.runtimes", reason: `the ${runtime.name} runtime needs root, and the ${provider} provider runs environments as a non-root user` });
      }
    }
  }
  return out;
}

export interface UnmetOptions {
  /** Runtimes that start only as root (the broker's runtimes marked `root`): unmet where the entrypoint is not root. */
  rootRuntimes?: readonly string[];
}

/** Where the provider places an environment for `spec`, assuming `unmetFields` found nothing. */
export function placementFor(spec: Spec, capabilities: Capabilities): Placement {
  const { arch, capacity, region } = hangarOf(spec);
  const { placement } = capabilities;
  const picked = region ? pickRegion(region, placement.regions) : placement.regions[0];
  const ran = arch ?? (placement.arch.length === 1 ? placement.arch[0] : undefined);
  const bought: Capacity | undefined =
    capacity === "spot-with-fallback" ? (placement.capacity.includes("spot") ? "spot" : "on-demand") : (capacity ?? (placement.capacity.includes("on-demand") ? "on-demand" : placement.capacity[0]));
  return { ...(picked ? { region: picked } : {}), ...(ran ? { arch: ran } : {}), ...(bought ? { capacity: bought } : {}) };
}
