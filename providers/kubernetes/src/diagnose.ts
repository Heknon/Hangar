import type { DiagnosticEvent, Diagnostics, PodSummary, ProblemCode } from "@hangar/protocol";
import { problem } from "@hangar/provider-kit";
import type { KubeObject } from "./kube.ts";
import { MAIN, PROBE } from "./manifests.ts";
import { NO_SHELL, type Observed } from "./status.ts";

interface ContainerStateObject {
  waiting?: { reason?: string; message?: string };
  running?: { startedAt?: string };
  terminated?: { exitCode?: number; signal?: number; reason?: string; message?: string };
}
interface ContainerStatus {
  name: string;
  ready?: boolean;
  started?: boolean;
  restartCount?: number;
  image?: string;
  state?: ContainerStateObject;
  lastState?: ContainerStateObject;
}
interface PodStatus {
  phase?: string;
  reason?: string;
  message?: string;
  qosClass?: string;
  startTime?: string;
  conditions?: { type: string; status: string; reason?: string; message?: string }[];
  initContainerStatuses?: ContainerStatus[];
  containerStatuses?: ContainerStatus[];
}
interface PodSpec {
  nodeName?: string;
  containers?: { name: string; image?: string; resources?: { limits?: Record<string, string>; requests?: Record<string, string> } }[];
  initContainers?: { name: string; image?: string }[];
}

/** A core/v1 Event, as the API returns it. */
export interface KubeEvent {
  type?: string;
  reason?: string;
  message?: string;
  involvedObject?: { kind?: string; name?: string };
  count?: number;
  lastTimestamp?: string;
  eventTime?: string;
  firstTimestamp?: string;
  series?: { count?: number; lastObservedTime?: string };
}

/** What the provider gathered about an unhealthy environment. */
export interface Gathered {
  pod?: KubeObject | undefined;
  pvc?: KubeObject | undefined;
  events: DiagnosticEvent[];
  logs: Diagnostics["logs"];
  /** The pod finished (failed or evicted): nothing recreates a bare pod until the next start. */
  final: boolean;
}

const podStatus = (pod: KubeObject | undefined) => (pod?.status ?? {}) as PodStatus;
const podSpec = (pod: KubeObject | undefined) => (pod?.spec ?? {}) as PodSpec;

export function toEvent(event: KubeEvent): DiagnosticEvent {
  const lastSeen = event.series?.lastObservedTime ?? event.lastTimestamp ?? event.eventTime ?? event.firstTimestamp;
  const count = event.series?.count ?? event.count;
  return {
    type: event.type === "Warning" ? "Warning" : "Normal",
    reason: event.reason ?? "",
    message: (event.message ?? "").trim(),
    object: `${event.involvedObject?.kind ?? "Object"}/${event.involvedObject?.name ?? "?"}`,
    ...(count === undefined ? {} : { count }),
    ...(lastSeen ? { lastSeen } : {}),
  };
}

export const newestFirst = (events: DiagnosticEvent[]) => [...events].sort((a, b) => (b.lastSeen ?? "").localeCompare(a.lastSeen ?? ""));

const stateOf = (state: ContainerStateObject | undefined) => {
  if (state?.terminated) {
    const t = state.terminated;
    return {
      state: "terminated" as const,
      ...(t.reason ? { reason: t.reason } : {}),
      ...(t.exitCode === undefined ? {} : { exitCode: t.exitCode }),
      ...(t.signal === undefined ? {} : { signal: t.signal }),
      ...(t.message ? { message: t.message.trim() } : {}),
    };
  }
  if (state?.waiting) return { state: "waiting" as const, ...(state.waiting.reason ? { reason: state.waiting.reason } : {}), ...(state.waiting.message ? { message: state.waiting.message } : {}) };
  if (state?.running) return { state: "running" as const };
  return undefined;
};

/** A compact summary of the pod's status: no env, volumes or secret references. */
export function podSummary(pod: KubeObject): PodSummary {
  const status = podStatus(pod);
  const container = (init: boolean) => (c: ContainerStatus): PodSummary["containers"][number] => {
    const last = stateOf(c.lastState);
    return {
      name: c.name,
      init,
      ready: c.ready === true,
      ...(c.started === undefined ? {} : { started: c.started }),
      restartCount: c.restartCount ?? 0,
      ...(stateOf(c.state) ?? { state: "waiting" as const }),
      ...(last ? { lastState: last } : {}),
    };
  };
  const node = podSpec(pod).nodeName;
  return {
    name: pod.metadata.name,
    phase: status.phase ?? "Unknown",
    ...(status.reason ? { reason: status.reason } : {}),
    ...(status.message ? { message: status.message } : {}),
    ...(node ? { node } : {}),
    ...(status.qosClass ? { qosClass: status.qosClass } : {}),
    conditions: (status.conditions ?? []).map((c) => ({ type: c.type, status: c.status, ...(c.reason ? { reason: c.reason } : {}), ...(c.message ? { message: c.message } : {}) })),
    containers: [...(status.initContainerStatuses ?? []).map(container(true)), ...(status.containerStatuses ?? []).map(container(false))],
  };
}

