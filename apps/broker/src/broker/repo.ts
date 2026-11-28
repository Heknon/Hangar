import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HangarError } from "@hangar/protocol";
import { REPO_SPEC_PATHS } from "@hangar/core";

const run = promisify(execFile);

export interface RepoFile {
  path: string;
  text: string;
}

/** Reads a repo's devcontainer file at a ref. `credential` is the user's token for the repo's host, if any. */
export interface RepoReader {
  read(repo: { url: string; ref?: string | undefined }, credential?: string): Promise<RepoFile | undefined>;
}

/** Shallow, checkout-less clone with the `git` CLI; the credential goes in via env config, never argv. */
export function gitRepoReader(): RepoReader {
  return {
    async read({ url, ref }, credential) {
      const dir = await mkdtemp(join(tmpdir(), "hangar-repo-"));
      const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
      if (credential) {
        const basic = Buffer.from(`oauth2:${credential}`).toString("base64");
        Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` });
      }
      try {
        const args = ["clone", "--quiet", "--depth", "1", ...(ref ? ["--branch", ref] : []), "--no-checkout", "--", url, dir];
        try {
          await run("git", args, { env, timeout: 120_000 });
        } catch (error) {
          const stderr = (error as { stderr?: string }).stderr?.trim().split("\n").at(-1) ?? String(error);
          throw new HangarError("backend_unavailable", `could not clone ${url}${ref ? `@${ref}` : ""}: ${stderr}`);
        }
        for (const path of REPO_SPEC_PATHS) {
          try {
            const { stdout } = await run("git", ["-C", dir, "show", `HEAD:${path}`], { env, maxBuffer: 1 << 20 });
            return { path, text: stdout };
          } catch {
            // not at this path
          }
        }
        return undefined;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** The credential name a repo URL's host is looked up under, e.g. `gitlab.internal`. */
export function repoHost(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return /^[^@]+@([^:]+):/.exec(url)?.[1];
  }
}
