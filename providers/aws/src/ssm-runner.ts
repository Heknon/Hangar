import { randomUUID } from "node:crypto";
import { HangarError } from "@islet/protocol";
import type { Runner } from "@islet/provider-docker";
import type { AwsApi } from "./api.ts";
import { openAnswer, sealRequest } from "./seal.ts";
import { COMMAND_CHUNK } from "./scripts.ts";

/** Statuses after which a command's invocation changes no more. */
const DONE = new Set(["Success", "Failed", "Cancelled", "TimedOut", "Undeliverable", "Terminated", "DeliveryTimedOut", "ExecutionTimedOut"]);

/** islet-ssm-exec's refusal, if it is the one word it writes; otherwise "unreadable". */
export const helperWord = (text: string): string => (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(text) ? text : "unreadable");

export interface SsmRunnerOptions {
  api: AwsApi;
  instanceId: string;
  pollMs: number;
  /** The longest one command may run on the instance. */
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
  /** The instance's public key, kept per instance (the provider holds one cache for all its runners). */
  keys?: Map<string, string>;
}

/**
 * A docker CLI on an EC2 instance, over SSM Run Command (AWS-RunShellScript): each call is a sealed request to
 * islet-ssm-exec (seal.ts, scripts.ts), so the command history holds neither the arguments (labels, the spec)
 * nor what goes on stdin (inputs.json, with the secrets), nor the answer.
 */
export function ssmRunner(options: SsmRunnerOptions): Runner & { publicKey(): Promise<string> } {
  const { api, instanceId } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const keys = options.keys ?? new Map<string, string>();

  /** One shell command on the instance, waited for; its stdout's first line. */
  const command = async (line: string, timeoutMs: number): Promise<string> => {
    const timeoutSec = Math.max(30, Math.ceil(timeoutMs / 1000));
    const id = await api.sendCommand(instanceId, [line], timeoutSec);
    const deadline = Date.now() + timeoutMs + 60_000;
    for (;;) {
      await sleep(options.pollMs);
      const result = await api.commandResult(id, instanceId);
      if (result && DONE.has(result.status)) {
        const out = result.stdout.split("\n").find((l) => l.startsWith("ISLET1 "));
        if (!out) throw new HangarError("backend_unavailable", `a command on the instance ended ${result.status} without an answer`, { retryable: true });
        // The helper answers one word (usage, refused, an exception's class): anything else is not relayed, since the
        // instance is not trusted with what reaches the broker's status and logs.
        if (out.startsWith("ISLET1 ERR ")) throw new HangarError("backend_unavailable", `the instance refused a command (${helperWord(out.slice("ISLET1 ERR ".length).trim())})`, { retryable: false });
        return out;
      }
      if (Date.now() > deadline) throw new HangarError("backend_unavailable", "a command on the instance did not finish in time", { retryable: true });
    }
  };

  const publicKey = async (): Promise<string> => {
    const held = keys.get(instanceId);
    if (held) return held;
    const out = await command("islet-ssm-exec --pubkey", 60_000);
    const pem = Buffer.from(out.slice("ISLET1 KEY ".length).trim(), "base64").toString("utf8");
    if (!pem.includes("PUBLIC KEY")) throw new HangarError("backend_unavailable", "the instance has no sealing key yet", { retryable: true });
    keys.set(instanceId, pem);
    return pem;
  };

  const runner = (async (argv, opts = {}) => {
    const id = randomUUID();
    const timeoutMs = Math.min(opts.timeoutMs ?? options.timeoutMs, options.timeoutMs);
    const sealed = sealRequest(await publicKey(), { id, argv: argv[0] === "islet-disk" ? argv : ["islet-docker", ...argv], stdin: opts.stdin, timeoutSec: Math.ceil(timeoutMs / 1000) });
    let first: string;
    if (sealed.blob.length <= COMMAND_CHUNK) {
      first = await command(`islet-ssm-exec ${sealed.blob}`, timeoutMs);
    } else {
      for (let i = 0; i * COMMAND_CHUNK < sealed.blob.length; i++) await command(`islet-ssm-exec --stage ${id} ${i} ${sealed.blob.slice(i * COMMAND_CHUNK, (i + 1) * COMMAND_CHUNK)}`, 60_000);
      first = await command(`islet-ssm-exec --run ${id}`, timeoutMs);
    }
    const match = /^ISLET1 (\d+) (\S*)/.exec(first);
    if (!match) throw new HangarError("backend_unavailable", "the instance answered in a form this provider does not read", { retryable: true });
    let text = match[2]!;
    for (let part = 1; part < Number(match[1]); part++) text += (await command(`islet-ssm-exec --chunk ${id} ${part}`, 60_000)).slice("ISLET1 PART ".length).trim();
    try {
      return openAnswer(sealed.reply, Buffer.from(text, "base64"));
    } catch {
      throw new HangarError("backend_unavailable", "the instance's answer could not be opened", { retryable: true });
    }
  }) as Runner & { publicKey(): Promise<string> };
  runner.publicKey = publicKey;
  return runner;
}
