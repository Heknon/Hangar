import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:os";
import { appendLog } from "./step-log.ts";

export interface Identity {
  uid?: number;
  gid?: number;
}

export interface SpawnOptions extends Identity {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  logPath: string;
}

const live = new Set<ChildProcess>();

/** Spawn into its own process group with output appended to `logPath`. */
export function spawnLogged(options: SpawnOptions): ChildProcess {
  const [command, ...args] = options.argv;
  if (!command) throw new Error("empty command");
  const fd = openSync(options.logPath, "a", 0o640);
  try {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", fd, fd],
      detached: true,
      ...(options.uid === undefined ? {} : { uid: options.uid }),
      ...(options.gid === undefined ? {} : { gid: options.gid }),
    });
    live.add(child);
    child.on("exit", () => live.delete(child));
    child.on("error", (error) => {
      live.delete(child);
      appendLog(options.logPath, `hangar: could not start ${command}: ${error.message}`);
    });
    return child;
  } finally {
    closeSync(fd);
  }
}

/** Exit code of a child; signals map to 128 + n, spawn failures to 127. */
export function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => {
      resolve(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0));
    });
  });
}

export function run(options: SpawnOptions): Promise<number> {
  return exitCode(spawnLogged(options));
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

export async function stopChild(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = exitCode(child);
  signalGroup(child, "SIGTERM");
  const timer = setTimeout(() => signalGroup(child, "SIGKILL"), graceMs);
  await exited;
  clearTimeout(timer);
}

/** SIGTERM every live process group, SIGKILL whatever is left after `graceMs`. */
export async function terminateAll(graceMs: number): Promise<void> {
  await Promise.all([...live].map((child) => stopChild(child, graceMs)));
}
