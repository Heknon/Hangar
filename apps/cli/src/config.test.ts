import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { configPath, loadConfig, saveConfig, selectServer } from "./config.ts";
import { cli, tempDir } from "./test-helpers.ts";

describe("config", () => {
  it("resolves the path from HANGAR_CONFIG, then XDG_CONFIG_HOME, then HOME", () => {
    expect(configPath({ HANGAR_CONFIG: "/x/c.json", XDG_CONFIG_HOME: "/xdg" })).toBe("/x/c.json");
    expect(configPath({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/hangar/config.json");
    expect(configPath({ HOME: "/home/a" })).toBe("/home/a/.config/hangar/config.json");
  });

  it("saves with mode 0600 and round-trips", () => {
    const path = join(tempDir(), "nested", "config.json");
    expect(loadConfig(path)).toEqual({ servers: {} });
    saveConfig(path, { current: "a", servers: { a: { url: "http://a", token: "t" } } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadConfig(path)).toEqual({ current: "a", servers: { a: { url: "http://a", token: "t" } } });
    writeFileSync(path, "{nope", { mode: 0o600 });
    expect(() => loadConfig(path)).toThrow(/not valid JSON/);
  });

  it("selects servers by flag, env and current, and HANGAR_URL bypasses the file", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "hangar"));
    const env = { XDG_CONFIG_HOME: dir };
    saveConfig(configPath(env), { current: "a", servers: { a: { url: "http://a", token: "ta" }, b: { url: "http://b", token: "tb" } } });
    expect(selectServer(env, undefined).entry.url).toBe("http://a");
    expect(selectServer({ ...env, HANGAR_SERVER: "b" }, undefined).entry.url).toBe("http://b");
    expect(selectServer(env, "b").entry.token).toBe("tb");
    expect(() => selectServer(env, "c")).toThrow(/no server named c/);
    const ci = { ...env, HANGAR_URL: "http://ci", HANGAR_TOKEN: "x" };
    expect(selectServer(ci, undefined).entry).toEqual({ url: "http://ci", token: "x" });
    // --server names a config entry and wins over the pair; one of the pair alone (HANGAR_URL is
    // set in every environment) leaves the config in charge.
    expect(selectServer(ci, "b").entry.url).toBe("http://b");
    expect(selectServer({ ...env, HANGAR_URL: "http://ci" }, undefined).entry).toEqual({ url: "http://a", token: "ta" });
    expect(selectServer({ ...env, HANGAR_TOKEN: "x" }, undefined).entry.url).toBe("http://a");

    const server = selectServer(env, "b");
    server.save({ ...server.entry, token: "new" });
    expect(JSON.parse(readFileSync(configPath(env), "utf8")).servers.b.token).toBe("new");
  });

  it("logs out of the current server and moves current", async () => {
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    saveConfig(env.HANGAR_CONFIG, { current: "a", servers: { a: { url: "http://a", token: "ta" }, b: { url: "http://b", token: "tb" } } });
    expect((await cli(["logout"], { env })).out).toBe("logged out of a\n");
    expect(loadConfig(env.HANGAR_CONFIG)).toEqual({ current: "b", servers: { b: { url: "http://b", token: "tb" } } });
    expect((await cli(["logout", "zzz"], { env })).err).toBe("error not_found: no server named zzz\n");
    await cli(["logout"], { env });
    expect(loadConfig(env.HANGAR_CONFIG)).toEqual({ servers: {} });
    const notLoggedIn = await cli(["list"], { env });
    expect(notLoggedIn.code).toBe(1);
    expect(notLoggedIn.err).toBe("error unauthorized: not logged in; run hangar login <url>\n");
  });
});
