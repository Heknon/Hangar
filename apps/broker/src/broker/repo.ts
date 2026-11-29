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
          throw cloneError(url, ref, (error as { stderr?: string }).stderr ?? String(error));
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

/**
 * Why a clone failed, as one sentence with what to do next, by what git said: never its own output,
 * which is for git's users, not the console's. The path points the form at the field to fix.
 */
export function cloneError(url: string, ref: string | undefined, stderr: string): HangarError {
  // A user name or token in the URL never goes into a message.
  const what = `Hangar could not read ${withoutUserinfo(url)}`;
  if (ref && /Remote branch .* not found|couldn't find remote ref/i.test(stderr)) {
    return new HangarError("not_found", `${what}: it has no branch or tag ${ref}. Check the ref, or leave it empty for the default branch.`, { path: "repo.ref" });
  }
  if (/could not read Username|Authentication failed|terminal prompts disabled|returned error: 40[13]|Permission denied/i.test(stderr)) {
    return new HangarError("forbidden", `${what}: it needs a sign-in Hangar does not have for that host. Connect your account for it under Account, or check that you can open the repository.`, { path: "repo.url" });
  }
  if (/not found|does not exist|does not appear to be a git repository|returned error: 404/i.test(stderr)) {
    return new HangarError("not_found", `${what}: there is no repository there. Check the URL, and that your account can see it.`, { path: "repo.url" });
  }
  if (/Could not resolve host|unable to access|Connection refused|timed out|Failed to connect/i.test(stderr)) {
    return new HangarError("backend_unavailable", `${what}: its Git server did not answer. Check the URL, or try again in a moment.`, { path: "repo.url" });
  }
  return new HangarError("backend_unavailable", `${what}: Git refused the clone. Check the URL and ref, or create it without the repo's own config.`, { path: "repo.url" });
}

/** Query parameters forges take a token in. */
const TOKEN_PARAMS = ["private_token", "access_token", "token"];
/** Schemes over ssh, where a user name (`git@`) is no secret. */
const SSH_SCHEME = /^(ssh|git\+ssh|ssh\+git):$/;

/**
 * `url` without a credential in it, by the same rule `refuseRepoCredentials` refuses one: no password, no
 * token query parameter, and no user name outside ssh (over ssh, `git@` is who to log in as, not a secret,
 * and the URL does not work without it). As far as it parses as a URL; anything else (`git@host:path`) as
 * it is.
 */
export function withoutUserinfo(url: string): string {
  try {
    const parsed = new URL(url);
    const tokens = TOKEN_PARAMS.filter((name) => parsed.searchParams.has(name));
    const user = parsed.username && !SSH_SCHEME.test(parsed.protocol);
    if (!user && !parsed.password && !tokens.length) return url;
    if (user) parsed.username = "";
    parsed.password = "";
    for (const name of tokens) parsed.searchParams.delete(name);
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * A repo URL with a credential in it (`https://user:token@host/…`, or a password in any scheme) is refused:
 * it would be stored with the environment and shown wherever the repo is. The token belongs in a repo
 * credential, which Hangar keeps secret and uses for that host. `git@host:` and `ssh://git@host/` (a user
 * name only, over ssh) are fine.
 */
export function refuseRepoCredentials(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  // Any user name outside ssh (https, git+https, http) is a credential, as is any password or token parameter.
  const token = TOKEN_PARAMS.some((name) => parsed.searchParams.has(name));
  if (parsed.password || token || (parsed.username && !SSH_SCHEME.test(parsed.protocol))) {
    throw new HangarError(
      "invalid_spec",
      "The Git URL has a user name or token in it. Remove it, and save the token as a repo credential for that host under Account instead; Hangar uses it to clone.",
      { path: "repo.url" },
    );
  }
}

/** The credential name a repo URL's host is looked up under, e.g. `gitlab.internal`. */
export function repoHost(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return /^[^@]+@([^:]+):/.exec(url)?.[1];
  }
}