/** Containers whose logs are worth reading, and whether a previous instance exists. */
export function logTargets(pod: KubeObject): { container: string; previous: boolean }[] {
  const status = podStatus(pod);
  return [...(status.initContainerStatuses ?? []), ...(status.containerStatuses ?? [])].flatMap((c) => {
    const restarts = c.restartCount ?? 0;
    const started = !!(c.state?.running || c.state?.terminated);
    return [...(started ? [{ container: c.name, previous: false }] : []), ...(restarts > 0 ? [{ container: c.name, previous: true }] : [])];
  });
}

const ADMISSION = /is forbidden|exceeded quota|violates PodSecurity|security context constraint|admission webhook .* denied|LimitRange|must be less than or equal to/i;
const HARD_PULL = /not found|manifest unknown|repository does not exist|name unknown|no such host|invalid reference/i;
const EVICTION_HINT: Record<string, string> = {
  "ephemeral-storage": "set hostRequirements.storage (an ephemeral-storage request), or use a persistent disk",
  memory: "raise hostRequirements.memory",
  pid: "reduce the number of processes, or ask the operator for a higher pid limit",
};

const withState = (observed: Observed, gathered: Gathered, hard: boolean) => (hard || gathered.final ? "failed" : observed.state === "failed" ? "provisioning" : observed.state);

function evictionMessage(message: string): string {
  const resource = /low on resource: ([a-z-]+)/i.exec(message)?.[1];
  const hint = resource ? EVICTION_HINT[resource] : undefined;
  return `${message.trim()}${hint ? `. ${hint[0]!.toUpperCase()}${hint.slice(1)}` : ""}`;
}

