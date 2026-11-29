import { currentCarrier, redactSecrets } from "@hangar/telemetry";
import { HangarError, PROBLEM_RETRYABLE, type EnvironmentTelemetry, type BootstrapReport, type Diagnostics, type Problem, type ProblemCode, type Status } from "@hangar/protocol";

export const MAX_EVENTS = 20;
export const MAX_LOG_LINES = 100;

/** The latest of several ISO times (undefined entries ignored). */
export function latest(...times: (string | undefined)[]): string | undefined {
  let best: number | undefined;
  for (const time of times) {
    const ms = time ? Date.parse(time) : NaN;
    if (Number.isFinite(ms) && (best === undefined || ms > best)) best = ms;
  }
  return best === undefined ? undefined : new Date(best).toISOString();
}

/** The runtimes a report says started, with their health, and those it skipped: what status carries for a ready environment. */
export function startedRuntimes(report: BootstrapReport): Pick<Status, "running" | "skipped"> {
  const running = report.runtimes.map(({ name, kind, healthy, error }) => ({ name, kind, healthy, ...(error === undefined ? {} : { error }) }));
  return { running, ...(report.skipped?.length ? { skipped: report.skipped } : {}) };
}

/**
 * A ready report whose runtimes are not all healthy is `degraded`: still `ready`, so connect keeps
 * working for the healthy ones, with the unhealthy runtimes and their last error in `message`.
 */
export function readyStatus(report: BootstrapReport): { state: "ready"; phase?: "degraded"; message?: string; problem?: Problem } & Pick<Status, "running" | "skipped"> {
  const started = startedRuntimes(report);
  const unhealthy = report.runtimes.filter((runtime) => !runtime.healthy);
  if (!unhealthy.length) return { state: "ready", ...(report.message ? { message: report.message } : {}), ...started };
  const names = unhealthy.map((runtime) => (runtime.error ? `${runtime.name} (${runtime.error})` : runtime.name));
  const first = unhealthy[0]!;
  return {
    state: "ready",
    ...started,
    phase: "degraded",
    message: `unhealthy runtime${unhealthy.length > 1 ? "s" : ""}: ${names.join("; ")}`,
    problem: problem("runtime_crashed", `${first.name} keeps exiting${first.error ? `: ${first.error}` : ""}`, { phase: `runtime:${first.name}`, since: report.updatedAt, detail: first.error }),
  };
}

/**
 * What a provider writes as inputs.json's `telemetry`: the request's, with the provider's own active
 * span as the parent when it has one, so bootstrap spans hang under the provider call.
 */
export function inputsTelemetry(requested: EnvironmentTelemetry | undefined): EnvironmentTelemetry | undefined {
  const own = currentCarrier();
  // Never a tracestate: the bootstrap gets only the trace to continue and where to send it.
  const { tracestate: _ignored, ...kept } = requested ?? {};
  const merged = { ...kept, ...(own.traceparent ? { traceparent: own.traceparent } : {}) };
  return Object.keys(merged).length ? merged : undefined;
}

/** Trim to the documented limits and redact secrets: the environment's own values and any token shape. */
export function boundDiagnostics(diagnostics: Diagnostics, secrets: readonly string[] = []): Diagnostics {
  return {
    ...(diagnostics.pod ? { pod: diagnostics.pod } : {}),
    events: diagnostics.events.slice(0, MAX_EVENTS).map((event) => ({ ...event, message: redactSecrets(event.message, secrets) })),
    logs: diagnostics.logs
      .map((log) => ({ source: log.source, lines: log.lines.slice(-MAX_LOG_LINES).map((line) => redactSecrets(line, secrets)) }))
      .filter((log) => log.lines.length > 0),
  };
}

/** A problem with the default retryability for its code. */
export function problem(code: ProblemCode, message: string, extra: { phase?: string | undefined; detail?: string | undefined; since?: string | undefined; retryable?: boolean } = {}): Problem {
  return {
    code,
    message,
    retryable: extra.retryable ?? PROBLEM_RETRYABLE[code],
    ...(extra.phase ? { phase: extra.phase } : {}),
    since: extra.since ?? new Date().toISOString(),
    ...(extra.detail ? { detail: extra.detail } : {}),
  };
}

/** The problem a failed bootstrap report describes: deterministic, so not retryable. */
export function bootstrapProblem(report: BootstrapReport): Problem {
  const step = report.step ?? "bootstrap";
  return problem("bootstrap_failed", `${step} failed: ${report.message ?? "see the bootstrap log"}`, { phase: `bootstrap:${step}`, since: report.updatedAt, detail: report.log.at(-1) });
}

/**
 * Providers whose disks are per environment refuse a storage volume shared per template or user,
 * rather than quietly giving each environment a disk of its own.
 */
export function refuseSharedVolume(spec: { customizations?: { hangar?: { volume?: { name: string; scope: string } } } }, provider: string): void {
  const volume = spec.customizations?.hangar?.volume;
  if (volume && volume.scope !== "environment") {
    throw new HangarError("unsupported_field", `the ${provider} provider cannot share storage volume ${volume.name} across environments (scope ${volume.scope}); use the kubernetes provider, or a volume with scope environment`, {
      path: "customizations.hangar.storage",
    });
  }
}
