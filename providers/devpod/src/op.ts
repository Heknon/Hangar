import { text } from "node:stream/consumers";
import { writeFileSync } from "node:fs";
import { DELIVER_INPUTS, lastLines, runDevpod, sshArgs, type DevpodInvocation } from "./devpod.ts";

/**
 * Detached worker for the slow part of create and start: `devpod up`, then deliver inputs.json over
 * `devpod ssh`. Inputs (with secrets) arrive on stdin and stay in memory. Progress goes to op.json.
 * It runs as `hangar provider worker devpod` (the same binary as the provider), or from source as
 * op-main.ts.
 */
export interface OpRequest {
  invocation: DevpodInvocation;
  context?: string;
  upArgs: string[];
  workspace: string;
  user: string;
  inputs: string;
  opFile: string;
  timeoutMs: number;
}

export interface OpRecord {
  kind: "up";
  pid: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

/** Read the request on stdin, run it, and record how it went. */
export async function runOp(): Promise<void> {
  const request = JSON.parse(await text(process.stdin)) as OpRequest;
  const record: OpRecord = { kind: "up", pid: process.pid, startedAt: new Date().toISOString() };
  const ctx = request.context ? { context: request.context } : {};
  try {
    const up = await runDevpod(request.invocation, request.upArgs, { timeoutMs: request.timeoutMs, ...ctx });
    if (up.code !== 0) throw new Error(`devpod up exited ${up.code}: ${lastLines(up.stderr || up.stdout)}`);
    const deliver = await runDevpod(request.invocation, sshArgs(request.workspace, request.user, DELIVER_INPUTS), { stdin: request.inputs, timeoutMs: 120_000, ...ctx });
    if (deliver.code !== 0) throw new Error(`delivering inputs failed: ${lastLines(deliver.stderr)}`);
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
  }
  record.finishedAt = new Date().toISOString();
  writeFileSync(request.opFile, JSON.stringify(record));
}
