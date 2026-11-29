import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { compileCli } from "./build.ts";
import { tempDir } from "./test-helpers.ts";

const linuxX64 = process.platform === "linux" && process.arch === "x64";

describe.skipIf(!linuxX64)("the compiled linux-x64 CLI", () => {
  const out = tempDir();
  const binary = compileCli("linux-x64", out);
  const slim = compileCli("linux-x64", out, "environment");
  const run = (program: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(program, args, { encoding: "utf8", cwd: tempDir(), env: { PATH: process.env.PATH ?? "", HOME: tempDir(), HANGAR_CONFIG: join(tempDir(), "config.json"), ...env } });

  it("runs on its own, and Bun's own options never reach its arguments", () => {
    for (const env of [{}, { BUN_OPTIONS: "--smol" }] as Record<string, string>[]) {
      const version = run(binary, ["version"], env);
      expect([version.status, version.stderr, version.stdout]).toEqual([0, "", "hangar 0.1.0\n"]);
    }
    expect(run(binary, ["help"]).stdout).toMatch(/^Administration\n {2}provider <verb>/m);
  });

  it("is its own provider: the conformance suite passes against hangar provider serve memory", () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json") };
    const tested = run(binary, ["provider", "test", "--runtime", "echo", "--timeout", "30", "--", binary, "provider", "serve", "memory"], env);
    expect([tested.status, tested.stdout.trim().split("\n").at(-1)]).toEqual([0, "16 of 16 passed"]);
  });

  it("builds the slim environment program without the server, gateway, provider and airgap", () => {
    const version = run(slim, ["version"]);
    expect([version.status, version.stdout]).toEqual([0, "hangar 0.1.0 (environment build)\n"]);
    expect(run(slim, ["server", "start"]).status).toBe(2);
    expect(run(slim, ["help"], { HANGAR_ENV_ID: "env-x" }).stdout).toMatch(/^Inside an environment\n {2}zone <verb>/m);
    // The broker, PGlite and the providers stay out of it.
    const { size: full } = Bun.file(binary);
    const { size: small } = Bun.file(slim);
    expect(full - small).toBeGreaterThan(15_000_000);
  });
});
