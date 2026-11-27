import { mkdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { HangarError } from "@hangar/protocol";
import { ACTIVITY_POLL_MS, pollActivity } from "./activity.ts";
import { bootstrap, StepFailed } from "./bootstrap.ts";
import { parseInputs, type Inputs } from "./inputs.ts";
import { bundlePaths } from "./paths.ts";
import { terminateAll } from "./proc.ts";
import { createReporter, writeJsonAtomic } from "./report.ts";
import type { Supervised } from "./runtimes/supervisor.ts";

const GRACE_MS = 3000;
const paths = bundlePaths();
const print = (line: string) => process.stdout.write(`${line}\n`);
let secretValues: string[] = [];
const reporter = createReporter(paths.report, () => secretValues);
const supervised: Supervised[] = [];
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  print(`hangar: ${signal}; stopping`);
  await Promise.all(supervised.map((runtime) => runtime.stop(GRACE_MS)));
  await terminateAll(GRACE_MS);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGHUP", () => {});

/** Poll for inputs.json; a SyntaxError means the provider is still writing it. */
async function waitForInputs(path: string): Promise<Inputs> {
  print(`hangar: waiting for ${path}`);
  for (;;) {
    let text: string | undefined;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      text = undefined;
    }
    if (text?.trim()) {
      try {
        return parseInputs(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    await sleep(200);
  }
}

async function main(): Promise<void> {
  for (const dir of [paths.run, paths.logs, paths.activity]) mkdirSync(dir, { recursive: true });
  pollActivity({ dir: paths.activity, onActive: (at) => reporter.activity(at), intervalMs: Number(process.env.HANGAR_ACTIVITY_POLL_MS ?? ACTIVITY_POLL_MS) });
  reporter.step("inputs");
  let inputs: Inputs;
  try {
    inputs = await waitForInputs(paths.inputs);
  } catch (cause) {
    const error = HangarError.wrap(cause);
    reporter.fail("inputs", error.message, []);
    print(`hangar: inputs failed: ${error.message}`);
    return;
  }
  secretValues = Object.values(inputs.secrets);
  const { secrets: _, ...withoutSecrets } = JSON.parse(readFileSync(paths.inputs, "utf8")) as Record<string, unknown>;
  try {
    writeJsonAtomic(paths.inputs, withoutSecrets, 0o600);
  } catch {
    // Kubernetes mounts inputs from a read-only Secret; the platform owns that copy.
    print("hangar: inputs file is read-only; leaving it in place");
  }

  const readyTimeoutMs = Number(process.env.HANGAR_READY_TIMEOUT ?? 300) * 1000;
  try {
    await bootstrap({ inputs, paths, reporter, print, readyTimeoutMs, supervised });
  } catch (error) {
    if (shuttingDown) return;
    if (!(error instanceof StepFailed)) {
      const wrapped = HangarError.wrap(error);
      reporter.fail(reporter.current.step ?? "bootstrap", wrapped.message, []);
      print(`hangar: ${wrapped.message}`);
    }
  }
}

// Stay up after a failure so the provider can read bootstrap.json and the logs.
setInterval(() => {}, 1 << 30);
void main();
