import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { UsageError } from "./io.ts";
import { closest } from "./registry.ts";

/** Split at the first `--`: options before it, a passthrough command after it. */
export function splitDashDash(argv: readonly string[]): { before: string[]; after: string[] | undefined } {
  const index = argv.indexOf("--");
  return index === -1 ? { before: [...argv], after: undefined } : { before: argv.slice(0, index), after: argv.slice(index + 1) };
}

export function wantsHelp(argv: readonly string[]): boolean {
  return splitDashDash(argv).before.some((arg) => arg === "-h" || arg === "--help");
}

/** `node:util` parseArgs with positionals allowed, strict options, and usage errors instead of TypeErrors. */
export function parse<const O extends ParseArgsOptionsConfig>(argv: readonly string[], options: O, usage: string) {
  try {
    return parseArgs({ args: [...argv], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(optionError(error, Object.keys(options)), usage);
  }
}

/** parseArgs's error in Hangar's words: the option, what is wrong, and the option meant when it is a typo. */
function optionError(error: unknown, known: readonly string[]): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown }).code;
  const flag = /'(-{1,2}[^' ]+)/.exec(message)?.[1];
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && flag) {
    const meant = closest(flag.replace(/^-+/, ""), known);
    return `unknown option ${flag}${meant ? `. Did you mean --${meant}?` : ""}`;
  }
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && flag) {
    return /argument missing/.test(message) ? `${flag} needs a value` : `${flag} takes no value`;
  }
  return message;
}

export function positionals(values: readonly string[], names: readonly string[], usage: string, optional = 0): string[] {
  const required = names.length - optional;
  if (values.length < required) throw new UsageError(`missing ${names[values.length]}`, usage);
  if (values.length > names.length) throw new UsageError(`unexpected argument ${values[names.length]}`, usage);
  return [...values];
}

/** `k=v` pairs into a record. */
export function parseLabels(pairs: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new UsageError(`label ${pair} must be key=value`);
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/** Shell-like word splitting for `--provider "node bin.ts --flag"`: whitespace, single and double quotes, backslash escapes. */
export function splitCommand(text: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < text.length) {
      word += text[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (quote) throw new UsageError(`unterminated ${quote} in ${text}`);
  if (inWord) words.push(word);
  return words;
}

export function parseSeconds(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback * 1000;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError(`--${name} must be a positive number of seconds`);
  return seconds * 1000;
}
