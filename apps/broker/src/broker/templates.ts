import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Template } from "@hangar/protocol";
import { parseSpecText } from "@hangar/core";

/** A shared (operator) template; `source` is the file text when it came from disk. */
export type SharedTemplate = Template & { source?: string };

/**
 * `<dir>/<name>.jsonc` files are devcontainer partials. A leading `// description` comment line
 * becomes the template's description.
 */
export function loadTemplates(dir: string | undefined): Map<string, SharedTemplate> {
  const out = new Map<string, SharedTemplate>();
  if (!dir || !existsSync(dir)) return out;
  for (const file of readdirSync(dir).sort()) {
    const match = /^(.+)\.jsonc?$/.exec(file);
    if (!match) continue;
    const text = readFileSync(join(dir, file), "utf8");
    const description = /^\s*\/\/\s*(.+)/.exec(text)?.[1]?.trim();
    out.set(match[1]!, { name: match[1]!, ...(description ? { description } : {}), spec: parseSpecText(text, file), source: text });
  }
  return out;
}
