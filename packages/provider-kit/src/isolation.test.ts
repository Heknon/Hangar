import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "bun:test";
import { bunIsolation, isolatedCommand } from "./bun-command.ts";

const ISOLATION = bunIsolation("linux");
const linux = { platform: "linux" as const };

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

/** An executable file with this `#!` line and body, as a provider's bin.ts is (mode 755 unless given). */
function script(line: string, body = PROVIDER, mode = 0o755, name = "bin.ts"): string {
  const path = join(mkdtempSync(join(tmpdir(), "hangar-provider-")), name);
  writeFileSync(path, `${line}\n${body}\n`);
  chmodSync(path, mode);
  return path;
}

/** Calls `command` through cliClient from a caller started (isolated itself) in `cwd`, printing the provider's message. */
function callFrom(cwd: string, command: string[]) {
  const caller = `
    const { cliClient } = await import(${JSON.stringify(join(import.meta.dirname, "client.ts"))});
    await cliClient(${JSON.stringify(command)}).call("capabilities", {}).catch((error) => console.log(error.message));`;
  return spawnSync(process.execPath, [...ISOLATION, "-e", caller], { cwd, encoding: "utf8" }).stdout.trim();
}

describe("bun by name", () => {
  it("gets whichever isolation option is missing among bun's own leading options", () => {
    expect(isolatedCommand(["/usr/local/bin/bun", "p.ts"], linux)).toEqual(["/usr/local/bin/bun", ...ISOLATION, "p.ts"]);
    expect(isolatedCommand(["bun", ...ISOLATION, "p.ts"], linux)).toEqual(["bun", ...ISOLATION, "p.ts"]);
    expect(isolatedCommand(["bun", "--no-env-file", "p.ts"], linux)).toEqual(["bun", "--config=/dev/null", "--no-env-file", "p.ts"]);
    expect(isolatedCommand(["bun", "--config=/etc/hangar/bunfig.toml", "run", "p.ts"], linux)).toEqual(["bun", "--no-env-file", "--config=/etc/hangar/bunfig.toml", "run", "p.ts"]);
    // After the script they are the script's arguments, not bun's: both are still added.
    expect(isolatedCommand(["bun", "p.ts", "--no-env-file", "--config=/dev/null"], linux)).toEqual(["bun", ...ISOLATION, "p.ts", "--no-env-file", "--config=/dev/null"]);
    expect(isolatedCommand(["bun.exe", "p.ts"], { platform: "win32" })).toEqual(["bun.exe", "--no-env-file", "--config=NUL", "p.ts"]);
  });

  it("is bun, bun.exe or bun-<version> in any case, and nothing else", () => {
    for (const name of ["/opt/bun-1.4.4", "C:\\Bun\\BUN.EXE", "Bun", "bun-1.5.0-canary.1"]) expect(isolatedCommand([name, "p.ts"], linux)).toEqual([name, ...ISOLATION, "p.ts"]);
    for (const command of [["/opt/bun-1-wrapper.sh", "p.ts"], ["/usr/bin/bunyan"], ["bunx", "@acme/provider"], ["bun", "x", "@acme/provider"], ["/opt/hangar-zone-sahara/bin", "--flag"]]) {
      expect(isolatedCommand(command, linux)).toEqual(command);
    }
  });
});

describe("a script whose #! line runs bun", () => {
  it("runs on that bun with the options, keeping the line's own", () => {
    const bun = join(mkdtempSync(join(tmpdir(), "hangar-bun-")), "bun");
    writeFileSync(bun, "");
    chmodSync(bun, 0o755);
    const env = { PATH: `/nonexistent:${dirname(bun)}` };
    const viaEnv = script("#!/usr/bin/env bun");
    expect(isolatedCommand([viaEnv, "--serve", "8080"], { ...linux, env })).toEqual([bun, ...ISOLATION, viaEnv, "--serve", "8080"]);
    const withOptions = script("#!/usr/bin/env -S bun --smol");
    expect(isolatedCommand([withOptions], { ...linux, env })).toEqual([bun, ...ISOLATION, "--smol", withOptions]);
    const named = script("#!/opt/bun-1.4.4/bin/bun-1.4.4 --no-env-file");
    expect(isolatedCommand([named], linux)).toEqual(["/opt/bun-1.4.4/bin/bun-1.4.4", "--config=/dev/null", "--no-env-file", named]);
    // Found on PATH, as a shell would.
    expect(isolatedCommand(["bin.ts"], { ...linux, env: { PATH: `${dirname(viaEnv)}:${dirname(bun)}` } })).toEqual([bun, ...ISOLATION, viaEnv]);
  });

  it("leaves other scripts, unreadable files and names not on PATH alone", () => {
    const node = script("#!/usr/bin/env node", "", 0o755, "provider.js");
    expect(isolatedCommand([node], linux)).toEqual([node]);
    // Execute-only: there is no #! line to read, and that is no error.
    const executeOnly = script("#!/usr/bin/env bun", "", 0o711);
    if (process.getuid?.() !== 0) expect(isolatedCommand([executeOnly], linux)).toEqual([executeOnly]);
    // Root reads any file, so as root a read that fails stands in: a directory (EISDIR).
    expect(isolatedCommand([tmpdir()], linux)).toEqual([tmpdir()]);
    expect(isolatedCommand([join(tmpdir(), "no-such-provider")], linux)).toEqual([join(tmpdir(), "no-such-provider")]);
    // A bare name is looked up on PATH only, never in the working directory.
    const dir = mkdtempSync(join(tmpdir(), "hangar-cwd-"));
    writeFileSync(join(dir, "nonpath.ts"), "#!/usr/bin/env bun\n");
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(isolatedCommand(["nonpath.ts"], { ...linux, env: { PATH: "/nonexistent" } })).toEqual(["nonpath.ts"]);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("from a directory with a .env and a bunfig.toml preload", () => {
  it("the provider sees neither, started as bun with or without options, or as its own script", () => {
    const dir = hostile();
    const bin = script("#!/usr/bin/env bun");
    // The control: Bun started there, as before, takes both.
    expect(spawnSync(process.execPath, [bin], { cwd: dir, encoding: "utf8" }).stdout).toContain("env=from-the-dotenv preload=true");
    expect(callFrom(dir, [process.execPath, "-e", PROVIDER])).toBe("env=undefined preload=undefined");
    expect(callFrom(dir, [process.execPath, "--no-env-file", "-e", PROVIDER])).toBe("env=undefined preload=undefined");
    // A #! line names bun by name; this one names the Bun running the tests.
    const runtime = join(mkdtempSync(join(tmpdir(), "hangar-runtime-")), "bun");
    symlinkSync(process.execPath, runtime);
    expect(callFrom(dir, [script(`#!${runtime}`)])).toBe("env=undefined preload=undefined");
  });
});
