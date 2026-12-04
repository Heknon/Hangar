import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { sourceDigest, staleBundle } from "./source.ts";

const ENTRY = "apps/cli/src/environment-bin.ts";

/** A checkout whose program imports a core module, with a dist built from it. */
async function tree() {
  const root = mkdtempSync(join(tmpdir(), "hangar-source-"));
  const write = (path: string, text: string) => (mkdirSync(join(root, path, ".."), { recursive: true }), writeFileSync(join(root, path), text));
  write(ENTRY, 'import { two } from "../../../packages/core/src/two.ts";\nconsole.log(two);\n');
  write("packages/core/src/two.ts", "export const two = 2;\n");
  write("packages/core/src/two.test.ts", "test\n");
  write("apps/broker/src/broker.ts", "export {};\n");
  write("packages/bundle/runtimes/echo/runtime.json", "{}\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "sources");
  const bundle = join(root, "dist/opt/hangar");
  mkdirSync(join(bundle, "runtimes", "echo"), { recursive: true });
  writeFileSync(join(bundle, "runtimes", "echo", "runtime.json"), "{}\n");
  writeFileSync(join(bundle, "source.txt"), `${await sourceDigest(root, ENTRY)}\n{"agents":[]}\n`);
  return { root, bundle, write };
}

describe("a stale bundle", () => {
  it("is fresh when built from this tree, and stale once something the program compiles changes, saying how to rebuild", async () => {
    const { root, bundle, write } = await tree();
    expect(await staleBundle(bundle, root, {}, ENTRY)).toBeUndefined();
    // Not compiled into the program: a test, the broker, an editor's swap file.
    write("packages/core/src/two.test.ts", "changed\n");
    write("apps/broker/src/broker.ts", "export const changed = 1;\n");
    write("packages/core/src/.two.ts.swp", "swap\n");
    expect(await staleBundle(bundle, root, {}, ENTRY)).toBeUndefined();
    write("packages/core/src/two.ts", "export const two = 3;\n");
    expect(await staleBundle(bundle, root, {}, ENTRY)).toMatch(/was built from other sources than this tree's .*; rebuild the bundle: bun packages\/bundle\/src\/build\.ts/);
  });

  it("is stale after a change whatever the working directory, one deep under the same parent included", async () => {
    // Bun's metafile names inputs relative to the working directory; a checkout deep under /tmp (a worktree in a
    // scratch directory) made them resolve, against the tree, to files that do not exist, so no change counted.
    const { root, bundle, write } = await tree();
    const deep = join(mkdtempSync(join(tmpdir(), "hangar-source-cwd-")), "a", "b", "c", "d", "e", "f");
    mkdirSync(deep, { recursive: true });
    const was = process.cwd();
    process.chdir(deep);
    try {
      expect(await staleBundle(bundle, root, {}, ENTRY)).toBeUndefined();
      write("packages/core/src/two.ts", "export const two = 4;\n");
      expect(await staleBundle(bundle, root, {}, ENTRY)).toMatch(/was built from other sources than this tree's/);
    } finally {
      process.chdir(was);
    }
  });

  it("counts a runtime's manifest the bundle carries", async () => {
    const { root, bundle, write } = await tree();
    write("packages/bundle/runtimes/echo/runtime.json", '{"port": 1}\n');
    expect(await staleBundle(bundle, root, {}, ENTRY)).toMatch(/other sources/);
  });

  it("says which runtime a test needs that the build left out, and by which flag", async () => {
    const { root, bundle } = await tree();
    expect(await staleBundle(bundle, root, { runtimes: ["echo"] }, ENTRY)).toBeUndefined();
    expect(await staleBundle(bundle, root, { runtimes: ["echo", "agents", "code-server"] }, ENTRY)).toMatch(
      /was built without agents \(left out by --no-agents\), code-server \(left out by the absence of --code-server\), which this test runs; rebuild/,
    );
  });

  it("is stale when it records no source at all (built before the check)", async () => {
    const { root } = await tree();
    const old = join(root, "old/opt/hangar");
    mkdirSync(old, { recursive: true });
    expect(await staleBundle(old, root, {}, ENTRY)).toMatch(/records no source digest .*rebuild the bundle/);
  });
});
