import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { bunIsolation, isolatedCommand } from "./bun-command.ts";

const ISOLATION = bunIsolation("linux");

/** A directory as someone's repository might be: a .env, and a bunfig.toml whose preload runs code. */
function hostile(): string {
  const dir = mkdtempSync(join(tmpdir(), "hangar-hostile-"));
  writeFileSync(join(dir, ".env"), "HANGAR_PROVIDER_TOKEN=from-the-dotenv\n");
  writeFileSync(join(dir, "preload.ts"), "(globalThis as { preloaded?: boolean }).preloaded = true;\n");
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  return dir;
}

/** A provider that fails every call, saying what it saw: the .env's variable, and whether the preload ran. */
const PROVIDER = `process.stdout.write(JSON.stringify({ error: { code: "internal", message: "env=" + process.env.HANGAR_PROVIDER_TOKEN + " preload=" + globalThis.preloaded, retryable: false } }))`;

/** The same provider as an executable script, as a provider's bin.ts is: `#!/usr/bin/env bun`, mode 755. */
function providerScript(): string {
  const path = join(mkdtempSync(join(tmpdir(), "hangar-provider-")), "bin.ts");
  writeFileSync(path, `#!/usr/bin/env bun\n${PROVIDER}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** Calls `command` through cliClient from a caller started (isolated itself) in `cwd`, printing the provider's message. */
function callFrom(cwd: string, command: string[]) {
  const caller = `
    const { cliClient } = await import(${JSON.stringify(join(import.meta.dirname, "client.ts"))});
    await cliClient(${JSON.stringify(command)}).call("capabilities", {}).catch((error) => console.log(error.message));`;
  return spawnSync(process.execPath, [...ISOLATION, "-e", caller], { cwd, encoding: "utf8" }).stdout.trim();
}

describe("a provider run by Bun", () => {
  it("gets each isolation option Bun's command lacks, whatever the binary is called", () => {
    expect(isolatedCommand(["/usr/local/bin/bun", "providers/docker/src/bin.ts"], { platform: "linux" })).toEqual(["/usr/local/bin/bun", ...ISOLATION, "providers/docker/src/bin.ts"]);
    expect(isolatedCommand(["bun", ...ISOLATION, "x.ts"], { platform: "linux" })).toEqual(["bun", ...ISOLATION, "x.ts"]);
    // One option given: the other is added, and the given one is kept as it is.
    expect(isolatedCommand(["bun", "--no-env-file", "x.ts"], { platform: "linux" })).toEqual(["bun", "--config=/dev/null", "--no-env-file", "x.ts"]);
    expect(isolatedCommand(["bun", "--config=/etc/hangar/bunfig.toml", "x.ts"], { platform: "linux" })).toEqual(["bun", "--no-env-file", "--config=/etc/hangar/bunfig.toml", "x.ts"]);
    for (const name of ["/opt/bun-1.4.4", "C:\\Bun\\BUN.EXE", "bun.exe", "Bun"]) expect(isolatedCommand([name, "x.ts"], { platform: "linux" })).toEqual([name, ...ISOLATION, "x.ts"]);
    // Windows has no /dev/null.
    expect(isolatedCommand(["bun.exe", "x.ts"], { platform: "win32" })).toEqual(["bun.exe", "--no-env-file", "--config=NUL", "x.ts"]);
  });

  it("leaves bun x, bunx and other programs as they are", () => {
    for (const command of [["bun", "x", "@acme/provider"], ["/usr/bin/bunx", "@acme/provider"], ["/opt/hangar-zone-sahara/bin", "--flag"], ["/usr/bin/bunyan"], ["/opt/bun-wrapper.sh"]]) {
      expect(isolatedCommand(command, { platform: "linux" })).toEqual(command);
    }
  });

  it("runs a script Bun would run, given directly or found on PATH, with Bun and the options", () => {
    const script = providerScript();
    expect(isolatedCommand([script, "--serve", "8080"], { platform: "linux", runtime: "/usr/local/bin/bun" })).toEqual(["/usr/local/bin/bun", ...ISOLATION, script, "--serve", "8080"]);
    const dir = join(script, "..");
    expect(isolatedCommand(["bin.ts"], { platform: "linux", runtime: "bun", env: { PATH: `/nonexistent:${dir}` } })).toEqual(["bun", ...ISOLATION, script]);
  });

  it("reads no .env and runs no bunfig.toml preload from the directory the broker or the CLI started in", () => {
    const dir = hostile();
    const script = providerScript();
    // The control: Bun started there, as before, takes both.
    expect(spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" }).stdout).toContain("env=from-the-dotenv preload=true");
    expect(callFrom(dir, [process.execPath, "-e", PROVIDER])).toBe("env=undefined preload=undefined");
    expect(callFrom(dir, [process.execPath, "--no-env-file", "-e", PROVIDER])).toBe("env=undefined preload=undefined");
    expect(callFrom(dir, [script])).toBe("env=undefined preload=undefined");
  });
});
