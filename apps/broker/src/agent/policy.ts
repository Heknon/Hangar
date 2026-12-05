import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentPolicy } from "./config.ts";

/** Why the agent's policy refuses `verb` on `provider`, or undefined when it allows it. */
export function refusal(policy: AgentPolicy, provider: string, verb: string): string | undefined {
  if (policy.providers && !policy.providers.includes(provider)) return `the agent's policy does not let calls use provider ${provider} (policy.providers)`;
  if (policy.deny.includes(verb)) return `the agent's policy refuses ${verb} (policy.deny)`;
  if (policy.allow && !policy.allow.includes(verb)) return `the agent's policy does not allow ${verb} (policy.allow)`;
  return undefined;
}

/**
 * One line of the agent's audit log: a call it ran, or refused. What was asked stays out (a run's command, a
 * create's spec): the call's id finds it in the control plane's own audit.
 */
export interface AgentAuditLine {
  ts: string;
  call: string;
  provider: string;
  verb: string;
  envId?: string;
  outcome: "ok" | "error" | "refused";
  code?: string;
  reason?: string;
  ms?: number;
}

/** The agent's audit log: JSON lines, appended (O_APPEND), never rewritten, readable by its owner only. */
export class AgentAuditLog {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  write(line: AgentAuditLine): void {
    appendFileSync(this.path, `${JSON.stringify(line)}\n`, { mode: 0o600, flag: "a" });
  }
}
