import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { ASKPASS, cloneCommands, cloneRepo } from "./clone.ts";

const temp = () => mkdtempSync(join(tmpdir(), "hangar-clone-"));

describe("clone", () => {
  it("uses --branch for names and a detached checkout for commit SHAs, never a credential in the URL", () => {
    expect(cloneCommands("https://gitlab.example.com/a/b.git", "v1.2", "/w")).toEqual([
      ["git", "-c", "credential.helper=", "clone", "--branch", "v1.2", "--", "https://gitlab.example.com/a/b.git", "/w"],
    ]);
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(cloneCommands("https://x/y.git", sha, "/w")).toEqual([
      ["git", "-c", "credential.helper=", "clone", "--", "https://x/y.git", "/w"],
      ["git", "-C", "/w", "checkout", "--detach", sha],
    ]);
    expect(cloneCommands("https://x/y.git", undefined, "/w", "/opt/hangar/bin/git-credential-hangar")).toEqual([
      ["git", "-c", "credential.helper=", "-c", "credential.helper=/opt/hangar/bin/git-credential-hangar", "clone", "--", "https://x/y.git", "/w"],
    ]);
  });

  it("askpass answers the username prompt and reads the token from the secret file", () => {
    const dir = temp();
    writeFileSync(join(dir, "askpass"), ASKPASS, { mode: 0o700 });
    writeFileSync(join(dir, "token"), "glpat-xyz", { mode: 0o400 });
    const env = { ...process.env, HANGAR_GIT_USERNAME: "oauth2", HANGAR_GIT_SECRET_FILE: join(dir, "token") };
    expect(execFileSync(join(dir, "askpass"), ["Username for 'https://gitlab.example.com': "], { env }).toString()).toBe("oauth2\n");
    expect(execFileSync(join(dir, "askpass"), ["Password for 'https://oauth2@gitlab.example.com': "], { env }).toString()).toBe("glpat-xyz");
  });

  it("clones once and leaves an existing checkout alone", async () => {
    const origin = temp();
    const git = (...args: string[]) => execFileSync("git", ["-C", origin, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(origin, "README.md"), "hi\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const runDir = temp();
    const dir = join(temp(), "repo");
    const logPath = join(runDir, "clone.log");
    const options = { url: origin, ref: "main", dir, env: { PATH: process.env.PATH ?? "" , HOME: runDir }, logPath, runDir, credential: { username: "oauth2", secretFile: join(runDir, "nope") } };
    expect(await cloneRepo(options)).toBe("cloned");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("hi\n");
    expect(await cloneRepo(options)).toBe("present");
    expect(() => readFileSync(join(runDir, "git-askpass"))).toThrow();
  });
});