/** Pick the most specific cause from the pod, PVC and events, and say it in one line. */
export function explain(observed: Observed, gathered: Gathered): Observed {
  const { pod, pvc, events } = gathered;
  const status = podStatus(pod);
  const spec = podSpec(pod);
  const warnings = events.filter((e) => e.type === "Warning");
  const since = warnings[0]?.lastSeen;
  const keep = (phase: string, message: string, code: ProblemCode, where: string, options: { hard?: boolean; detail?: string | undefined; retryable?: boolean } = {}): Observed => ({
    state: withState(observed, gathered, options.hard ?? false),
    phase,
    message,
    problem: problem(code, message, { phase: where, since, detail: options.detail, ...(options.retryable === undefined ? {} : { retryable: options.retryable }) }),
  });

  if (pod && status.phase === "Failed") {
    const reason = status.reason ?? "";
    const message = status.message ?? `pod failed (${reason || "no reason given"})`;
    const detail = `${reason}: ${message}`;
    if (reason === "Evicted") {
      const disk = /low on resource: ephemeral-storage/i.test(message);
      return keep("evicted", evictionMessage(message), disk ? "out_of_disk" : "evicted", "running", { detail, ...(disk ? { retryable: false } : {}) });
    }
    if (/^Out(of|Of)(memory|cpu)/i.test(reason)) return keep("node-resources", detail, "insufficient_resources", "scheduling", { detail });
    if (reason === "UnexpectedAdmissionError") return keep("admission", detail, "evicted", "scheduling", { detail });
    if (/NodeLost|Shutdown|Terminated/i.test(reason)) return keep("node-lost", detail, "node_lost", "running", { detail });
  }
  const disruption = status.conditions?.find((c) => c.type === "DisruptionTarget" && c.status === "True");
  if (disruption) {
    const phase = disruption.reason === "PreemptionByScheduler" ? "preempted" : disruption.reason === "DeletionByTaintManager" ? "node-lost" : "evicted";
    const message = `${disruption.reason ?? "Disrupted"}: ${disruption.message ?? "the pod is being terminated"}`;
    return keep(phase, message, phase === "node-lost" ? "node_lost" : "evicted", "running", { detail: disruption.reason });
  }

  if (!pod) {
    const denied = warnings.find((e) => ADMISSION.test(e.message));
    if (denied) {
      const quota = /exceeded quota|LimitRange|must be less than or equal to/i.test(denied.message);
      return {
        state: "failed",
        phase: "admission",
        message: denied.message,
        problem: problem(quota ? "quota_exceeded" : "admission_denied", denied.message, { phase: "scheduling", since: denied.lastSeen, detail: denied.reason }),
      };
    }
  }

  const scheduled = status.conditions?.find((c) => c.type === "PodScheduled");
  if (pvc && (pvc.status as { phase?: string } | undefined)?.phase === "Pending" && !(status.phase === "Running")) {
    const why = warnings.find((e) => e.object === `PersistentVolumeClaim/${pvc.metadata.name}`)?.message;
    return keep("disk", `PVC ${pvc.metadata.name} is Pending${why ? `: ${why}` : ": waiting for a volume"}`, "disk_unavailable", "disk", { detail: "Pending" });
  }
  if (pod && !spec.nodeName && scheduled?.status === "False") {
    const why = scheduled.message ?? warnings.find((e) => e.reason === "FailedScheduling")?.message ?? "no node can run the pod";
    return keep("unschedulable", why, "insufficient_resources", "scheduling", { detail: scheduled.reason });
  }

  const containers = [...(status.initContainerStatuses ?? []).map((c) => ({ c, init: true })), ...(status.containerStatuses ?? []).map((c) => ({ c, init: false }))];
  for (const { c, init } of containers) {
    const waiting = c.state?.waiting;
    const image = c.image ?? [...(spec.initContainers ?? []), ...(spec.containers ?? [])].find((s) => s.name === c.name)?.image ?? "the image";
    if (waiting?.reason === "ImagePullBackOff" || waiting?.reason === "ErrImagePull") {
      const failure = warnings.find((e) => e.reason === "Failed" && /pull/i.test(e.message))?.message ?? waiting.message ?? "";
      const detail = failure.split(": ").at(-1)?.trim();
      const message = `Back-off pulling image ${image}${detail && !/^Back-off pulling/.test(failure) ? `: ${detail}` : ""}`;
      const hard = waiting.reason === "ImagePullBackOff" && HARD_PULL.test(failure);
      return keep("image-pull", message, "image_unavailable", "image", { hard, detail: waiting.reason, retryable: !hard });
    }
    if (waiting?.reason === "InvalidImageName" || waiting?.reason === "ErrImageNeverPull") {
      return keep("image", `${waiting.reason}: ${waiting.message ?? image}`, "image_unavailable", "image", { hard: true, detail: waiting.reason });
    }
    if (waiting?.reason && /^(CreateContainerConfigError|CreateContainerError|RunContainerError)$/.test(waiting.reason)) {
      return keep("config", `${waiting.reason}: ${waiting.message ?? ""}`.trim(), "unknown", "running", { hard: true, detail: waiting.reason });
    }
    const oom = [c.state?.terminated, c.lastState?.terminated].find((t) => t?.reason === "OOMKilled");
    if (oom) {
      const looping = waiting?.reason === "CrashLoopBackOff";
      const limit = spec.containers?.find((s) => s.name === c.name)?.resources?.limits?.memory;
      const restarts = c.restartCount ? ` (${c.restartCount} restart${c.restartCount === 1 ? "" : "s"})` : "";
      return keep(
        "out-of-memory",
        `${c.name} was OOMKilled (exit ${oom.exitCode ?? 137})${restarts} ${limit ? `at its ${limit} memory limit` : "with no memory limit; the node ran out"}. Raise hostRequirements.memory`,
        "out_of_memory",
        "running",
        { hard: looping, detail: "OOMKilled" },
      );
    }
    if (waiting?.reason === "CrashLoopBackOff") {
      const lastLine = gathered.logs.find((l) => l.source === `${pod!.metadata.name}/${c.name} (previous)`)?.lines.filter((l) => l.trim()).at(-1);
      const last = c.lastState?.terminated;
      const code = last?.exitCode ?? "?";
      // The probe is a plain sh script that always exits 0; it fails only when the image cannot run it.
      if (c.name === PROBE) {
        const noShell = last?.reason === "StartError" || code === 126 || code === 127 || code === 128;
        const message = `the image probe exited ${code} (restarting)${noShell ? `: ${NO_SHELL}` : lastLine ? `: ${lastLine}` : ""}`;
        return keep("bundle", message, noShell ? "bootstrap_failed" : "environment_crashed", "image", { hard: true, detail: last?.reason ?? "CrashLoopBackOff" });
      }
      const who = c.name === MAIN ? "hangar environment boot" : c.name;
      return keep(init ? "bundle" : "crash-loop", `${who} exited ${code} (restarting)${lastLine ? `: ${lastLine}` : ""}`, "environment_crashed", "running", { hard: true, detail: "CrashLoopBackOff" });
    }
    if (waiting?.reason === "ContainerCreating" || waiting?.reason === "PodInitializing") {
      const mount = warnings.find((e) => e.reason === "FailedMount" || e.reason === "FailedAttachVolume");
      if (mount) return keep("volume", mount.message, "disk_unavailable", "disk", { detail: mount.reason });
    }
  }
  return observed;
}
