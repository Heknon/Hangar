import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Template } from "@hangar/protocol";
import { parseSpecText } from "@hangar/core";

/**
 * `<dir>/<name>.jsonc` files are devcontainer partials. A leading `// description` comment line
 * becomes the template's description.
 */
export function loadTemplates(dir: string | undefined): Map<string, Template> {
  const out = new Map<string, Template>();
  if (!dir || !existsSync(dir)) return out;
  for (const file of readdirSync(dir).sort()) {
    const match = /^(.+)\.jsonc?$/.exec(file);
    if (!match) continue;
    const text = readFileSync(join(dir, file), "utf8");
    const description = /^\s*\/\/\s*(.+)/.exec(text)?.[1]?.trim();
    out.set(match[1]!, { name: match[1]!, ...(description ? { description } : {}), spec: parseSpecText(text, file) });
  }
  return out;
}
