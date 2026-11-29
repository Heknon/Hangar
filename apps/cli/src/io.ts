import { HangarError } from "@hangar/protocol";

/** Everything a command touches outside its arguments, so tests can run commands in-process. */
export interface Ctx {
  env: Record<string, string | undefined>;
  cwd: string;
  out(text: string): void;
  err(text: string): void;
  /** Whether stderr is a terminal (live status lines rewrite in place). */
  isTTY: boolean;
  stdinIsTTY: boolean;
  readStdin(): Promise<string>;
  /** Read a line from the terminal without echoing it. */
  promptSecret(prompt: string): Promise<string>;
  /** Ask a question on the terminal and read one line of answer. */
  prompt(question: string): Promise<string>;
  /** `--instance`: the Hangar instance commands talk to, when the command line names one. */
  instance?: string | undefined;
  /** `--json` was given: output is for a script, so nothing is asked. */
  json?: boolean;
}

/** A person is at a terminal: missing arguments are asked for and destructive commands confirm. */
export const interactive = (ctx: Ctx) => ctx.isTTY && ctx.stdinIsTTY && !ctx.json;

export class UsageError extends Error {
  readonly usage: string | undefined;
  constructor(message: string, usage?: string) {
    super(message);
    this.name = "UsageError";
    this.usage = usage;
  }
}

/** The usage lines of a command's help: everything before its first blank line. */
export const usageLines = (usage: string) => usage.split("\n\n")[0]!.trimEnd();

/** What a command prints for an error: what failed, and when known, the next step. */
export function renderError(error: unknown): string {
  if (error instanceof UsageError) {
    const command = error.usage ? /^usage: (hangar(?: [a-z][a-z-]*)*)/.exec(error.usage)?.[1] : undefined;
    return `error usage: ${error.message}\n${error.usage ? `${usageLines(error.usage)}\n${command ? `Run ${command} --help for more.\n` : ""}` : ""}`;
  }
  const hangar = HangarError.wrap(error);
  return `error ${hangar.code}: ${hangar.message}${hangar.path ? ` (at ${hangar.path})` : ""}\n`;
}

/** Left-aligned columns separated by two spaces; the header row is upper-cased. */
export function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const all = [header.map((h) => h.toUpperCase()), ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((row) => (row[i] ?? "").length)));
  return all.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n") + "\n";
}

/** `key  value` lines with aligned keys; undefined and empty values are skipped. */
export function fields(entries: readonly (readonly [string, string | undefined])[]): string {
  const present = entries.filter((entry): entry is readonly [string, string] => entry[1] !== undefined && entry[1] !== "");
  const width = Math.max(0, ...present.map(([key]) => key.length));
  return present.map(([key, value]) => `${key.padEnd(width)}  ${value}`).join("\n") + "\n";
}

export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** `next: <command>` lines: every result names the next step. */
export const next = (...steps: (string | undefined)[]) => steps.filter(Boolean).map((step) => `next: ${step}\n`).join("");

export function age(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return iso;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}
