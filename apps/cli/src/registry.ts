import { HangarError } from "@hangar/protocol";
import { UsageError, type Ctx } from "./io.ts";

/**
 * The command tree (next.md section 2). Every command is one `Command` value; a tree is a list of them, and
 * `hangar help` is drawn from that list alone. To add a command, write it in a file of its own under
 * commands/, export a `Command`, and add it to the list in commands/index.ts (or, for what the slim
 * environment build leaves out, commands/server.ts). A command that is designed but has no backend yet is a
 * `planned(...)` entry: replacing that one line with the real command is the whole change.
 *
 * Shape rules the registry enforces (registry.test.ts checks them for every command):
 * - the environment's verbs are top level (`new`, `pause`); everything else is a group, a noun followed by
 *   a verb (`snapshot save`), and a group never acts without its verb;
 * - whole words only, in lower case;
 * - every summary fits `hangar help` at 80 columns, and so does every usage text.
 */

/** The sections of `hangar help`, in the order section 2 gives them. */
export const SECTIONS = [
  "Environments",
  "Work inside",
  "Ports",
  "Networks",
  "Snapshots",
  "Sharing",
  "Cost and storage",
  "Account",
  "Project",
  "Administration",
  "Inside an environment",
] as const;
export type Section = (typeof SECTIONS)[number];

export interface Command {
  /** The words after `hangar`: `["new"]`, or a group and its verb, `["snapshot", "save"]`. */
  path: readonly string[];
  /** What `hangar help` shows after the command: its arguments, as in the usage line (`<env> <label>`). */
  args?: string;
  /** One line, lower case, no full stop. */
  summary: string;
  section: Section;
  /** The command's own help: a usage line, a blank line, what it does, its options. Ends with a newline. */
  usage: string;
  /** Left out of help (the container entrypoint, `ssh --stdio`); still runs. */
  hidden?: boolean;
  /** Listed only inside an environment; still runs anywhere. */
  inside?: boolean;
  /** Designed, with no backend yet: typing it says so and exits 1. Never listed, never suggested. */
  planned?: { phase: string; what: string };
  run(argv: string[], ctx: Ctx): Promise<number>;
}

/** A designed command with no backend yet. */
export function planned(path: readonly string[], section: Section, phase: string, what: string): Command {
  return {
    path,
    section,
    summary: what,
    usage: `usage: hangar ${path.join(" ")}\n\nNot available yet (phase ${phase}: ${what}).\n`,
    planned: { phase, what },
    run: async () => {
      throw new NotAvailable(`hangar ${path.join(" ")} is not available yet (phase ${phase}: ${what})`);
    },
  };
}

/** A command that is designed but not built yet. */
export class NotAvailable extends Error {
  override name = "NotAvailable";
}

/**
 * Exit codes (section 2): 0 success, 1 failure, 2 usage, 3 not found, 4 permission or plan, 5 provider or
 * broker unavailable. `hangar run` exits with its command's own code, which its `run` returns.
 */
export const EXIT = { ok: 0, failure: 1, usage: 2, notFound: 3, denied: 4, unavailable: 5 } as const;

export function exitCode(error: unknown): number {
  if (error instanceof UsageError) return EXIT.usage;
  if (!(error instanceof HangarError)) return EXIT.failure;
  switch (error.code) {
    case "not_found":
      return EXIT.notFound;
    case "unauthorized":
    case "forbidden":
    case "policy_denied":
    case "quota_exceeded":
      return EXIT.denied;
    case "backend_unavailable":
      return EXIT.unavailable;
    default:
      return EXIT.failure;
  }
}

/** Words people type for a command that has another name (section 16's renames, and common habits). */
const SYNONYMS: Record<string, string> = {
  create: "new",
  start: "resume",
  stop: "pause",
  connect: "open",
  events: "status --watch",
  rm: "delete",
  remove: "delete",
  ls: "list",
  sh: "shell",
  exec: "run",
  pkg: "package",
  packages: "package",
  mirror: "airgap mirror",
  import: "airgap import",
  templates: "template list",
  hello: "whoami",
  snapshots: "snapshot list",
  credentials: "credential list",
  overrides: "override show",
};

