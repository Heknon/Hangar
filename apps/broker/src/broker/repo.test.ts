import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { tempDir } from "../testkit.ts";
import { cloneError, gitRepoReader, refuseRepoCredentials, repoHost, withoutUserinfo } from "./repo.ts";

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

it("never puts a credential from the URL into a clone error, and refuses a URL that carries one", () => {
  const error = cloneError("https://alice:glpat-s3cr3t@gitlab.internal/a/b.git", undefined, "fatal: repository not found");
  expect(error.message).not.toMatch(/alice|glpat-s3cr3t/);
  expect(error.message).toContain("https://gitlab.internal/a/b.git");
  expect(() => refuseRepoCredentials("https://oauth2:glpat-s3cr3t@gitlab.internal/a/b.git")).toThrow(expect.objectContaining({ code: "invalid_spec", path: "repo.url", message: expect.stringContaining("repo credential") }));
  expect(() => refuseRepoCredentials("https://alice@gitlab.internal/a/b.git")).toThrow(/user name or token/);
  expect(() => refuseRepoCredentials("ssh://git:pw@host/a.git")).toThrow(/user name or token/);
  // Any user name outside ssh is a credential (git+https too), as is a token query parameter.
  for (const bad of ["git+https://alice@host/a.git", "http://ci@host/a.git", "https://host/a.git?private_token=glpat-x", "https://host/a.git?access_token=x", "https://host/a.git?token=x"]) {
    expect(() => refuseRepoCredentials(bad), bad).toThrow(/user name or token/);
  }
  for (const fine of ["https://gitlab.internal/a/b.git", "git@github.com:a/b.git", "ssh://git@host/a.git", "git+ssh://git@host/a.git", "https://host/a.git?ref=main"]) expect(() => refuseRepoCredentials(fine), fine).not.toThrow();
  expect(withoutUserinfo("https://u:p@h/x.git")).toBe("https://h/x.git");
  expect(withoutUserinfo("https://h/x.git?private_token=glpat-x&ref=main")).toBe("https://h/x.git?ref=main");
  // Over ssh the user name is who to log in as: kept, the URL does not work without it.
  for (const ssh of ["ssh://git@github.com/a/b.git", "git+ssh://git@host/a.git", "git@github.com:a/b.git"]) expect(withoutUserinfo(ssh), ssh).toBe(ssh);
  expect(withoutUserinfo("ssh://git:pw@host/a.git")).toBe("ssh://git@host/a.git");
});

