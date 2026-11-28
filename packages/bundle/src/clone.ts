import { chownSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HangarError } from "@hangar/protocol";
import { appendLog } from "./step-log.ts";
import { run, type Identity } from "./proc.ts";

export interface CloneOptions extends Identity {
  url: string;
  ref?: string;
  dir: string;
  env: Record<string, string>;
  logPath: string;
  /** Where the askpass helper goes; must be on tmpfs. */
  runDir: string;
  credential?: { username: string; secretFile: string };
  /** A git credential helper to clone with instead (the forge agent's); askpass is the fallback. */
  helper?: string;
}

export const ASKPASS = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "$HANGAR_GIT_USERNAME" ;;
  *) cat "$HANGAR_GIT_SECRET_FILE" ;;
esac
`;

/** argv lists for cloning `url` at `ref`; commit SHAs are checked out after a full clone. The image's own helpers are never asked. */
export function cloneCommands(url: string, ref: string | undefined, dir: string, helper?: string): string[][] {
  const base = ["git", "-c", "credential.helper=", ...(helper ? ["-c", `credential.helper=${helper}`] : []), "clone"];
  if (ref && /^[0-9a-f]{7,40}$/.test(ref)) {
    return [
      [...base, "--", url, dir],
      ["git", "-C", dir, "checkout", "--detach", ref],
    ];
  }
  return [[...base, ...(ref ? ["--branch", ref] : []), "--", url, dir]];
}

export async function cloneRepo(options: CloneOptions): Promise<"cloned" | "present"> {
  if (existsSync(join(options.dir, ".git"))) {
    appendLog(options.logPath, `${options.dir} already has a checkout; not cloning`);
    return "present";
  }
  const common = { env: options.env, cwd: "/", logPath: options.logPath, uid: options.uid, gid: options.gid };
  const hasGit = await run({ ...common, argv: ["/bin/sh", "-c", "command -v git"] });
  if (hasGit !== 0) {
    throw new HangarError(
      "invalid_spec",
      "git is not installed in the image, so the repo cannot be cloned; add git to the image or pre-populate workspaceFolder",
    );
  }
  const env = { ...options.env, GIT_TERMINAL_PROMPT: "0" };
  const askpass = join(options.runDir, "git-askpass");
  if (options.credential && !options.helper) {
    writeFileSync(askpass, ASKPASS, { mode: 0o500 });
    if (options.uid !== undefined) chownSync(askpass, options.uid, options.gid ?? options.uid);
    Object.assign(env, {
      GIT_ASKPASS: askpass,
      HANGAR_GIT_USERNAME: options.credential.username,
      HANGAR_GIT_SECRET_FILE: options.credential.secretFile,
    });
  }
  try {
    for (const argv of cloneCommands(options.url, options.ref, options.dir, options.helper)) {
      appendLog(options.logPath, `$ ${argv.join(" ")}`);
      const code = await run({ ...common, env, argv });
      if (code !== 0) throw new HangarError("internal", `${argv.includes("clone") ? `git clone ${options.url}` : `git checkout ${options.ref}`} exited with ${code}`);
    }
  } finally {
    rmSync(askpass, { force: true });
  }
  return "cloned";
}
