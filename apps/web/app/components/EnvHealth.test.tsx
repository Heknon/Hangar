import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Environment } from "@hangar/protocol";
import { HealthBadges, lifecycleDeadlines, RecoveryBanner, Why } from "./EnvHealth.tsx";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const env: Environment = {
  envId: "env-1",
  owner: "alice",
  state: "ready",
  createdAt: "2026-06-01T10:00:00Z",
  lastActiveAt: "2026-06-01T11:00:00Z",
  specHash: "h",
  labels: {},
  runtimes: [],
  provider: "k8s",
};
const evicted = { code: "out_of_disk" as const, message: "Ran out of disk", retryable: false, since: env.createdAt, detail: "Evicted: low on ephemeral-storage" };

describe("environment health", () => {
  it("badges degraded runtimes and the problem code", () => {
    const html = renderToStaticMarkup(<HealthBadges env={{ ...env, phase: "degraded", message: "unhealthy runtime: t3-server", problem: { ...evicted, code: "runtime_crashed", retryable: true } }} />);
    expect(html).toContain("Degraded");
    expect(html).toContain("Runtime crashed");
    expect(html).toContain('title="runtime_crashed: ');
    expect(renderToStaticMarkup(<HealthBadges env={env} />)).toBe("");
  });

  it("shows recovery in progress and after giving up", () => {
    const recovery = { attempt: 2, maxAttempts: 4, startedAt: env.createdAt, lastProblem: evicted };
    expect(renderToStaticMarkup(<RecoveryBanner env={{ ...env, state: "bootstrapping", recovery }} />)).toMatch(/Went down: Ran out of disk.*Restarting \(attempt 2 of 4\)/);
    const gaveUp = renderToStaticMarkup(<RecoveryBanner env={{ ...env, state: "failed", recovery: { ...recovery, attempt: 4, gaveUp: true }, problem: { ...evicted, message: "Ran out of disk. Gave up after 4 attempts" } }} />);
    expect(gaveUp).toContain("Gave up: Ran out of disk. Gave up after 4 attempts");
  });

  it("renders the pod summary, highlighted warning events and logs per source", () => {
    const html = renderToStaticMarkup(
      <Why
        now={NOW}
        diagnostics={{
          pod: { name: "hangar-env-1", phase: "Failed", reason: "Evicted", conditions: [{ type: "Ready", status: "False", reason: "PodFailed" }], containers: [{ name: "workspace", init: false, ready: false, restartCount: 1, state: "terminated", reason: "Error", exitCode: 137 }] },
          events: [
            { type: "Warning", reason: "Evicted", message: "The node was low on resource: ephemeral-storage.", object: "Pod/hangar-env-1", count: 2, lastSeen: "2026-06-01T11:58:00Z" },
            { type: "Normal", reason: "Scheduled", message: "Successfully assigned", object: "Pod/hangar-env-1" },
          ],
          logs: [{ source: "hangar-env-1/workspace (previous)", lines: ["hangar: runtimes", "killed"] }],
        }}
      />,
    );
    expect(html).toContain("Pod <span class=\"mono\">hangar-env-1</span>: Failed (Evicted)");
    expect(html).toContain("terminated · Error · exit 137");
    expect(html).toMatch(/<li class="why-warning"><span class="why-reason">Evicted<\/span>/);
    expect(html).toContain("×2");
    expect(html).toMatch(/<details class="why-log"><summary class="mono small">hangar-env-1\/workspace \(previous\)<\/summary><pre class="failure-log">hangar: runtimes\nkilled<\/pre>/);
  });

  it("says when an environment stops and is deleted, from its last activity", () => {
    const spec = { customizations: { hangar: { lifecycle: { idleTimeout: "2h", ttl: "14d" } } } };
    const deadlines = lifecycleDeadlines({ ...env, spec }, NOW);
    expect(deadlines.stops).toMatch(/^Stops in 1 hour if idle$/);
    expect(deadlines.deleted).toMatch(/^Deleted in (2 weeks|14 days) if unused$/);
    expect(lifecycleDeadlines({ ...env, state: "stopped", spec }, NOW).stops).toBeUndefined();
  });
});
