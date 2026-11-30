import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { parsePasswd } from "../user.ts";

const executable = (path: string | undefined): path is string => {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const onPath = (name: string, path = process.env.PATH ?? "/usr/bin:/bin"): string | undefined =>
  path.split(":").filter(Boolean).map((dir) => `${dir}/${name}`).find(executable);

/**
 * The user's login shell: $SHELL, else the passwd entry for this uid, else bash, else sh. A uid the image
 * does not know (a platform-assigned one) has no entry, so it gets bash or sh.
 */
export function loginShell(env: NodeJS.ProcessEnv = process.env, passwd = "/etc/passwd", uid = process.getuid?.()): string {
  if (executable(env.SHELL)) return env.SHELL;
  if (existsSync(passwd)) {
    try {
      const entry = parsePasswd(readFileSync(passwd, "utf8")).find((user) => user.uid === uid);
      if (entry && executable(entry.shell) && !/(nologin|false)$/.test(entry.shell)) return entry.shell;
    } catch {
      // unreadable: fall through
    }
  }
  return ["/bin/bash", "/usr/bin/bash", "/bin/sh"].find(executable) ?? "/bin/sh";
}
