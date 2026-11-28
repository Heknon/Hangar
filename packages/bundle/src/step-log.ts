import { appendFileSync, readFileSync } from "node:fs";

// Step logs under /run/hangar/logs: what a step and the commands it runs printed, for a person to read
// (their tail is in bootstrap.json and the environment's status). Hangar's own process log is the
// telemetry logger on stdout.

export function tailLines(path: string, count: number): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-count);
}

export function appendLog(path: string, line: string): void {
  appendFileSync(path, line.endsWith("\n") ? line : `${line}\n`);
}
