import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * A cloud provider's verbs whose work goes on after they answer (provisioning, stopping, a delete's cleanup): over
 * the CLI transport they run in a detached worker, so the caller is not held for minutes.
 */
export const LASTING = new Set(["create", "resume", "pause", "delete"]);

/** Where the CLI's workers log: the user's own state directory ($XDG_STATE_HOME/hangar, else ~/.local/state/hangar). */
export function workerLogPath(env: NodeJS.ProcessEnv, file: string): string {
  const base = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(base, "hangar", file);
}

/**
 * Opens the workers' log for appending, safely in a directory others might write to: the directory is made 0700 and
 * must be this user's own real directory, the file is opened without following a symlink (O_NOFOLLOW) and must be
 * a regular file this user owns. A file planted by someone else, or a link to one, is refused, never written.
 */
export function openWorkerLog(path: string): number {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const at = lstatSync(dir);
  if (!at.isDirectory() || (uid !== undefined && at.uid !== uid)) throw new Error(`the worker log's directory ${dir} is not this user's own directory`);
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) {
    closeSync(fd);
    throw new Error(`the worker log ${path} is not a file this user owns`);
  }
  return fd;
}

/**
 * A directory for this user's secrets (derived keys, known hosts, control sockets): made 0700 if missing, and used
 * only if it is a real directory (not a link) this user owns that no one else can enter. One someone else made
 * first, or left open, is refused, never used.
 */
export function privateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  const at = lstatSync(dir);
  if (!at.isDirectory() || (uid !== undefined && at.uid !== uid)) throw new Error(`${dir} is not this user's own directory; refusing to keep keys there`);
  if ((at.mode & 0o077) !== 0) throw new Error(`${dir} is open to other users (mode ${(at.mode & 0o777).toString(8)}); make it 0700 or choose another state directory`);
  return dir;
}

/**
 * Writes a file of a private directory (privateDir) without following a link: a new file opened O_EXCL|O_NOFOLLOW,
 * 0600, beside it, then renamed over it (a rename replaces a link, never writes through it).
 */
export function writePrivateFile(path: string, content: string): void {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** The default private state directory of a provider: under the user's own state directory ($XDG_STATE_HOME/hangar). */
export const stateDirPath = (env: NodeJS.ProcessEnv, name: string): string => workerLogPath(env, name);

/**
 * Runs `command` detached with `input` on its stdin and answers the first line it writes: the CLI transport's
 * caller gets the answer at once, and the worker carries on (its log is `logFile`) after this process exits.
 */
export async function detached(command: readonly string[], input: string, env: NodeJS.ProcessEnv, logFile: string): Promise<string> {
  const [bin, ...args] = command;
  const log = openWorkerLog(logFile);
  const child = spawn(bin!, args, { env, detached: true, stdio: ["pipe", "pipe", log] });
  closeSync(log);
  child.stdin!.on("error", () => {});
  child.stdin!.end(input);
  return new Promise((resolve, reject) => {
    let out = "";
    const done = (fn: () => void) => {
      child.stdout!.removeAllListeners("data");
      child.removeAllListeners("exit");
      child.stdout!.destroy();
      child.unref();
      fn();
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const end = out.indexOf("\n");
      if (end >= 0) done(() => resolve(out.slice(0, end)));
    });
    child.on("error", (error) => done(() => reject(error)));
    child.on("exit", (code) => done(() => reject(new Error(`the provider's worker exited ${code} without answering (its log: ${logFile})`))));
  });
}
