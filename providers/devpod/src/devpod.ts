import { spawn } from "node:child_process";
import { HangarError } from "@hangar/protocol";
import type { DevpodConfig } from "./config.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DevpodInvocation {
  command: string[];
  env: Record<string, string>;
}

export function invocation(config: DevpodConfig): DevpodInvocation {
  return {
    command: typeof config.binary === "string" ? [config.binary] : config.binary,
    env: config.devpodHome ? { DEVPOD_HOME: config.devpodHome } : {},
  };
}

/** Run devpod with `args`; global flags (context) go last, which the CLI accepts on every subcommand. */
export function runDevpod(inv: DevpodInvocation, args: string[], options: { stdin?: string; timeoutMs?: number; context?: string } = {}): Promise<RunResult> {
  const [bin, ...prefix] = inv.command;
  const full = [...prefix, ...args, ...(options.context ? ["--context", options.context] : [])];
  return new Promise((resolve, reject) => {
    const child = spawn(bin!, full, { env: { ...process.env, ...inv.env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 60_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new HangarError("backend_unavailable", `could not run ${bin}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.stdin ?? "");
  });
}

// Strip ANSI colors and timestamps from DevPod's log lines for error messages.
export const lastLines = (text: string, n = 3) =>
  text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .trim()
    .split("\n")
    .slice(-n)
    .join(" | ");

/** Inputs are written atomically into the workspace's /run/hangar tmpfs, where hangar environment boot waits. */
export const DELIVER_INPUTS = "umask 077; cat > /run/hangar/.inputs.tmp && mv /run/hangar/.inputs.tmp /run/hangar/inputs.json";
export const READ_BOOTSTRAP = "cat /run/hangar/bootstrap.json 2>/dev/null || true";

export const sshArgs = (workspace: string, user: string, command: string) => [
  "ssh",
  workspace,
  "--user",
  user,
  "--start-services=false",
  "--agent-forwarding=false",
  "--command",
  command,
];
