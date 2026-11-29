import { describe as group, expect, it } from "bun:test";
import type { Environment } from "@hangar/protocol";
import { describe, lifecycleLine, renderEnvironment } from "./env.ts";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const base: Environment = {
  envId: "env-1",
  name: "my-app",
  owner: "alice",
  state: "ready",
  createdAt: "2026-06-01T10:00:00Z",
  lastActiveAt: "2026-06-01T11:00:00Z",
  specHash: "h",
  labels: {},
  runtimes: [],
  provider: "k8s",
  pauseLevels: [],
};

group("status output", () => {
  it("shows degraded, recovery and when the environment stops or is deleted", () => {
    expect(describe({ ...base, phase: "degraded", message: "unhealthy runtime: t3-server" })).toBe("my-app  ready (degraded): unhealthy runtime: t3-server");
    const recovering = { ...base, state: "bootstrapping" as const, recovery: { attempt: 2, maxAttempts: 4, startedAt: base.createdAt, lastProblem: { code: "evicted" as const, message: "Evicted", retryable: true, since: base.createdAt } } };
    expect(describe(recovering)).toBe("my-app  bootstrapping [restarting, attempt 2 of 4]");
    const spec = { customizations: { hangar: { lifecycle: { idleTimeout: "2h", ttl: "14d" } } } };
    expect(lifecycleLine({ ...base, spec }, NOW)).toBe("pauses in 1h if idle; deleted in 14d if unused");
    expect(lifecycleLine({ ...base, state: "paused", spec }, NOW)).toBe("deleted in 14d if unused");
  });

  it("prints the problem, pod summary, events and logs", () => {
    const out = renderEnvironment({
      ...base,
      state: "failed",
      problem: { code: "out_of_memory", message: "Ran out of memory (limit 4 GB)", retryable: false, since: base.createdAt, detail: "OOMKilled" },
      diagnostics: {
        pod: { name: "hangar-env-1", phase: "Running", node: "n1", conditions: [{ type: "Ready", status: "False" }], containers: [{ name: "workspace", init: false, ready: false, restartCount: 3, state: "waiting", reason: "CrashLoopBackOff", lastState: { state: "terminated", reason: "OOMKilled", exitCode: 137 } }] },
        events: [{ type: "Warning", reason: "BackOff", message: "Back-off restarting failed container", object: "Pod/hangar-env-1", count: 5 }],
        logs: [{ source: "hangar-env-1/workspace (previous)", lines: ["hangar: materialize"] }],
      },
    });
    expect(out).toContain("problem  out_of_memory: Ran out of memory (limit 4 GB)\n         OOMKilled");
    expect(out).toContain("pod hangar-env-1: Running on n1");
    expect(out).toContain("  workspace: waiting CrashLoopBackOff, not ready, 3 restarts; last terminated OOMKilled exit 137");
    expect(out).toMatch(/Warning\s+BackOff\s+Pod\/hangar-env-1: Back-off restarting failed container \(x5\)/);
    expect(out).toContain("logs hangar-env-1/workspace (previous):\n  hangar: materialize");
  });
});
