import { spawn } from "node:child_process";
import { HangarError } from "@hangar/protocol";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one docker CLI invocation. The ssh provider swaps this for one that runs `ssh host docker ...`. */
export type Runner = (argv: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<RunResult>;

export function localRunner(bin = "docker"): Runner {
  return (argv, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, argv, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 60_000);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new HangarError("backend_unavailable", `could not run ${bin}: ${error.message}`));
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code: code ?? 128, stdout, stderr: signal ? `${stderr}\n${bin} killed by ${signal}` : stderr });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin ?? "");
    });
}
