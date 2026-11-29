import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type { EnvironmentForgeToken } from "@hangar/protocol";
import { credentialAgent, forgeEnv, forgePaths, ghHosts, GIT_CREDENTIAL_HELPER, glabConfig, includeInSystemGitconfig, nextDelay, writeForgeFiles } from "./forge.ts";

const temp = () => mkdtempSync(join(tmpdir(), "hangar-forge-"));
const items: EnvironmentForgeToken[] = [
  { host: "gitlab.test", kind: "gitlab", token: "glo-one", username: "oauth2", account: "alice-gl", apiHost: "gitlab.test", expiresAt: "2026-11-01T12:00:00.000Z" },
  { host: "github.test", kind: "github", token: "gho-one", username: "x-access-token", account: "alice-gh" },
];
const tools = join(import.meta.dirname, "..", "dist", "opt", "hangar", "tools", "bin");

function helperIn(dir: string): string {
  const path = join(dir, "git-credential-hangar");
  writeFileSync(path, GIT_CREDENTIAL_HELPER, { mode: 0o755 });
  return path;
}

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** The broker's credentials endpoint; `answer` decides each response (`{ items }` bodies are forge tokens). */
async function fakeBroker(answer: (token: string | undefined, path: string) => { status: number; body: unknown }) {
  const server = createServer((req, res) => {
    const answered = answer(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1], req.url ?? "");
    const items = (answered.body as { items?: unknown }).items;
    const { status, body } = items && req.url === "/v1/environment/credentials" ? { ...answered, body: { forges: items, ...(answered.body as { artifactory?: unknown }) } } : answered;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("forge files", () => {
  it("writes gh, glab and git files in their formats, private to the user", () => {
    expect(ghHosts(items)).toBe(
      `"github.test":\n    users:\n        "alice-gh":\n            oauth_token: "gho-one"\n    git_protocol: https\n    oauth_token: "gho-one"\n    user: "alice-gh"\n`,
    );
    expect(glabConfig(items)).toBe(
      `check_update: false\ngit_protocol: https\nhosts:\n    "gitlab.test":\n        token: "glo-one"\n        api_host: "gitlab.test"\n        git_protocol: https\n        api_protocol: https\n        is_oauth2: "true"\n        user: "alice-gl"\n`,
    );
    expect(glabConfig([])).toBe("check_update: false\ngit_protocol: https\nhosts: {}\n");

    const paths = forgePaths(join(temp(), "forge"));
    writeForgeFiles(paths, items, "/opt/hangar/bin/git-credential-hangar", undefined);
    const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
    expect([paths.dir, paths.gh, paths.glab].map(mode)).toEqual(["700", "700", "700"]);
    for (const file of [join(paths.gh, "hosts.yml"), join(paths.gh, "config.yml"), join(paths.glab, "config.yml"), paths.credentials, paths.gitconfig]) expect(mode(file)).toBe("600");
    expect(readFileSync(paths.credentials, "utf8")).toBe("gitlab.test\toauth2\tglo-one\ngithub.test\tx-access-token\tgho-one\n");
    expect(readFileSync(paths.gitconfig, "utf8")).toBe(
      `[credential "https://gitlab.test"]\n\thelper = /opt/hangar/bin/git-credential-hangar\n[credential "https://github.test"]\n\thelper = /opt/hangar/bin/git-credential-hangar\n`,
    );
  });

  it("exports per-host helpers after inherited git config, plus the include, and no token variables", () => {
    const paths = forgePaths("/run/hangar/forge");
    const env = forgeEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" }, paths, "/h", ["gitlab.test"]);
    expect(env).toEqual({
      GH_CONFIG_DIR: "/run/hangar/forge/gh",
      GLAB_CONFIG_DIR: "/run/hangar/forge/glab",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_1: "credential.https://gitlab.test.helper",
      GIT_CONFIG_VALUE_1: "/h",
      GIT_CONFIG_KEY_2: "include.path",
      GIT_CONFIG_VALUE_2: "/run/hangar/forge/gitconfig",
    });
  });

  it("adds the include to the system gitconfig once, keeping what the image had", () => {
    const path = join(temp(), "gitconfig");
    writeFileSync(path, "[core]\n\tautocrlf = false");
    includeInSystemGitconfig(path, "/run/hangar/forge/gitconfig");
    includeInSystemGitconfig(path, "/run/hangar/forge/gitconfig");
    expect(readFileSync(path, "utf8")).toBe("[core]\n\tautocrlf = false\n# Added by hangar-init: forge credentials from the credential agent.\n[include]\n\tpath = /run/hangar/forge/gitconfig\n");
  });

  it("the git credential helper answers get over https for known hosts only", () => {
    const dir = temp();
    const helper = helperIn(dir);
    const paths = forgePaths(join(dir, "forge"));
    writeForgeFiles(paths, items, helper, undefined);
    const ask = (input: string, op = "get") => execFileSync(helper, [op], { input, env: { PATH: process.env.PATH ?? "", HANGAR_FORGE_CREDENTIALS: paths.credentials } }).toString();
    expect(ask("protocol=https\nhost=github.test\n\n")).toBe("username=x-access-token\npassword=gho-one\n");
    expect(ask("protocol=https\nhost=gitlab.test\npath=a/b.git\n\n")).toBe("username=oauth2\npassword=glo-one\n");
    expect(ask("protocol=http\nhost=gitlab.test\n\n")).toBe("");
    expect(ask("protocol=https\nhost=other.test\n\n")).toBe("");
    expect(ask("protocol=https\nhost=gitlab.test\nusername=oauth2\npassword=x\n\n", "store")).toBe("");
  });

  it("git itself finds the helper through the exported env and through the include for hosts connected later", () => {
    const dir = temp();
    const helper = helperIn(dir);
    const paths = forgePaths(join(dir, "forge"));
    writeForgeFiles(paths, items, helper, undefined);
    const env = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", HANGAR_FORGE_CREDENTIALS: paths.credentials, ...forgeEnv({}, paths, helper, ["gitlab.test"]) };
    const fill = (host: string) => execFileSync("git", ["credential", "fill"], { input: `protocol=https\nhost=${host}\n\n`, env, cwd: dir }).toString();
    expect(fill("gitlab.test")).toContain("username=oauth2\npassword=glo-one\n");
    expect(fill("github.test")).toContain("username=x-access-token\npassword=gho-one\n");
  });

  it.skipIf(!existsSync(join(tools, "gh")))("gh hands T3 Code the token from its config dir, per host", () => {
    const paths = forgePaths(join(temp(), "forge"));
    writeForgeFiles(paths, items, "/h", undefined);
    const gh = spawnSync(join(tools, "gh"), ["auth", "token", "--hostname", "github.test"], { env: { PATH: "/usr/bin:/bin", HOME: temp(), GH_CONFIG_DIR: paths.gh }, encoding: "utf8" });
    expect([gh.status, gh.stdout.trim()]).toEqual([0, "gho-one"]);
    const glab = spawnSync(join(tools, "glab"), ["config", "get", "token", "--host", "gitlab.test"], { env: { PATH: "/usr/bin:/bin", HOME: temp(), GLAB_CONFIG_DIR: paths.glab }, encoding: "utf8" });
    expect([glab.status, glab.stdout.trim()]).toEqual([0, "glo-one"]);
  });
});

describe("credential agent", () => {
  it("fetches and writes tokens, refreshes them, and keeps the last good files through a broker outage", async () => {
    let answer = { status: 200, body: { items } as unknown };
    const seen: (string | undefined)[] = [];
    const url = await fakeBroker((token) => (seen.push(token), answer));
    const paths = forgePaths(join(temp(), "forge"));
    const reports: { lastRefreshAt?: string; hosts: string[]; error?: string }[] = [];
    let now = Date.parse("2026-11-01T10:00:00Z");
    const agent = credentialAgent({ access: { url, token: "hgv_env" }, paths, helper: "/h", owner: undefined, onReport: (r) => reports.push(r), log: () => {}, now: () => now, initialRetryMs: 1 });

    expect((await agent.start()).map((i) => i.host)).toEqual(["gitlab.test", "github.test"]);
    expect(seen).toEqual(["hgv_env"]);
    expect(readFileSync(paths.credentials, "utf8")).toContain("glo-one");
    expect(reports.at(-1)).toEqual({ lastRefreshAt: "2026-11-01T10:00:00.000Z", hosts: ["gitlab.test", "github.test"] });

    answer = { status: 200, body: { items: [{ ...items[0]!, token: "glo-two" }] } };
    now += 60_000;
    expect(await agent.refresh()).toBe(true);
    expect(readFileSync(paths.credentials, "utf8")).toBe("gitlab.test\toauth2\tglo-two\n");
    expect(readFileSync(join(paths.gh, "hosts.yml"), "utf8")).toBe("");

    answer = { status: 503, body: { error: { message: "broker restarting" } } };
    expect(await agent.refresh()).toBe(false);
    expect(readFileSync(paths.credentials, "utf8")).toBe("gitlab.test\toauth2\tglo-two\n");
    expect(reports.at(-1)).toEqual({ lastRefreshAt: "2026-11-01T10:01:00.000Z", hosts: ["gitlab.test"], error: "the broker answered 503: broker restarting" });
    agent.stop();
  });

  it("hands the Artifactory credential to its hook, and falls back to forge-tokens on an older broker", async () => {
    const artifactory = { url: "https://a.corp/artifactory", username: "alice", token: "art-1", expiresAt: "2026-11-01T10:03:00Z" };
    const seen: (typeof artifactory | undefined)[] = [];
    const paths: string[] = [];
    const url = await fakeBroker((_, path) => (paths.push(path), { status: 200, body: { items, artifactory } }));
    const agent = credentialAgent({ access: { url, token: "hgv_env" }, paths: forgePaths(join(temp(), "forge")), helper: "/h", owner: undefined, onReport: () => {}, log: () => {}, onArtifactory: (a) => void seen.push(a as typeof artifactory) });
    await agent.start();
    expect(seen).toEqual([artifactory]);
    expect(agent.artifactory).toEqual(artifactory);
    expect(paths).toEqual(["/v1/environment/credentials"]);
    agent.stop();

    const legacy = await fakeBroker((_, path) => (path === "/v1/environment/credentials" ? { status: 404, body: { error: { code: "not_found", message: "no route" } } } : { status: 200, body: { items } }));
    const old = credentialAgent({ access: { url: legacy, token: "hgv_env" }, paths: forgePaths(join(temp(), "forge")), helper: "/h", owner: undefined, onReport: () => {}, log: () => {}, onArtifactory: (a) => void seen.push(a as typeof artifactory) });
    expect((await old.start()).map((i) => i.host)).toEqual(["gitlab.test", "github.test"]);
    expect(seen.at(-1)).toBeUndefined();
    old.stop();
    expect(nextDelay([artifactory], Date.parse("2026-11-01T10:00:00Z"))).toBe(60_000);
  });

  it("gives up quickly at start when the broker is unreachable, without failing", async () => {
    const paths = forgePaths(join(temp(), "forge"));
    const reports: { error?: string }[] = [];
    const agent = credentialAgent({ access: { url: "http://127.0.0.1:1", token: "hgv_x" }, paths, helper: "/h", owner: undefined, onReport: (r) => reports.push(r), log: () => {}, initialAttempts: 2, initialRetryMs: 1 });
    expect(await agent.start()).toEqual([]);
    expect(reports).toHaveLength(2);
    expect(reports[0]!.error).toMatch(/cannot reach the broker/);
    agent.stop();
  });

  it("fetches every five minutes, and two minutes before the earliest expiry when that is sooner", () => {
    const now = Date.parse("2026-11-01T10:00:00Z");
    expect(nextDelay([], now)).toBe(300_000);
    expect(nextDelay([{ ...items[0]!, expiresAt: "2026-11-01T10:04:00Z" }], now)).toBe(120_000);
    expect(nextDelay([{ ...items[0]!, expiresAt: "2026-11-01T10:01:00Z" }], now)).toBe(15_000);
    expect(nextDelay([{ ...items[0]!, expiresAt: "2026-11-02T10:00:00Z" }], now)).toBe(300_000);
  });
});
