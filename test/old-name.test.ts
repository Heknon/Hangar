import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "bun:test";

/**
 * The product was called Hangar before it was Islet. No tracked file may still say so, in any case, except the lines
 * test/old-name-allow.txt lists, each with the reason it has to.
 *
 * The allowlist: `#` lines are the reasons, every other line is `<path> <regex>`; a line of that file that says the
 * old name and matches the regex is allowed. An entry that allows nothing fails too, so the list stays as short as
 * the code needs.
 */

const ROOT = resolve(import.meta.dirname, "..");
const SELF = "test/old-name.test.ts";
const ALLOW_FILE = "test/old-name-allow.txt";
const OLD = new RegExp(["h", "a", "n", "g", "a", "r"].join(""), "i");
/** The old name's token prefixes (`hgr_`, `hgv_`, ...): Islet's are `isl` plus a letter (docs/architecture.md). */
const OLD_PREFIX = new RegExp(`\\b${"hg"}[a-z]_[A-Za-z0-9.…]`);

interface Entry {
  path: string;
  pattern: RegExp;
  used: number;
}

function allowlist(): Entry[] {
  return readFileSync(join(ROOT, ALLOW_FILE), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const space = line.indexOf(" ");
      expect(space).toBeGreaterThan(0);
      return { path: line.slice(0, space), pattern: new RegExp(line.slice(space + 1).trim()), used: 0 };
    });
}

function trackedFiles(): string[] {
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter(Boolean);
}

describe("the old name", () => {
  it("is in no tracked file but the allowed lines", () => {
    const entries = allowlist();
    const found: string[] = [];
    for (const path of trackedFiles()) {
      if (path === SELF || path === ALLOW_FILE) continue;
      if (OLD.test(path)) found.push(`${path} (its path)`);
      let text: string;
      try {
        text = readFileSync(join(ROOT, path), "utf8");
      } catch {
        continue; // listed but deleted in the working tree
      }
      if (text.includes("\0") || !OLD.test(text)) continue;
      text.split("\n").forEach((line, index) => {
        if (!OLD.test(line)) return;
        const entry = entries.find((e) => e.path === path && e.pattern.test(line));
        if (entry) entry.used++;
        else found.push(`${path}:${index + 1}: ${line.trim().slice(0, 160)}`);
      });
    }
    expect(found).toEqual([]);
    expect(entries.filter((e) => e.used === 0).map((e) => `${e.path} ${e.pattern.source}`)).toEqual([]);
  });

  it("leaves none of its token prefixes in a tracked file", () => {
    const found: string[] = [];
    for (const path of trackedFiles()) {
      if (path === SELF) continue;
      let text: string;
      try {
        text = readFileSync(join(ROOT, path), "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      text.split("\n").forEach((line, index) => {
        if (OLD_PREFIX.test(line)) found.push(`${path}:${index + 1}: ${line.trim().slice(0, 160)}`);
      });
    }
    expect(found).toEqual([]);
    expect(OLD_PREFIX.test(["h", "g", "r_abc"].join(""))).toBe(true);
  });
});
