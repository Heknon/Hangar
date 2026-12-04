import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";

/**
 * The console's stylesheet, checked as a browser would read it. happy-dom applies no styles, so a lost closing brace
 * (one merge left `@media (max-width: 640px) { .cell-sub .show-sm {` open) turned every rule after it into a nested
 * rule of that selector, at phone width only, and no page test noticed: the Storage page lost its sort headers,
 * quota bar and cell spacing.
 */
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

type Rule = { prelude: string; parents: string[] };

/** Every block's prelude with the preludes it sits inside (comments and strings dropped); throws on unbalanced braces. */
function blocks(source: string): Rule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const rules: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") {
      const prelude = text.slice(start, i).split(";").pop()!.trim();
      rules.push({ prelude, parents: [...stack] });
      stack.push(prelude);
      start = i + 1;
    } else if (c === "}") {
      if (!stack.length) throw new Error(`unmatched } at offset ${i}`);
      stack.pop();
      start = i + 1;
    } else if (c === ";") start = i + 1;
  }
  if (stack.length) throw new Error(`unclosed block: ${stack.join(" > ")}`);
  return rules;
}

describe("styles.css", () => {
  it("closes every block, and nests style rules only inside at-rules", () => {
    const rules = blocks(css);
    // The console writes no CSS nesting: a style rule inside another style rule is a lost brace.
    const nested = rules.filter((r) => r.parents.some((p) => !p.startsWith("@")));
    expect(nested.map((r) => `${r.parents.join(" > ")} > ${r.prelude}`)).toEqual([]);
  });

  it("styles the Storage page's sort headers, quota and cells at every width", () => {
    const top = new Set(blocks(css).filter((r) => r.parents.length === 0).map((r) => r.prelude));
    for (const selector of [".th-sort", ".th-sort-active", ".num .th-sort", ".storage-sub", ".quota", ".quota-head", ".quota-track", ".size-bar"]) expect(top).toContain(selector);
  });

  it("catches the lost brace it guards against", () => {
    expect(() => blocks("@media (max-width: 640px) {\n  .a {\n    display: inline;\n.b { color: red; }")).toThrow("unclosed block");
    expect(blocks("@media (max-width: 640px) { .a { display: inline; } }\n.b { color: red; }").map((r) => r.parents.length)).toEqual([0, 1, 0]);
  });
});
