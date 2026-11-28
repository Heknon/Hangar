import type { PackageOverrides, Policy, ResolvedSpec } from "@hangar/protocol";

const LAYER_KEYS: Record<string, string> = {
  "From the template": "1-template",
  "From the repository": "2-repo",
  "Your own instructions": "3-user",
};

const HEADINGS = /^## (From your operator|From the template|From the repository|Your own instructions)$/m;

/** The joined instructions back to their layers, without the operator's block (policy adds the current one). */
function instructionLayers(text: string | Record<string, string> | undefined): Record<string, string> | undefined {
  if (typeof text !== "string") return text;
  // split with a capture group: [before, heading, body, heading, body, …]
  const parts = text.split(HEADINGS);
  const layers: Record<string, string> = {};
  const add = (key: string, body: string | undefined) => {
    if (body?.trim()) layers[key] = layers[key] ? `${layers[key]}\n\n${body.trim()}` : body.trim();
  };
  add("1-template", parts[0]);
  for (let i = 1; i < parts.length; i += 2) {
    const key = LAYER_KEYS[parts[i]!];
    if (key) add(key, parts[i + 1]);
  }
  return Object.keys(layers).length ? layers : undefined;
}

/** Ecosystems whose default differs from policy's were a layer's choice: keep them as package overrides. */
function packageOverrides(spec: ResolvedSpec, policy: Policy): PackageOverrides | undefined {
  const stamped = spec.customizations.hangar.operator?.artifactory?.ecosystems ?? {};
  const current = policy.artifactory?.ecosystems ?? {};
  const out: Record<string, { default: unknown }> = {};
  for (const [ecosystem, value] of Object.entries(stamped)) {
    const base = current[ecosystem as keyof typeof current];
    if (value && JSON.stringify(value.default) !== JSON.stringify(base?.default)) out[ecosystem] = { default: value.default };
  }
  return Object.keys(out).length ? (out as PackageOverrides) : undefined;
}

/**
 * A stored resolved spec as input to policy again: what policy stamped in (the operator section and its
 * instructions block) comes out, so recreating applies today's policy rather than the old one twice.
 */
export function unstamp(spec: ResolvedSpec, policy: Policy): ResolvedSpec {
  const { operator: _operator, instructions, packages: _packages, ...hangar } = spec.customizations.hangar;
  const packages = packageOverrides(spec, policy);
  const layers = instructionLayers(instructions);
  return {
    ...spec,
    customizations: { ...spec.customizations, hangar: { ...hangar, ...(packages ? { packages } : {}), ...(layers ? { instructions: layers } : {}) } },
  };
}
