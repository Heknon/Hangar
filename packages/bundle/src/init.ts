import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { durationMs, HangarError } from "@hangar/protocol";
import { addContext, addEnvironmentNames, addPersonal, capped, contextFromCarrier, createLogger, initTracing, linkTo, registerSecret, TRACING_OFF, withContext, withSpan, type Tracing } from "@hangar/telemetry";
import { ACTIVITY_POLL_MS, pollActivity } from "./activity.ts";
import { bootstrap, StepFailed, type Snapshotter } from "./bootstrap.ts";
import { parseInputs, personalNames, type Inputs } from "./inputs.ts";
import { bundlePaths } from "./paths.ts";
import { terminateAll } from "./proc.ts";
import { createReporter, writeJsonAtomic } from "./report.ts";
import { serveSnapshotRequests } from "./snapshot-requests.ts";
import type { Supervised } from "./runtimes/supervisor.ts";

const GRACE_MS = 3000;
/** The most init spends sending telemetry at any point, so a slow collector never delays a boot or a stop. */
const TELEMETRY_FLUSH_MS = 1000;
const paths = bundlePaths();
/**
 * The bundle's process log, read by people: `hangar: …` lines on stdout, which the platform collects
 * (docker logs, kubectl logs) and providers show in diagnostics. It stays inside the user's own
 * environment, so only secrets are removed; what leaves (OTLP) is the scrubbed, structured channel.
 */
const logger = createLogger({ service: "hangar-bundle", mode: "local", write: (line) => process.stdout.write(`${line}\n`) });
/**
 * The image's environment as it started: what hooks and runtimes get. OTEL_* variables in it are the
 * user's, for their own apps; they are taken out of init's own process so Hangar's exporters never read
 * them (headers with a vendor key, a sampler that turns spans off).
 */
const userProcessEnv: NodeJS.ProcessEnv = { ...process.env };
for (const name of Object.keys(process.env)) if (name.startsWith("OTEL_")) delete process.env[name];
let secretValues: string[] = [];
let lastActive: string | undefined;
const reporter = createReporter(paths.report, () => secretValues);
const supervised: Supervised[] = [];
let shuttingDown = false;
let snapshotter: Snapshotter | undefined;
let inFlight: Promise<unknown> | undefined;
let tracing: Tracing = TRACING_OFF;
/** Enough for a snapshot within the providers' stop grace period. */
const SNAPSHOT_ON_STOP_MS = Number(process.env.HANGAR_SNAPSHOT_TIMEOUT_MS ?? 20_000);
/** On tmpfs that survives a container restart in the same pod: the traceparent a boot already used. */
const TRACE_MARKER = join(paths.run, ".traceparent-used");

/** One snapshot at a time: each waits for the one before it. */
const takeInTurn = (reason: "pause" | "periodic" | "manual") => {
  const taking = (inFlight ?? Promise.resolve()).catch(() => undefined).then(() => snapshotter!(reason));
  inFlight = taking;
  return taking;
};

const snapshot = (reason: "pause" | "periodic") => {
  if (!snapshotter) return Promise.resolve();
  return takeInTurn(reason).then(
    () => logger.info("Snapshot uploaded"),
    (error: unknown) => logger.warn("Snapshot failed; the next one tries again", { error: HangarError.wrap(error) }),
  );
};

// The broker's requests for a snapshot now (a named one, a fork's), through the control runtime.
serveSnapshotRequests(join(paths.control, "snapshots"), async () => {
  if (shuttingDown) throw new HangarError("conflict", "the environment is stopping");
  if (!snapshotter) throw new HangarError("conflict", "the environment is not ready, or snapshots are off");
  return takeInTurn("manual");
}, {
  report: (event, error) => {
    if (event === "uploaded") logger.info("A requested snapshot was uploaded");
    else if (event === "failed") logger.warn("A requested snapshot failed", { error: HangarError.wrap(error) });
    else logger.warn("Reading snapshot requests failed", { error: HangarError.wrap(error) });
  },
});

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Stopping");
  await Promise.all(supervised.map((runtime) => runtime.stop(GRACE_MS)));
  // Runtimes are down, so their state is at rest: the snapshot a resume restores.
  if (snapshotter) {
    await Promise.race([
      snapshot("pause"),
      sleep(SNAPSHOT_ON_STOP_MS).then(() => logger.warn("Stop snapshot timed out, so the environment stops without it")),
    ]);
  }
  await terminateAll(GRACE_MS);
  await tracing.shutdown(TELEMETRY_FLUSH_MS);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGHUP", () => {});

