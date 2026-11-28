import { mkdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { durationMs, HangarError } from "@hangar/protocol";
import { addContext, createLogger, withContext } from "@hangar/telemetry";
import { ACTIVITY_POLL_MS, pollActivity } from "./activity.ts";
import { bootstrap, StepFailed, type Snapshotter } from "./bootstrap.ts";
import { parseInputs, type Inputs } from "./inputs.ts";
import { bundlePaths } from "./paths.ts";
import { terminateAll } from "./proc.ts";
import { createReporter, writeJsonAtomic } from "./report.ts";
import type { Supervised } from "./runtimes/supervisor.ts";

const GRACE_MS = 3000;
const paths = bundlePaths();
/** The bundle's process log: JSON lines on stdout, which the platform collects (docker logs, kubectl logs). */
const logger = createLogger({ service: "hangar-bundle", write: (line) => process.stdout.write(`${line}\n`) });
let secretValues: string[] = [];
let lastActive: string | undefined;
const reporter = createReporter(paths.report, () => secretValues);
const supervised: Supervised[] = [];
let shuttingDown = false;
let snapshotter: Snapshotter | undefined;
let inFlight: Promise<unknown> | undefined;
/** Enough for a snapshot within the providers' stop grace period. */
const SNAPSHOT_ON_STOP_MS = Number(process.env.HANGAR_SNAPSHOT_TIMEOUT_MS ?? 20_000);

const snapshot = (reason: "stop" | "periodic") => {
  if (!snapshotter) return Promise.resolve();
  const run = (inFlight ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => snapshotter!(reason))
    .then(
      ({ size }) => logger.info("Snapshot uploaded", { reason, bytes: size }),
      (error: unknown) => logger.warn("Snapshot failed; the next one tries again", { reason, error: HangarError.wrap(error) }),
    );
  inFlight = run;
  return run;
};

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Stopping", { signal });
  await Promise.all(supervised.map((runtime) => runtime.stop(GRACE_MS)));
  // Runtimes are down, so their state is at rest: the snapshot a resume restores.
  if (snapshotter) {
    await Promise.race([
      snapshot("stop"),
      sleep(SNAPSHOT_ON_STOP_MS).then(() => logger.warn("Stop snapshot timed out, so the environment stops without it", { timeout_ms: SNAPSHOT_ON_STOP_MS })),
    ]);
  }
  await terminateAll(GRACE_MS);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGHUP", () => {});

/** Poll for inputs.json; a SyntaxError means the provider is still writing it. */
async function waitForInputs(path: string): Promise<Inputs> {
  logger.info("Waiting for inputs", { path });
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
  pollActivity({ dir: paths.activity, onActive: (at) => ((lastActive = at), reporter.activity(at)), intervalMs: Number(process.env.HANGAR_ACTIVITY_POLL_MS ?? ACTIVITY_POLL_MS) });
  reporter.step("inputs");
  let inputs: Inputs;
  try {
    inputs = await waitForInputs(paths.inputs);
  } catch (cause) {
    const error = HangarError.wrap(cause);
    reporter.fail("inputs", error.message, []);
    logger.error("Reading inputs failed: the provider wrote an invalid inputs.json", { error });
    return;
  }
  secretValues = Object.values(inputs.secrets);
  addContext({ env_id: inputs.envId });
  const { secrets: _, ...withoutSecrets } = JSON.parse(readFileSync(paths.inputs, "utf8")) as Record<string, unknown>;
  try {
    writeJsonAtomic(paths.inputs, withoutSecrets, 0o600);
  } catch {
    // Kubernetes mounts inputs from a read-only Secret; the platform owns that copy.
    logger.info("Inputs file is read-only, so it stays in place");
  }

  const readyTimeoutMs = Number(process.env.HANGAR_READY_TIMEOUT ?? 300) * 1000;
  try {
    snapshotter = await bootstrap({ inputs, paths, reporter, logger, readyTimeoutMs, supervised });
    const interval = inputs.spec.customizations?.hangar?.snapshots?.interval;
    if (snapshotter && interval) {
      // Periodic snapshots only while something happened since the last one, so idle environments cost nothing.
      let snapshotAt = "";
      setInterval(() => {
        if (shuttingDown || lastActive === undefined || lastActive <= snapshotAt) return;
        snapshotAt = lastActive;
        void snapshot("periodic");
      }, durationMs(interval)).unref();
    }
  } catch (error) {
    if (shuttingDown) return;
    if (!(error instanceof StepFailed)) {
      const wrapped = HangarError.wrap(error);
      reporter.fail(reporter.current.step ?? "bootstrap", wrapped.message, []);
      logger.error("Bootstrap failed", { step: reporter.current.step, error: wrapped });
    }
  }
}

// Stay up after a failure so the provider can read bootstrap.json and the logs.
setInterval(() => {}, 1 << 30);
void withContext({}, main);
