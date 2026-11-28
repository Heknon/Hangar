import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "../testkit.ts";
import { cloneError, gitRepoReader, repoHost } from "./repo.ts";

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
  // A clone that fails says why in one sentence with a next step, pointing at the field to fix.
  await expect(reader.read({ url: `file://${dir}`, ref: "nope" })).rejects.toMatchObject({
    code: "not_found",
    path: "repo.ref",
    message: `Hangar could not read file://${dir}: it has no branch or tag nope. Check the ref, or leave it empty for the default branch.`,
  });
  await expect(reader.read({ url: `file://${dir}-missing` })).rejects.toMatchObject({ code: "not_found", path: "repo.url", message: expect.stringMatching(/there is no repository there\. Check the URL/) });
  await expect(reader.read({ url: "https://git.invalid/a/b.git" })).rejects.toMatchObject({ path: "repo.url", message: expect.not.stringMatching(/fatal:/) });
  expect(repoHost("https://gitlab.internal/a/b.git")).toBe("gitlab.internal");
  expect(repoHost("git@github.com:a/b.git")).toBe("github.com");
});

it("says a clone that needs a sign-in needs one, and where to give it", () => {
  const error = cloneError("https://gitlab.internal/a/b.git", undefined, "fatal: could not read Username for 'https://gitlab.internal': terminal prompts disabled");
  expect([error.code, error.path]).toEqual(["forbidden", "repo.url"]);
  expect(error.message).toBe("Hangar could not read https://gitlab.internal/a/b.git: it needs a sign-in Hangar does not have for that host. Connect your account for it under Account, or check that you can open the repository.");
});