/** Poll for inputs.json; a SyntaxError means the provider is still writing it. */
async function waitForInputs(path: string): Promise<Inputs> {
  logger.info("Waiting for inputs");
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

/**
 * The bootstrap step metric, pushed once after bootstrap and then shut down: an environment does not
 * keep exporting for its whole life. Loaded only when inputs name an endpoint.
 */
async function stepMetrics(endpoint: string | undefined) {
  if (!endpoint) return undefined;
  try {
    const { createMetrics, SECONDS_BUCKETS } = await import("@hangar/telemetry/metrics");
    const metrics = createMetrics({ service: "hangar-bundle", prometheus: false, otlpEndpoint: endpoint, otlpIntervalMs: 24 * 3600_000, env: {} });
    const histogram = metrics.histogram("hangar_bootstrap_step_duration_seconds", "How long each bootstrap step took", { unit: "s", buckets: SECONDS_BUCKETS });
    return { record: histogram.record, done: () => capped(metrics.shutdown(), TELEMETRY_FLUSH_MS) };
  } catch (error) {
    logger.warn("Bootstrap step metrics are off", { error });
    return undefined;
  }
}

/** The trace this boot continues: the inputs' on the first boot; a later boot (a restarted container) starts its own, linked to it. */
function traceOf(inputs: Inputs) {
  const carrier = inputs.telemetry?.traceparent ? { traceparent: inputs.telemetry.traceparent } : undefined;
  if (!carrier) return {};
  let used: string | undefined;
  try {
    used = existsSync(TRACE_MARKER) ? readFileSync(TRACE_MARKER, "utf8").trim() : undefined;
    writeFileSync(TRACE_MARKER, carrier.traceparent, { mode: 0o600 });
  } catch {
    // Without the marker every boot continues the inputs' trace, as the first one would.
  }
  return used === carrier.traceparent ? { links: linkTo(carrier) } : { parent: contextFromCarrier(carrier) };
}

async function main(): Promise<void> {
  for (const dir of [paths.run, paths.logs, paths.activity, paths.control, paths.network, paths.identity]) mkdirSync(dir, { recursive: true });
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
  // Every value the environment was given is a secret of this process: no line, span or report carries it.
  for (const value of [...secretValues, inputs.hangar?.token]) registerSecret(value);
  addContext({ env_id: inputs.envId });
  addPersonal(personalNames(inputs));
  addEnvironmentNames([inputs.context?.name]);
  const { secrets: _, ...withoutSecrets } = JSON.parse(readFileSync(paths.inputs, "utf8")) as Record<string, unknown>;
  try {
    writeJsonAtomic(paths.inputs, withoutSecrets, 0o600);
  } catch {
    // Kubernetes mounts inputs from a read-only Secret; the platform owns that copy.
    logger.info("Inputs file is read-only, so it stays in place");
  }

  // Spans and the step metric go only where inputs say, with nothing from the image's env.
  const endpoint = inputs.telemetry?.otlpEndpoint;
  tracing = await initTracing({ service: "hangar-bundle", endpoint, env: {}, headers: {}, exportTimeoutMs: TELEMETRY_FLUSH_MS });
  const metrics = await stepMetrics(endpoint);

  const readyTimeoutMs = Number(process.env.HANGAR_READY_TIMEOUT ?? 300) * 1000;
  try {
    snapshotter = await withSpan("bootstrap", { ...traceOf(inputs), attributes: { "hangar.env_id": inputs.envId } }, () =>
      bootstrap({ inputs, paths, reporter, logger, env: userProcessEnv, readyTimeoutMs, supervised, onStep: (step, seconds, result) => metrics?.record(seconds, { step, result }) }),
    );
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
  } finally {
    await Promise.all([tracing.flush(TELEMETRY_FLUSH_MS), metrics?.done()]);
  }
}

// Stay up after a failure so the provider can read bootstrap.json and the logs.
setInterval(() => {}, 1 << 30);
void withContext({}, main);
