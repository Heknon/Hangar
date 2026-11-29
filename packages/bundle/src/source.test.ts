import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { lockEntries, sourceDigest, staleBundle } from "./source.ts";

const LOCK = (zod: string, broker: string) => `{
  "lockfileVersion": 2,
  "workspaces": {
    "packages/protocol": { "name": "@hangar/protocol", "dependencies": { "zod": "^4.1.12", }, },
    "apps/broker": { "name": "@hangar/broker", "dependencies": { "pg": "^8", }, },
  },
  "packages": {
    "zod": ["zod@${zod}", "", {}, "sha512-x"],
    "pg": ["pg@${broker}", "", { "dependencies": { "pg-types": "4" } }, "sha512-y"],
  },
}
`;

/** A tree with the bundle's sources, and a dist built from it (as a git checkout when `git` is set). */
function tree(git = false) {
  const root = mkdtempSync(join(tmpdir(), "hangar-source-"));
  for (const dir of ["packages/bundle/src", "packages/bundle/runtimes/echo", "packages/core/src", "packages/protocol/src", "packages/telemetry/src"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "packages/bundle/src/main.ts"), "console.log(1);\n");
  writeFileSync(join(root, "packages/bundle/runtimes/echo/runtime.json"), "{}\n");
  writeFileSync(join(root, "bun.lock"), LOCK("4.6.7", "8.1.0"));
  if (git) {
    const run = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: root, stdio: "ignore" });
    run("init", "-q");
    run("add", "-A");
    run("commit", "-qm", "sources");
  }
  const bundle = join(root, "dist/opt/hangar");
  mkdirSync(join(bundle, "runtimes", "echo"), { recursive: true });
  writeFileSync(join(bundle, "runtimes", "echo", "runtime.json"), "{}\n");
  writeFileSync(join(bundle, "source.txt"), `${sourceDigest(root)}\n{"agents":[]}\n`);
  return { root, bundle };
}

describe("a stale bundle", () => {
  it("is fresh when built from this tree, and stale once a source changes, saying how to rebuild", () => {
    const { root, bundle } = tree();
    expect(staleBundle(bundle, root)).toBeUndefined();
    // Tests and test helpers are not sources: changing one keeps the bundle fresh.
    writeFileSync(join(root, "packages/bundle/src/main.test.ts"), "test\n");
    writeFileSync(join(root, "packages/telemetry/src/testing.ts"), "export {};\n");
    expect(staleBundle(bundle, root)).toBeUndefined();
    writeFileSync(join(root, "packages/core/src/components.ts"), "export {};\n");
    expect(staleBundle(bundle, root)).toMatch(/was built from other sources than this tree's .*; rebuild the bundle: bun packages\/bundle\/src\/build\.ts/);
  });

  it("counts only what git tracks in a checkout, so an editor's swap file changes nothing, and a tracked edit does", () => {
    const { root, bundle } = tree(true);
    writeFileSync(join(root, "packages/bundle/src/.main.ts.swp"), "swap\n");
    writeFileSync(join(root, "packages/bundle/src/scratch.ts"), "untracked\n");
    expect(staleBundle(bundle, root)).toBeUndefined();
    writeFileSync(join(root, "packages/bundle/src/main.ts"), "console.log(2);\n");
    expect(staleBundle(bundle, root)).toMatch(/other sources/);
  });

  it("counts the lockfile entries the bundle is built from, not a broker dependency", () => {
    expect(lockEntries(LOCK("4.6.7", "8.1.0"))).toBe(lockEntries(LOCK("4.6.7", "8.2.0")));
    expect(lockEntries(LOCK("4.6.7", "8.1.0"))).not.toBe(lockEntries(LOCK("4.6.8", "8.1.0")));
  });

  it("says which runtime a test needs that the build left out, and by which flag", () => {
    const { root, bundle } = tree();
    expect(staleBundle(bundle, root, { runtimes: ["echo"] })).toBeUndefined();
    expect(staleBundle(bundle, root, { runtimes: ["echo", "agents", "code-server"] })).toMatch(/was built without agents \(left out by --no-agents\), code-server \(left out by the absence of --code-server\), which this test runs; rebuild/);
  });

  it("is stale when it records no source at all (built before the check)", () => {
    const { root } = tree();
    const old = join(root, "old/opt/hangar");
    mkdirSync(old, { recursive: true });
    expect(staleBundle(old, root)).toMatch(/records no source digest .*rebuild the bundle/);
  });
});
