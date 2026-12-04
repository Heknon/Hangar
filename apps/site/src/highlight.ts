import { escape } from "./html.ts";

/**
 * A small highlighter for the languages the docs show: comments, strings, numbers and keywords, in the console's
 * token colours (--tk-*). Anything it does not know is shown as plain text, never guessed at.
 */
type Rule = [kind: "com" | "str" | "num" | "key" | "lit" | "cmd", pattern: RegExp];

const STRINGS: Rule[] = [["str", /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/y]];
const NUMBERS: Rule = ["num", /\b\d+(?:\.\d+)?\b/y];

const RULES: Record<string, Rule[]> = {
  sh: [["com", /(?<=^|\s)#[^\n]*/y], ...STRINGS, ["cmd", /(?<=^|\n|&& |\| )(?:hangar|bun|curl|docker|git|kubectl|helm|terraform|ssh|export|cd|pip|npm|go)\b/y], ["lit", /(?<=\s)--?[a-z][\w-]*/y]],
  json: [["key", /"(?:[^"\\\n]|\\.)*"(?=\s*:)/y], ...STRINGS, NUMBERS, ["lit", /\b(?:true|false|null)\b/y]],
  yaml: [["com", /(?<=^|\s)#[^\n]*/y], ["key", /(?<=^|\n)\s*-?\s*[\w.-]+(?=:)/y], ...STRINGS, NUMBERS, ["lit", /\b(?:true|false|null)\b/y]],
  ts: [["com", /\/\/[^\n]*|\/\*[\s\S]*?\*\//y], ...STRINGS, ["str", /`(?:[^`\\]|\\.)*`/y], NUMBERS, ["key", /\b(?:import|from|export|const|let|await|async|function|return|new|if|else|for|of|throw|type|interface)\b/y], ["lit", /\b(?:true|false|null|undefined)\b/y]],
  python: [["com", /#[^\n]*/y], ["str", /"""[\s\S]*?"""/y], ...STRINGS, NUMBERS, ["key", /\b(?:import|from|def|return|if|else|for|in|with|as|raise|class|not|and|or)\b/y], ["lit", /\b(?:True|False|None)\b/y]],
  go: [["com", /\/\/[^\n]*/y], ...STRINGS, ["str", /`[^`]*`/y], NUMBERS, ["key", /\b(?:package|import|func|return|if|else|for|range|var|const|type|struct|defer|err)\b/y], ["lit", /\b(?:nil|true|false)\b/y]],
};
const ALIASES: Record<string, string> = { bash: "sh", shell: "sh", console: "sh", typescript: "ts", js: "ts", javascript: "ts", py: "python", yml: "yaml", jsonc: "json" };

export function highlight(code: string, lang: string): string {
  const rules = RULES[ALIASES[lang] ?? lang];
  if (!rules) return escape(code);
  let out = "";
  let plain = "";
  let i = 0;
  outer: while (i < code.length) {
    for (const [kind, pattern] of rules) {
      pattern.lastIndex = i;
      const match = pattern.exec(code);
      if (match && match[0].length > 0) {
        out += escape(plain) + `<span class="tk-${kind}">${escape(match[0])}</span>`;
        plain = "";
        i += match[0].length;
        continue outer;
      }
    }
    // Words go past in one step, so a rule never starts in the middle of one.
    const word = /[\w-]+|./sy;
    word.lastIndex = i;
    const step = word.exec(code)![0];
    plain += step;
    i += step.length;
  }
  return out + escape(plain);
}
