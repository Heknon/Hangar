import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { sourceDigest, staleBundle } from "./source.ts";

/** A tree with the bundle's sources, and a dist built from it. */
function tree() {
  const root = mkdtempSync(join(tmpdir(), "hangar-source-"));
  for (const dir of ["packages/bundle/src", "packages/bundle/runtimes/echo", "packages/core/src", "packages/protocol/src", "packages/telemetry/src"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "packages/bundle/src/main.ts"), "console.log(1);\n");
  writeFileSync(join(root, "packages/bundle/runtimes/echo/runtime.json"), "{}\n");
  writeFileSync(join(root, "bun.lock"), "{}\n");
  const bundle = join(root, "dist/opt/hangar");
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, "source.txt"), `${sourceDigest(root)}\n`);
  return { root, bundle };
}

describe("a stale bundle", () => {
  it("is fresh when built from this tree, and stale once a source changes, saying how to rebuild", () => {
    const { root, bundle } = tree();
    expect(staleBundle(bundle, root)).toBeUndefined();
    // Tests are not sources: changing one keeps the bundle fresh.
    writeFileSync(join(root, "packages/bundle/src/main.test.ts"), "test\n");
    expect(staleBundle(bundle, root)).toBeUndefined();
    writeFileSync(join(root, "packages/core/src/components.ts"), "export {};\n");
    expect(staleBundle(bundle, root)).toMatch(/was built from other sources than this tree's .*; rebuild the bundle: bun packages\/bundle\/src\/build\.ts/);
  });

  it("is stale when it records no source at all (built before the check)", () => {
    const { root } = tree();
    const old = join(root, "old/opt/hangar");
    mkdirSync(old, { recursive: true });
    expect(staleBundle(old, root)).toMatch(/records no source digest .*rebuild the bundle/);
  });
});
