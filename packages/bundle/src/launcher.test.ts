import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { LAUNCHER } from "./build.ts";
import { restoreImageEnv, RUNTIME_VARIABLES } from "./image-env.ts";

const machine = process.arch === "arm64" ? "linux-arm64" : "linux-x64";

/** A bundle whose program for this machine prints the variables it was started with, one per line. */
function bundle(platforms = [machine]) {
  const home = mkdtempSync(join(tmpdir(), "hangar-launcher-"));
  mkdirSync(join(home, "lib"));
  writeFileSync(join(home, "lib", "hangar"), LAUNCHER, { mode: 0o755 });
  const names = [...RUNTIME_VARIABLES, ...RUNTIME_VARIABLES.map((name) => `HANGAR_IMAGE_${name}`)];
  for (const platform of platforms) {
    mkdirSync(join(home, "platform", platform), { recursive: true });
    writeFileSync(join(home, "platform", platform, "hangar"), `#!/bin/sh\n${names.map((name) => `echo "${name}=\${${name}-unset}"`).join("\n")}\necho "args=$*"\n`);
    chmodSync(join(home, "platform", platform, "hangar"), 0o755);
  }
  return home;
}

const run = (home: string, env: Record<string, string>) => spawnSync("/bin/sh", [join(home, "lib", "hangar"), "zone", "help"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });

describe.skipIf(process.platform !== "linux")("lib/hangar", () => {
  it("starts the program without the image's Node and Bun variables, and hands them over to put back", () => {
    const result = run(bundle(), { BUN_OPTIONS: "--preload /image/preload.ts", BUN_BE_BUN: "1", NODE_OPTIONS: "--max-old-space-size=512" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "BUN_OPTIONS=unset",
      "BUN_BE_BUN=unset",
      "NODE_OPTIONS=unset",
      "HANGAR_IMAGE_BUN_OPTIONS=--preload /image/preload.ts",
      "HANGAR_IMAGE_BUN_BE_BUN=1",
      "HANGAR_IMAGE_NODE_OPTIONS=--max-old-space-size=512",
      "args=zone help",
    ]);
    // An unset variable stays unset, and an empty one empty.
    expect(run(bundle(), { BUN_OPTIONS: "" }).stdout).toContain("HANGAR_IMAGE_BUN_OPTIONS=\nHANGAR_IMAGE_BUN_BE_BUN=unset");
  });

  it("says which programs the bundle has when none is for this machine", () => {
    const other = machine === "linux-x64" ? "linux-arm64" : "linux-x64";
    const result = run(bundle([other]), {});
    expect(result.status).toBe(126);
    expect(result.stderr).toBe(`hangar: this bundle has no program for ${machine} (it has: ${other} )\n`);
  });

  it("puts the image's variables back for what the program starts", () => {
    // Only the moved ones: HANGAR_IMAGE_PATH is the image's own variable, and PATH stays.
    const env: NodeJS.ProcessEnv = { HANGAR_IMAGE_BUN_OPTIONS: "--smol", HANGAR_IMAGE_NODE_OPTIONS: "", HANGAR_IMAGE_PATH: "/evil", HANGAR_IMAGE_TAG: "v1", PATH: "/bin" };
    restoreImageEnv(env);
    expect(env).toEqual({ BUN_OPTIONS: "--smol", NODE_OPTIONS: "", HANGAR_IMAGE_PATH: "/evil", HANGAR_IMAGE_TAG: "v1", PATH: "/bin" });
  });
});
