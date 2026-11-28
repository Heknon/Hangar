import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "../testkit.ts";
import { gitRepoReader, repoHost } from "./repo.ts";

it("reads the first devcontainer file at a ref with the git CLI", async () => {
  const dir = tempDir();
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, ".devcontainer"));
  writeFileSync(join(dir, ".devcontainer/devcontainer.json"), '{ "image": "registry.internal/x:1" }');
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const reader = gitRepoReader();
  expect(await reader.read({ url: `file://${dir}`, ref: "main" })).toEqual({
    path: ".devcontainer/devcontainer.json",
    text: '{ "image": "registry.internal/x:1" }',
  });
  await expect(reader.read({ url: `file://${dir}`, ref: "nope" })).rejects.toMatchObject({ code: "backend_unavailable" });
  expect(repoHost("https://gitlab.internal/a/b.git")).toBe("gitlab.internal");
  expect(repoHost("git@github.com:a/b.git")).toBe("github.com");
});
