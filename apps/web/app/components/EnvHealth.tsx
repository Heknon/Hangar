import type { Diagnostics, Environment, State } from "@hangar/protocol";
import { durationMs } from "@hangar/protocol";
import { absoluteTime, relativeTime } from "../lib/format.ts";
import { Badge, Callout } from "./ui.tsx";

const ACTIVE: ReadonlySet<State> = new Set(["pending", "provisioning", "bootstrapping", "ready"]);
const DURATION = /^\d+[smhd]$/;

type WithLifecycle = Environment & { spec?: { customizations?: { hangar?: { lifecycle?: { idleTimeout?: string; ttl?: string } } } } };

/** "Stops in 1 hour" / "Deleted in 13 days if unused", counted from the last activity. */
export function lifecycleDeadlines(env: WithLifecycle, now: number): { stops?: string; deleted?: string } {
  const lifecycle = env.spec?.customizations?.hangar?.lifecycle;
  const last = Date.parse(env.lastActiveAt);
  const at = (duration: string | undefined) => (duration && DURATION.test(duration) && Number.isFinite(last) ? new Date(last + durationMs(duration)).toISOString() : undefined);
  const stopAt = ACTIVE.has(env.state) ? at(lifecycle?.idleTimeout) : undefined;
  const deleteAt = at(lifecycle?.ttl);
  const when = (iso: string) => (Date.parse(iso) <= now ? "soon" : relativeTime(iso, now));
  return { ...(stopAt ? { stops: `Stops ${when(stopAt)} if idle` } : {}), ...(deleteAt ? { deleted: `Deleted ${when(deleteAt)} if unused` } : {}) };
}

/** The provider-neutral problem codes, in words; the code itself stays in the tooltip. */
const PROBLEM_LABEL: Record<string, string> = {
  out_of_memory: "Out of memory",
  out_of_disk: "Out of disk",
  evicted: "Evicted",
  node_lost: "Node lost",
  insufficient_resources: "No room to schedule",
  image_unavailable: "Image unavailable",
  disk_unavailable: "Disk unavailable",
  admission_denied: "Refused by the cluster",
  quota_exceeded: "Over quota",
  backend_unavailable: "Backend unreachable",
  bootstrap_failed: "Setup failed",
  runtime_crashed: "Runtime crashed",
  environment_crashed: "Crashed",
  unknown: "Problem",
};

/** A warning badge for degraded runtimes and the provider-neutral problem. */
export function HealthBadges({ env }: { env: Environment }) {
  const degraded = env.state === "ready" && env.phase === "degraded";
  return (
    <>
      {degraded && (
        <Badge tone="warn" title={env.message}>
          Degraded
        </Badge>
      )}
      {env.problem && (
        <Badge tone={env.problem.retryable ? "warn" : "bad"} title={`${env.problem.code}: ${env.problem.detail ?? env.problem.message}`}>
          {PROBLEM_LABEL[env.problem.code] ?? env.problem.code}
        </Badge>
      )}
    </>
  );
}

/** "Went down: … Restarting (attempt 2 of 4)…" or "Gave up: …". */
export function RecoveryBanner({ env }: { env: Environment }) {
  const { recovery } = env;
  if (!recovery) return null;
  const problem = env.problem ?? recovery.lastProblem;
  if (recovery.gaveUp) {
    return (
      <Callout tone="bad" title={`Gave up: ${problem.message}`}>
        {problem.detail && <p className="mono small">{problem.detail}</p>}
        <p className="muted small">Hangar restarted it {recovery.attempt} time{recovery.attempt === 1 ? "" : "s"}. Start it again once the cause is fixed.</p>
      </Callout>
    );
  }
  return (
    <Callout tone="warn" title={`Went down: ${recovery.lastProblem.message}`}>
      <p>
        Restarting (attempt {recovery.attempt} of {recovery.maxAttempts})…
        {recovery.nextAttemptAt && <span className="muted small"> next try {absoluteTime(recovery.nextAttemptAt)}</span>}
      </p>
      {recovery.lastProblem.detail && <p className="mono small">{recovery.lastProblem.detail}</p>}
    </Callout>
  );
}

/** The provider's account of why: the pod's state, recent events and container logs. */
export function Why({ diagnostics, now }: { diagnostics: Diagnostics; now: number }) {
  const { pod, events, logs } = diagnostics;
  return (
    <section className="why">
      <h3 className="section-title">Why</h3>
      {pod && (
        <div className="table-wrap">
          <table className="table why-pod">
            <caption className="small muted">
              Pod <span className="mono">{pod.name}</span>: {pod.phase}
              {pod.reason ? ` (${pod.reason})` : ""}
              {pod.node ? ` on ${pod.node}` : ""}
              {pod.message ? `: ${pod.message}` : ""}
            </caption>
            <thead>
              <tr>
                <th scope="col">Container</th>
                <th scope="col">State</th>
                <th scope="col">Restarts</th>
                <th scope="col" className="hide-sm">
                  Last
                </th>
              </tr>
            </thead>
            <tbody>
              {pod.containers.map((c) => (
                <tr key={`${c.init}-${c.name}`}>
                  <td className="mono small">
                    {c.name}
                    {c.init && <span className="muted"> (init)</span>}
                  </td>
                  <td>
                    {c.state}
                    {c.reason ? ` · ${c.reason}` : ""}
                    {c.exitCode === undefined ? "" : ` · exit ${c.exitCode}`}
                    {c.ready ? "" : c.init ? "" : " · not ready"}
                  </td>
                  <td>{c.restartCount}</td>
                  <td className="hide-sm">{c.lastState ? `${c.lastState.reason ?? c.lastState.state}${c.lastState.exitCode === undefined ? "" : ` · exit ${c.lastState.exitCode}`}` : "—"}</td>
                </tr>
              ))}
              {pod.conditions
                .filter((c) => c.status !== "True" || c.type === "DisruptionTarget")
                .map((c) => (
                  <tr key={`cond-${c.type}`} className="muted">
                    <td className="small">{c.type}</td>
                    <td colSpan={3} className="small">
                      {c.status}
                      {c.reason ? ` · ${c.reason}` : ""}
                      {c.message ? `: ${c.message}` : ""}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
      {events.length > 0 && (
        <ul className="why-events">
          {events.map((e, i) => (
            <li key={i} className={e.type === "Warning" ? "why-warning" : undefined}>
              <span className="why-reason">{e.reason}</span> <span className="why-message">{e.message}</span>
              <span className="muted small">
                {" "}
                {e.object}
                {e.count && e.count > 1 ? ` ×${e.count}` : ""}
                {e.lastSeen ? ` · ${relativeTime(e.lastSeen, now)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      {logs.map((log) => (
        <details key={log.source} className="why-log">
          <summary className="mono small">{log.source}</summary>
          <pre className="failure-log">{log.lines.join("\n")}</pre>
        </details>
      ))}
    </section>
  );
}
