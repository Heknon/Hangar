import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { configPath, loadConfig, saveConfig, selectInstance } from "./config.ts";
import { cli, tempDir } from "./test-helpers.ts";

describe("config", () => {
  it("resolves the path from HANGAR_CONFIG, then XDG_CONFIG_HOME, then HOME", () => {
    expect(configPath({ HANGAR_CONFIG: "/x/c.json", XDG_CONFIG_HOME: "/xdg" })).toBe("/x/c.json");
    expect(configPath({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/hangar/config.json");
    expect(configPath({ HOME: "/home/a" })).toBe("/home/a/.config/hangar/config.json");
  });

  it("saves with mode 0600 and round-trips", () => {
    const path = join(tempDir(), "nested", "config.json");
    expect(loadConfig(path)).toEqual({ instances: {} });
    saveConfig(path, { current: "a", instances: { a: { url: "http://a", token: "t" } } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadConfig(path)).toEqual({ current: "a", instances: { a: { url: "http://a", token: "t" } } });
    writeFileSync(path, "{nope", { mode: 0o600 });
    expect(() => loadConfig(path)).toThrow(/not valid JSON/);
  });

  it("reads an earlier CLI's servers as instances, and keeps what it does not know when it saves", async () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ current: "old", servers: { old: { url: "http://old", token: "t-old", future: 1 } }, theme: "dark" }), { mode: 0o600 });
    expect(selectInstance({ HANGAR_CONFIG: path }, undefined).entry as unknown).toEqual({ url: "http://old", token: "t-old", future: 1 });
    // Any save (here instance use) writes instances, and nothing of the file is lost.
    expect((await cli(["instance", "use", "old"], { env: { HANGAR_CONFIG: path } })).code).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ current: "old", instances: { old: { url: "http://old", token: "t-old", future: 1 } }, theme: "dark" });
  });

  it("selects instances by flag, variable and current, and HANGAR_URL with HANGAR_TOKEN bypasses the file", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "hangar"));
    const env = { XDG_CONFIG_HOME: dir };
    saveConfig(configPath(env), { current: "a", instances: { a: { url: "http://a", token: "ta" }, b: { url: "http://b", token: "tb" }, out: { url: "http://out" } } });
    expect(selectInstance(env, undefined).entry.url).toBe("http://a");
    expect(selectInstance({ ...env, HANGAR_INSTANCE: "b" }, undefined).entry.url).toBe("http://b");
    expect(selectInstance(env, "b").entry.token).toBe("tb");
    expect(() => selectInstance(env, "c")).toThrow(/no instance named c/);
    expect(() => selectInstance(env, "out")).toThrow(/signed out of out; run hangar login/);
    const ci = { ...env, HANGAR_URL: "http://ci", HANGAR_TOKEN: "x" };
    expect(selectInstance(ci, undefined).entry).toEqual({ url: "http://ci", token: "x" });
    // --instance names a config entry and wins over the pair; one of the pair alone (HANGAR_URL is
    // set in every environment) leaves the config in charge.
    expect(selectInstance(ci, "b").entry.url).toBe("http://b");
    expect(selectInstance({ ...env, HANGAR_URL: "http://ci" }, undefined).entry).toEqual({ url: "http://a", token: "ta" });
    expect(selectInstance({ ...env, HANGAR_TOKEN: "x" }, undefined).entry.url).toBe("http://a");

    const instance = selectInstance(env, "b");
    instance.save({ ...instance.entry, token: "new" });
    expect(JSON.parse(readFileSync(configPath(env), "utf8")).instances.b.token).toBe("new");
  });

  it("signs out, keeping the instance, and instance use and remove change which one commands use", async () => {
    const env = { HANGAR_CONFIG: join(tempDir(), "config.json") };
    saveConfig(env.HANGAR_CONFIG, { current: "a", instances: { a: { url: "http://a", token: "ta" }, b: { url: "http://b", token: "tb" } } });
    expect((await cli(["logout"], { env })).out).toBe("signed out of a\nnext: hangar login, to sign in to a again\n");
    expect(loadConfig(env.HANGAR_CONFIG)).toEqual({ current: "a", instances: { a: { url: "http://a" }, b: { url: "http://b", token: "tb" } } });
    const signedOut = await cli(["list"], { env });
    expect([signedOut.code, signedOut.err]).toEqual([4, "error unauthorized: signed out of a; run hangar login to sign in again\n"]);
    expect(await cli(["logout", "zzz"], { env })).toMatchObject({ code: 3, err: "error not_found: this CLI knows no instance named zzz\n" });

    expect((await cli(["instance", "list"], { env })).out).toMatch(/^\s+NAME\s+URL\s+SIGNED IN\n\*\s+a\s+http:\/\/a\s+no\n\s+b\s+http:\/\/b\s+yes\n$/);
    expect((await cli(["instance", "use", "b"], { env })).out).toBe("now using b (http://b)\nnext: hangar list\n");
    expect(loadConfig(env.HANGAR_CONFIG).current).toBe("b");
    // Without a terminal, removing asks for --yes.
    expect(await cli(["instance", "remove", "b"], { env })).toMatchObject({ code: 2, err: expect.stringContaining("pass --yes when there is no terminal") });
    const removed = await cli(["instance", "remove", "b"], { env, answers: ["b"] });
    expect(removed).toMatchObject({ code: 0, out: "forgot b\nnext: hangar instance list (now using a)\n" });
    expect(removed.err).toContain("This forgets b (http://b) and your sign-in to it.\nType b to confirm: b\n");
    await cli(["instance", "remove", "a", "--yes"], { env });
    expect(loadConfig(env.HANGAR_CONFIG)).toEqual({ instances: {} });
    const none = await cli(["list"], { env });
    expect([none.code, none.err]).toEqual([4, "error unauthorized: not signed in to any Hangar instance; run hangar login <url>\n"]);
  });
});
