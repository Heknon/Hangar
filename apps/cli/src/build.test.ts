import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { compileCli } from "./build.ts";
import { tempDir } from "./test-helpers.ts";

const memoryBin = join(import.meta.dirname, "..", "..", "..", "providers", "memory", "src", "bin.ts");
const linuxX64 = process.platform === "linux" && process.arch === "x64";

describe.skipIf(!linuxX64)("the compiled linux-x64 CLI", () => {
  const binary = compileCli("linux-x64", tempDir());
  const hangar = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(binary, args, { encoding: "utf8", cwd: tempDir(), env: { PATH: process.env.PATH ?? "", HOME: tempDir(), HANGAR_CONFIG: join(tempDir(), "config.json"), ...env } });

  it("runs on its own, and Bun's own options never reach its arguments", () => {
    for (const env of [{}, { BUN_OPTIONS: "--smol" }] as Record<string, string>[]) {
      const version = hangar(["version"], env);
      expect([version.status, version.stderr]).toEqual([0, ""]);
      expect(version.stdout).toMatch(/^hangar \d+\.\d+\.\d+/);
    }
    expect(hangar(["--help"]).stdout).toContain("hangar");
  });

  it("drives a provider in direct mode: creates, lists and deletes", () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json"), HANGAR_PROVIDER: `${process.execPath} ${memoryBin}` };
    const created = hangar(["create", "--image", "alpine:3.20", "--runtime", "echo", "--wait", "--json"], env);
    expect([created.status, created.stderr]).toEqual([0, expect.stringMatching(/ ready\n$/)]);
    const { envId } = JSON.parse(created.stdout) as { envId: string };
    expect(hangar(["list"], env).stdout).toContain(envId);
    expect(hangar(["delete", envId], env).status).toBe(0);
  });
});
