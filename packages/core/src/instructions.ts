import type { Policy } from "@hangar/protocol";

/** The heading of Hangar's region in every agent's instructions file. */
export const INSTRUCTIONS_TITLE = "# Environment instructions (from Hangar)";

/** The operator block Hangar ships when policy configures Artifactory and sets no `instructions` of its own. */
export const DEFAULT_OPERATOR_INSTRUCTIONS = `This environment has no internet access. Packages come only from Artifactory ({{artifactory.url}}).

- Python packages come from \`{{artifactory.pypi.default}}\`, npm packages from \`{{artifactory.npm.default}}\` and container images from \`{{artifactory.docker.default}}\`. pip, uv, npm and docker are already set up for them.
- If a package manager can't reach an index, or you installed a tool after the environment started, run \`hangar package setup <ecosystem>\` (or \`hangar package setup all\`) first. \`hangar package doctor\` shows what is set up.
- If a package or version isn't in the default repository, call \`artifactory.find_package\` (or run \`hangar package find <ecosystem> <name> [version]\`) before concluding it doesn't exist. It searches every repository of that type; install from the repository it reports, using the command it gives.
- Only report a package as unavailable when find_package found it nowhere.
- OS packages: {{osPackages}}.`;

/** Placeholders bootstrap fills from the environment's real configuration. */
export const PLACEHOLDERS = [
  "artifactory.url",
  "artifactory.pypi.default",
  "artifactory.npm.default",
  "artifactory.docker.default",
  "artifactory.apt.default",
  "artifactory.rpm.default",
  "artifactory.maven.default",
  "artifactory.go.default",
  "network.profile",
  "forges",
  "osPackages",
  "workspace",
] as const;

const HEADINGS: Record<string, string> = {
  defaults: "From the template",
  template: "From the template",
  repo: "From the repository",
  user: "Your own instructions",
};

export function operatorInstructions(policy: Policy): string | undefined {
  return policy.instructions?.trim() || (policy.artifactory ? DEFAULT_OPERATOR_INSTRUCTIONS : undefined);
}

/**
 * The operator's block first (layers cannot remove it), then each layer's text in resolution order,
 * each under a heading. `layers` is what resolution produced: `{ "1-template": "…", "3-user": "…" }`.
 */
export function joinInstructions(operator: string | undefined, layers: string | Record<string, string> | undefined): string | undefined {
  const entries = typeof layers === "string" ? [["1-template", layers] as const] : Object.entries(layers ?? {});
  const sections: { heading: string; text: string }[] = [];
  if (operator?.trim()) sections.push({ heading: "From your operator", text: operator.trim() });
  for (const [key, text] of entries) {
    if (!text.trim()) continue;
    const heading = HEADINGS[key.split("-")[1] ?? ""] ?? HEADINGS.template!;
    const last = sections.at(-1);
    if (last?.heading === heading) last.text = `${last.text}\n\n${text.trim()}`;
    else sections.push({ heading, text: text.trim() });
  }
  return sections.length ? sections.map((section) => `## ${section.heading}\n\n${section.text}`).join("\n\n") : undefined;
}

/** `{{name}}` → its value; unknown names stay as written so a typo is visible. */
export function fillPlaceholders(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, name: string) => values[name] ?? match);
}