/** Damerau-Levenshtein distance (with adjacent transpositions), for "did you mean". */
export function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** The closest of `candidates` to `word`, when it is close enough to be a typo. */
export function closest(word: string, candidates: readonly string[]): string | undefined {
  let best: { word: string; d: number } | undefined;
  for (const candidate of candidates) {
    const d = distance(word, candidate);
    if (!best || d < best.d) best = { word: candidate, d };
  }
  const allowed = word.length <= 3 ? 1 : word.length <= 6 ? 2 : 3;
  if (best && best.d <= allowed) return best.word;
  return candidates.find((candidate) => candidate.startsWith(word) && word.length >= 3);
}

export interface Tree {
  commands: readonly Command[];
  /** Each group's one-line summary for `hangar help`, by noun. */
  groups: Readonly<Record<string, string>>;
  /** What `hangar version` prints after `hangar`. */
  version: string;
  /** The tree's name in help: the slim environment build says so. */
  variant: "full" | "environment";
}

const runnable = (tree: Tree, ctx: Ctx) => tree.commands.filter((c) => !c.planned && !c.hidden && (!c.inside || insideEnvironment(ctx)));

/** Inside an environment: the contract's variables are set (next.md section 19). */
export function insideEnvironment(ctx: Ctx): boolean {
  return !!ctx.env.HANGAR_ENV_ID;
}

/** The commands of a group, in the order they were registered. */
export const groupVerbs = (tree: Tree, noun: string) => tree.commands.filter((c) => c.path.length === 2 && c.path[0] === noun);

export function find(tree: Tree, words: readonly string[]): { command: Command; rest: string[] } | { group: string; verb: string | undefined } | undefined {
  const [first, second] = words;
  if (!first) return undefined;
  const top = tree.commands.find((c) => c.path.length === 1 && c.path[0] === first);
  if (top) return { command: top, rest: words.slice(1) };
  const verbs = groupVerbs(tree, first);
  if (!verbs.length) return undefined;
  const command = second === undefined ? undefined : verbs.find((c) => c.path[1] === second);
  if (command) return { command, rest: words.slice(2) };
  return { group: first, verb: second };
}

/** `Did you mean "hangar snapshot"?` for an unknown first word, from what this tree lists. */
/** What can be suggested: every command this build runs, inside-only ones too (they run anywhere). */
const suggestible = (tree: Tree) => tree.commands.filter((c) => !c.planned && !c.hidden);

export function suggestTop(tree: Tree, ctx: Ctx, word: string): string | undefined {
  void ctx;
  const names = [...new Set(suggestible(tree).map((c) => c.path[0]!))];
  const synonym = SYNONYMS[word];
  if (synonym && names.includes(synonym.split(" ")[0]!)) return synonym;
  return closest(word, names);
}

/** Verbs people type for a group's verb of another name, in the order they are tried. */
const VERB_SYNONYMS: Record<string, string[]> = {
  rm: ["remove", "delete", "revoke"],
  del: ["delete", "remove", "revoke"],
  ls: ["list"],
  add: ["create", "set", "request"],
  get: ["show"],
  new: ["create"],
  unset: ["delete", "clear"],
};

export function suggestVerb(tree: Tree, ctx: Ctx, noun: string, word: string): string | undefined {
  void ctx;
  const verbs = suggestible(tree).filter((c) => c.path.length === 2 && c.path[0] === noun).map((c) => c.path[1]!);
  const synonym = [SYNONYMS[word], ...(VERB_SYNONYMS[word] ?? [])].find((s) => s && verbs.includes(s));
  if (synonym) return synonym;
  return closest(word, verbs);
}

/** Help lines are cut at this width: `hangar help` must read in an 80-column terminal. */
export const WIDTH = 80;
const NAME_WIDTH = 28;

/** Wrap `text` to `width`, continuing lines with `indent` spaces. */
export function wrap(text: string, width: number, indent: number): string[] {
  const lead = /^ */.exec(text)![0];
  const words = text.slice(lead.length).split(/ +/).filter(Boolean);
  const lines: string[] = [];
  let line = lead;
  for (const word of words) {
    if (line.trim() && line.length + 1 + word.length > width) {
      lines.push(line);
      line = " ".repeat(indent) + word;
    } else line = line.trim() ? `${line} ${word}` : `${line}${word}`;
  }
  if (line.trim()) lines.push(line);
  return lines;
}

