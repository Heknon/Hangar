import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { BUN_ISOLATION, isolatedCommand } from "./client.ts";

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

describe("a provider run by Bun", () => {
  it("gets Bun's isolation options ahead of its own arguments, and other commands are left alone", () => {
    expect(isolatedCommand(["/usr/local/bin/bun", "providers/docker/src/bin.ts"])).toEqual(["/usr/local/bin/bun", ...BUN_ISOLATION, "providers/docker/src/bin.ts"]);
    expect(isolatedCommand(["bun", ...BUN_ISOLATION, "x.ts"])).toEqual(["bun", ...BUN_ISOLATION, "x.ts"]);
    expect(isolatedCommand(["/opt/hangar-zone-sahara/bin", "--flag"])).toEqual(["/opt/hangar-zone-sahara/bin", "--flag"]);
    expect(isolatedCommand(["/usr/bin/bunyan"])).toEqual(["/usr/bin/bunyan"]);
  });

  it("reads no .env and runs no bunfig.toml preload from the directory the broker or the CLI started in", () => {
    const dir = hostile();
    // The control: Bun started there, as before, takes both.
    expect(spawnSync(process.execPath, ["-e", PROVIDER], { cwd: dir, encoding: "utf8" }).stdout).toContain("env=from-the-dotenv preload=true");
    // The CLI or the broker, started there (itself isolated), calls the provider through cliClient.
    const caller = `
      const { cliClient } = await import(${JSON.stringify(join(import.meta.dirname, "client.ts"))});
      await cliClient([process.execPath, "-e", ${JSON.stringify(PROVIDER)}]).call("capabilities", {}).catch((error) => console.log(error.message));`;
    const result = spawnSync(process.execPath, [...BUN_ISOLATION, "-e", caller], { cwd: dir, encoding: "utf8" });
    expect(result.stdout.trim()).toBe("env=undefined preload=undefined");
  });
});
