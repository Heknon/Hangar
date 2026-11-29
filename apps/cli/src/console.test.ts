import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { embeddedConsoleDir, setEmbeddedConsole } from "./console.ts";
import { tempDir } from "./test-helpers.ts";

describe("the embedded console", () => {
  it("is written out once per build id, and a new build replaces the console of an old one", async () => {
    const files = tempDir();
    const root = tempDir();
    const page = (text: string) => {
      const path = join(files, `${text}.html`);
      writeFileSync(path, text);
      return path;
    };
    // Same file names, different contents: a different build id, so a different directory.
    setEmbeddedConsole({ "index.html": page("old") }, "aaaa");
    const old = (await embeddedConsoleDir(root))!;
    expect(readFileSync(join(old, "index.html"), "utf8")).toBe("old");
    setEmbeddedConsole({ "index.html": page("new") }, "bbbb");
    const current = (await embeddedConsoleDir(root))!;
    expect(readFileSync(join(current, "index.html"), "utf8")).toBe("new");
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(root)).toEqual(["console-bbbb"]);
  });
});