/** `  name          summary`, the summary wrapped in its column; a name too long for its column gets a line of its own. */
function entry(name: string, summary: string): string {
  const head = `  ${name}`;
  const indent = " ".repeat(NAME_WIDTH);
  const lines = wrap(summary, WIDTH - NAME_WIDTH, 0);
  if (head.length + 2 > NAME_WIDTH) return [head, ...lines.map((line) => indent + line)].join("\n");
  return [head.padEnd(NAME_WIDTH) + lines[0], ...lines.slice(1).map((line) => indent + line)].join("\n");
}

/**
 * `hangar help`: the sections of section 2, in order, each with what this build can run. A group with one
 * listed verb shows it (`server start`); a group with several shows the group's summary and its verbs.
 */
export function renderHelp(tree: Tree, ctx: Ctx): string {
  const groupSummaries = tree.groups;
  const listed = runnable(tree, ctx);
  const inside = insideEnvironment(ctx);
  const out: string[] = ["usage: hangar <command> [options]", ""];
  if (tree.variant === "environment") out.push("The environment build of hangar: no server, gateway, provider or airgap.", "");
  for (const section of SECTIONS) {
    const commands = listed.filter((c) => c.section === section);
    if (!commands.length) continue;
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const command of commands) {
      const noun = command.path[0]!;
      if (command.path.length === 1) {
        lines.push(entry(`${noun}${command.args ? ` ${command.args}` : ""}`, command.summary));
        continue;
      }
      if (seen.has(noun)) continue;
      seen.add(noun);
      const verbs = commands.filter((c) => c.path.length === 2 && c.path[0] === noun);
      if (verbs.length === 1) lines.push(entry(`${noun} ${verbs[0]!.path[1]}${verbs[0]!.args ? ` ${verbs[0]!.args}` : ""}`, verbs[0]!.summary));
      else lines.push(entry(`${noun} <verb>`, `${groupSummaries[noun] ?? noun}: ${verbs.map((v) => v.path[1]).join(", ")}`));
    }
    out.push(section, ...lines, "");
  }
  out.push(
    ...wrap(`<env> is a name, owner/name or an envId${inside ? "; here it defaults to this environment" : ", and inside an environment defaults to it"}. Without one, a terminal offers a list.`, WIDTH, 0),
    "",
    "Options for every command:",
    entry("--json", "print the API's own object, for scripts"),
    entry("--instance <name>", "use this Hangar instance (default: the current one)"),
    entry("-h, --help", "help for a command, as does hangar help <command>"),
    "",
    "Exit codes: 0 done, 1 failed, 2 usage, 3 not found, 4 denied, 5 unavailable.",
  );
  return `${out.join("\n")}\n`;
}

/** A group's own help: its verbs, each with its arguments and summary. */
export function renderGroupHelp(tree: Tree, noun: string): string {
  const summary = tree.groups[noun];
  const verbs = groupVerbs(tree, noun).filter((c) => !c.planned && !c.hidden);
  const later = groupVerbs(tree, noun).filter((c) => c.planned);
  const blocks: string[][] = [[`usage: hangar ${noun} <verb> [options]`]];
  if (summary) blocks.push(wrap(`${summary[0]!.toUpperCase()}${summary.slice(1)}.`, WIDTH, 0));
  if (verbs.length) blocks.push(verbs.map((verb) => entry(`${verb.path[1]}${verb.args ? ` ${verb.args}` : ""}`, verb.summary)));
  if (later.length) blocks.push(wrap(`Not available yet: ${later.map((c) => `${c.path[1]} (phase ${c.planned!.phase})`).join(", ")}.`, WIDTH, 0));
  if (verbs.length) blocks.push([`Run hangar ${noun} <verb> --help for a verb's options.`]);
  else if (!later.length) blocks.push(["Hangar runs these itself: the entrypoint and a test runtime."]);
  return `${blocks.map((block) => block.join("\n")).join("\n\n")}\n`;
}
