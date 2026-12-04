import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fullTree } from "../../cli/src/commands/full.ts";
import { SECTIONS, type Command, type Tree } from "../../cli/src/registry.ts";

/**
 * docs/reference/cli.md, written from the CLI's own command definitions (apps/cli/src/registry.ts and the
 * lists in commands/): every command of the full build, in `hangar help`'s sections and order, with its usage
 * text exactly as `hangar <command> --help` prints it. `bun run generate` writes it; a test fails when the
 * committed file differs, so the reference cannot fall behind the CLI.
 *
 *   bun apps/site/src/cli-reference.ts [--check]
 */
export const CLI_REFERENCE_PATH = join(import.meta.dirname, "..", "..", "..", "docs", "reference", "cli.md");

const fence = (text: string) => `\`\`\`text\n${text.replace(/\n+$/, "")}\n\`\`\``;

export function cliReference(tree: Tree = fullTree): string {
  const shown = tree.commands.filter((c) => !c.hidden && !c.planned);
  const planned = tree.commands.filter((c) => c.planned);
  const out: string[] = [
    "# CLI reference",
    "",
    "<!-- Generated from the CLI's command definitions (apps/cli/src/registry.ts) by `bun run generate`. Do not edit: change the command instead. -->",
    "",
    `Every command of the \`hangar\` binary (version ${tree.version}), in the order \`hangar help\` lists them. Each`,
    "block is what `hangar <command> --help` prints. Every command takes `--json`, which prints the API's own",
    "object and nothing else on stdout.",
    "",
    "Exit codes: 0 success, 1 failure, 2 usage error, 3 not found, 4 not allowed (permission, policy or plan), 5",
    "the broker or a provider cannot be reached. `hangar run` exits with its command's own code.",
    "",
  ];
  for (const section of SECTIONS) {
    const commands = shown.filter((c) => c.section === section);
    if (!commands.length) continue;
    out.push(`## ${section}`, "");
    if (section === "Inside an environment") out.push("These are listed by `hangar help` only inside an environment, and run anywhere.", "");
    for (const command of commands) out.push(...entry(command, tree));
  }
  if (planned.length) {
    out.push("## Designed, not built yet", "", "Typing one of these says it is not available yet and exits 1.", "");
    out.push("| Command | What it will do |", "| --- | --- |");
    for (const c of planned) out.push(`| \`hangar ${c.path.join(" ")}\` | ${c.planned!.what} (phase ${c.planned!.phase}) |`);
    out.push("");
  }
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

function entry(command: Command, tree: Tree): string[] {
  const name = `hangar ${command.path.join(" ")}`;
  const group = command.path.length > 1 ? tree.groups[command.path[0]!] : undefined;
  // The summary, unless the usage text opens with the same words.
  const said = command.usage.toLowerCase().replace(/\s+/g, " ").includes(command.summary.toLowerCase());
  const lines = [said ? "" : `${command.summary[0]!.toUpperCase()}${command.summary.slice(1)}.`, group ? `Part of \`hangar ${command.path[0]}\`: ${group}.` : ""].filter(Boolean);
  return [`### ${name}`, "", ...(lines.length ? [lines.join(" "), ""] : []), fence(command.usage), ""];
}

if (import.meta.main) {
  const text = cliReference();
  if (process.argv.includes("--check")) {
    const current = readFileSync(CLI_REFERENCE_PATH, "utf8");
    if (current !== text) {
      console.error("docs/reference/cli.md is stale: run bun run generate");
      process.exit(1);
    }
  } else writeFileSync(CLI_REFERENCE_PATH, text);
}
