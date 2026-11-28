import type { BootstrapReport, Problem, State } from "@hangar/protocol";
import { bootstrapProblem, problem, readyStatus } from "@hangar/provider-kit";
import type { KubeObject } from "./kube.ts";
import { MAIN, PROBE } from "./manifests.ts";

/** Hangar runs /bin/sh in the image (the probe, hangar-init, hooks), so an image without one cannot work. */
export const NO_SHELL = "the environment image has no /bin/sh, which Hangar needs to probe it and to run hangar-init";

interface Condition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}
interface ContainerStatus {
  name: string;
  ready?: boolean;
  state?: { waiting?: { reason?: string; message?: string }; running?: object; terminated?: { exitCode?: number; reason?: string; message?: string } };
  lastState?: { terminated?: { exitCode?: number; reason?: string } };
}

export interface Observed {
  state: State;
  phase?: string;
  message?: string;
  problem?: Problem;
  /** The main container is up: bootstrap.json can (and should) be read through exec. */
  readBootstrap?: boolean;
}

export const conditions = (object: KubeObject | undefined): Condition[] => ((object?.status?.conditions as Condition[] | undefined) ?? []);
const condition = (object: KubeObject | undefined, type: string) => conditions(object).find((c) => c.type === type);

/** Pull problems that need an operator rather than more time. */
const FATAL_WAITING = new Set(["InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError", "CreateContainerError", "RunContainerError"]);

/** Map agent-sandbox and pod state to a Hangar state, before looking inside the container. */
export function observe(anchor: KubeObject, sandbox: KubeObject | undefined, pod: KubeObject | undefined, warm: boolean): Observed {
  if (anchor.metadata.deletionTimestamp) return { state: "deleted" };
  if (warm) {
    const ready = condition(anchor, "Ready");
    if (ready?.status === "False" && ready.reason === "ClaimExpired") return { state: "failed", message: "the sandbox claim expired" };
    if (!sandbox) return { state: "pending", phase: "claim", ...(ready?.message ? { message: ready.message } : {}) };
  }
  if (!sandbox) return { state: "pending" };
  if ((sandbox.spec as { operatingMode?: string } | undefined)?.operatingMode === "Suspended") {
    return condition(sandbox, "Suspended")?.status === "True" ? { state: "stopped" } : { state: "stopping" };
  }
  const finished = condition(sandbox, "Finished");
  if (finished?.status === "True") return { state: "failed", message: finished.message ?? finished.reason ?? "the sandbox pod finished" };
  // A cold pod is Ready only when bootstrap reports ready (readiness probe). Warm pods are also Ready while idle.
  // bootstrap.json is still read when ready: it says whether every runtime stayed healthy, and when one was last busy.
  if (condition(sandbox, "Ready")?.status === "True" && !warm) return { state: "ready", ...(pod && !pod.metadata.deletionTimestamp ? { readBootstrap: true } : {}) };
  if (!pod || pod.metadata.deletionTimestamp) return { state: "pending" };

  const status = (pod.status ?? {}) as { phase?: string; conditions?: Condition[]; initContainerStatuses?: ContainerStatus[]; containerStatuses?: ContainerStatus[] };
  if (status.phase === "Failed" || status.phase === "Succeeded") return { state: "failed", message: `pod ${status.phase.toLowerCase()}` };
  const scheduled = status.conditions?.find((c) => c.type === "PodScheduled");
  if (scheduled?.status !== "True") return { state: "pending", ...(scheduled?.message ? { message: scheduled.message } : {}) };

  const waiting = (container: ContainerStatus | undefined) => container?.state?.waiting;
  // The image probe, then the bundle copy: the first that has not completed is where the pod is.
  const init = status.initContainerStatuses?.find((c) => c.state?.terminated?.exitCode !== 0);
  if (init && !init.state?.terminated) {
    const w = waiting(init);
    if (w?.reason && FATAL_WAITING.has(w.reason)) return { state: "failed", phase: "bundle", message: `${init.name === PROBE ? `${NO_SHELL}: ` : ""}${w.reason}: ${w.message ?? ""}`.trim() };
    return { state: "provisioning", phase: "bundle", ...(w?.reason && w.reason !== "PodInitializing" ? { message: w.reason } : {}) };
  }
  if (init?.state?.terminated) {
    const code = init.state.terminated.exitCode;
    return { state: "failed", phase: "bundle", message: init.name === PROBE ? `the image probe exited ${code}${code === 126 || code === 127 || code === 128 ? ` (${NO_SHELL})` : ""}` : `bundle copy exited ${code}` };
  }
  const main = status.containerStatuses?.find((c) => c.name === MAIN);
  const w = waiting(main);
  if (w?.reason === "CrashLoopBackOff") {
    return { state: "failed", phase: "init", message: `hangar-init exited ${main?.lastState?.terminated?.exitCode ?? "?"} (restarting)` };
  }
  if (w?.reason && FATAL_WAITING.has(w.reason)) return { state: "failed", phase: "image", message: `${w.reason}: ${w.message ?? ""}`.trim() };
  if (!main?.state?.running) return { state: "provisioning", phase: "image", ...(w?.reason && w.reason !== "ContainerCreating" ? { message: w.reason } : {}) };
  return { state: "bootstrapping", phase: "init", readBootstrap: true };
}

/** Refine a running container's state with /run/hangar/bootstrap.json (undefined: not written yet). */
export function withBootstrap(observed: Observed, report: BootstrapReport | undefined, warm: boolean): Observed {
  const probedReady = observed.state === "ready";
  if (!report) return probedReady ? { state: "ready" } : { state: "bootstrapping", phase: "inputs" };
  if (report.state === "failed") {
    const tail = report.log.slice(-5).join("\n");
    return {
      state: "failed",
      ...(report.step ? { phase: report.step } : {}),
      message: [report.message ?? "bootstrap failed", tail].filter(Boolean).join("\n"),
      problem: bootstrapProblem(report),
    };
  }
  // A warm pod is ready once bootstrap says so; a cold one waits for the readiness probe to catch up.
  if (report.state === "ready") return warm || probedReady ? readyStatus(report) : { state: "bootstrapping", phase: "runtimes" };
  return { state: "bootstrapping", phase: report.step ?? observed.phase ?? "init", ...(report.message ? { message: report.message } : {}) };
}

export function lastActiveAt(...objects: (KubeObject | undefined)[]): string | undefined {
  const times = objects
    .flatMap((o) => [o?.metadata.creationTimestamp, (o?.status as { startTime?: string } | undefined)?.startTime, ...conditions(o).map((c) => c.lastTransitionTime)])
    .filter((t): t is string => !!t);
  return times.sort().at(-1);
}

/** A failure nothing more specific explained. */
export function withFallbackProblem(observed: Observed): Observed {
  if (observed.state !== "failed" || observed.problem) return observed;
  const image = observed.phase === "image" || observed.phase === "bundle";
  return { ...observed, problem: problem(image ? "image_unavailable" : "environment_crashed", observed.message ?? "the environment failed", { phase: image ? "image" : "running" }) };
}
