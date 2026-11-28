import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inProcessClient } from "@hangar/provider-kit";
import type { Status } from "@hangar/protocol";
import { FakeKubeApi } from "./fake-api.ts";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, type KubeObject } from "./kube.ts";
import { DISK, inputsSecretName, MAIN, paths } from "./manifests.ts";

const NS = "envs";
const ENV = "env-diag";
const NAME = `hangar-${ENV}`;
const T0 = Date.parse("2026-03-01T10:00:00Z");
const config = { namespace: NS, bundleImage: "registry.internal/hangar-bundle:1", runtimePorts: {} };

const fake = new FakeKubeApi();
let url = "";
beforeAll(async () => {
  url = await fake.listen();
});
afterAll(() => fake.close());
beforeEach(() => {
  fake.objects.clear();
  fake.logs.clear();
  fake.routes = [];
  fake.exec = () => ({ stdout: "" });
});

const cond = (type: string, status: string, extra: object = {}) => ({ type, status, lastTransitionTime: new Date(T0).toISOString(), ...extra });
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

function event(object: string, reason: string, message: string, minutes = 0, type = "Warning"): KubeObject {
  const [kind, name] = object.split("/");
  return { metadata: { name: `${name}.${reason}.${minutes}` }, involvedObject: { kind, name }, type, reason, message, count: 3, lastTimestamp: at(minutes) };
}

interface Scenario {
  pod?: Record<string, unknown> | undefined;
  podSpec?: Record<string, unknown>;
  sandboxConditions?: object[];
  pvc?: Record<string, unknown>;
  events?: KubeObject[];
  logs?: Record<string, string>;
  secrets?: Record<string, string>;
}

async function statusOf(scenario: Scenario, minutesLater = 1): Promise<Status> {
  fake.put(`${paths.sandboxes(NS)}/${NAME}`, {
    metadata: { name: NAME, creationTimestamp: at(0), labels: { "hangar.dev/env-id": ENV }, annotations: { "hangar.dev/owner": "alice" } },
    spec: { operatingMode: "Running" },
    status: { conditions: scenario.sandboxConditions ?? [cond("Ready", "False")] },
  });
  const inputs = { envId: ENV, owner: "alice", spec: {}, runtimes: [], secrets: scenario.secrets ?? {} };
  fake.put(`${paths.secrets(NS)}/${inputsSecretName(ENV)}`, { metadata: { name: inputsSecretName(ENV) }, data: { "inputs.json": Buffer.from(JSON.stringify(inputs)).toString("base64") } });
  if (scenario.pod) {
    fake.put(`${paths.pods(NS)}/${NAME}`, {
      metadata: { name: NAME, creationTimestamp: at(0) },
      spec: { containers: [{ name: MAIN, image: "registry.internal/python:3.12", resources: { limits: { memory: "4000M" } } }], initContainers: [{ name: "hangar-bundle", image: "b" }], ...scenario.podSpec },
      status: scenario.pod,
    });
  }
  if (scenario.pvc) fake.put(`${paths.pvcs(NS)}/${DISK}-${NAME}`, { metadata: { name: `${DISK}-${NAME}` }, status: scenario.pvc });
  for (const e of scenario.events ?? []) fake.put(`/api/v1/namespaces/${NS}/events/${e.metadata.name}`, e);
  for (const [key, text] of Object.entries(scenario.logs ?? {})) fake.logs.set(key, text);
  const provider = kubernetesProvider({ config, client: kubeClient({ server: url, token: fake.token }), now: () => T0 + minutesLater * 60_000 });
  return inProcessClient(provider).call("status", { envId: ENV });
}

const initDone = [{ name: "hangar-bundle", state: { terminated: { exitCode: 0, reason: "Completed" } }, ready: true, restartCount: 0 }];
const scheduled = cond("PodScheduled", "True");

describe("kubernetes diagnostics", () => {
  it("explains an unschedulable pod", async () => {
    const status = await statusOf({
      pod: { phase: "Pending", conditions: [cond("PodScheduled", "False", { reason: "Unschedulable", message: "0/3 nodes are available: 3 Insufficient memory." })] },
      events: [event(`Pod/${NAME}`, "FailedScheduling", "0/3 nodes are available: 3 Insufficient memory.")],
    });
    expect(status).toMatchObject({ state: "pending", phase: "unschedulable", message: "0/3 nodes are available: 3 Insufficient memory.", problem: { code: "insufficient_resources", retryable: true, phase: "scheduling" } });
    expect(status.diagnostics!.pod).toMatchObject({ name: NAME, phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] });
    expect(status.diagnostics!.events[0]).toMatchObject({ type: "Warning", reason: "FailedScheduling", object: `Pod/${NAME}`, count: 3 });
  });

  it("does not explain a pending environment in its first 20 seconds", async () => {
    const status = await statusOf({ pod: { phase: "Pending", conditions: [cond("PodScheduled", "False", { reason: "Unschedulable" })] } }, 0.1);
    expect(status.diagnostics).toBeUndefined();
  });

  it("explains image pull back-off, and fails once the image cannot exist", async () => {
    const pulling = (message: string) =>
      statusOf({
        pod: { phase: "Pending", conditions: [scheduled], initContainerStatuses: initDone, containerStatuses: [{ name: MAIN, image: "registry.internal/python:3.12", state: { waiting: { reason: "ImagePullBackOff", message: 'Back-off pulling image "registry.internal/python:3.12"' } }, restartCount: 0 }] },
        events: [event(`Pod/${NAME}`, "Failed", message)],
      });
    expect(await pulling('Failed to pull image "registry.internal/python:3.12": rpc error: code = Unknown desc = failed to resolve reference: 401 Unauthorized')).toMatchObject({
      state: "provisioning",
      phase: "image-pull",
      message: "Back-off pulling image registry.internal/python:3.12: 401 Unauthorized",
      problem: { code: "image_unavailable", phase: "image", detail: "ImagePullBackOff" },
    });
    expect(await pulling('Failed to pull image "registry.internal/python:3.12": manifest unknown')).toMatchObject({ state: "failed", problem: { code: "image_unavailable", retryable: false } });
  });

  it("explains a Pending PVC", async () => {
    const status = await statusOf({
      pod: { phase: "Pending", conditions: [cond("PodScheduled", "False", { reason: "Unschedulable", message: "pod has unbound immediate PersistentVolumeClaims" })] },
      pvc: { phase: "Pending" },
      events: [event(`PersistentVolumeClaim/${DISK}-${NAME}`, "ProvisioningFailed", 'storageclass.storage.k8s.io "fast-ssd" not found')],
    });
    expect(status).toMatchObject({
      phase: "disk",
      message: `PVC ${DISK}-${NAME} is Pending: storageclass.storage.k8s.io "fast-ssd" not found`,
      problem: { code: "disk_unavailable", phase: "disk" },
    });
  });

  it("explains a crash loop with the previous instance's last log line, redacting secrets", async () => {
    const status = await statusOf({
      pod: {
        phase: "Running",
        conditions: [scheduled, cond("Ready", "False", { reason: "ContainersNotReady" })],
        initContainerStatuses: initDone,
        containerStatuses: [{ name: MAIN, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 40s" } }, lastState: { terminated: { exitCode: 2, reason: "Error" } }, restartCount: 4, ready: false }],
      },
      logs: { [`${NAME}/hangar-bundle`]: "copied\n", [`${NAME}/${MAIN} (previous)`]: "hangar: waiting\nusing key sk-live-secret\nhangar: cannot write /run/hangar\n" },
      secrets: { "llm-key": "sk-live-secret" },
    });
    expect(status).toMatchObject({ state: "failed", phase: "crash-loop", message: "hangar-init exited 2 (restarting): hangar: cannot write /run/hangar", problem: { code: "environment_crashed" } });
    expect(status.diagnostics!.logs).toEqual([
      { source: `${NAME}/hangar-bundle`, lines: ["copied"] },
      { source: `${NAME}/${MAIN} (previous)`, lines: ["hangar: waiting", "using key ***", "hangar: cannot write /run/hangar"] },
    ]);
    expect(status.diagnostics!.pod!.containers).toEqual([
      { name: "hangar-bundle", init: true, ready: true, restartCount: 0, state: "terminated", reason: "Completed", exitCode: 0 },
      { name: MAIN, init: false, ready: false, restartCount: 4, state: "waiting", reason: "CrashLoopBackOff", message: "back-off 40s", lastState: { state: "terminated", reason: "Error", exitCode: 2 } },
    ]);
  });

  it("explains admission and quota rejections from the Sandbox controller's events", async () => {
    const scc = await statusOf({ events: [event(`Sandbox/${NAME}`, "FailedCreate", `pods "${NAME}" is forbidden: unable to validate against any security context constraint`)] });
    expect(scc).toMatchObject({ state: "failed", phase: "admission", problem: { code: "admission_denied", retryable: false } });
    const quota = await statusOf({ events: [event(`Sandbox/${NAME}`, "FailedCreate", `pods "${NAME}" is forbidden: exceeded quota: team, requested: limits.memory=8Gi, used: limits.memory=30Gi, limited: limits.memory=32Gi`)] });
    expect(quota).toMatchObject({ state: "failed", phase: "admission", problem: { code: "quota_exceeded", retryable: false } });
  });

  it("explains an eviction for ephemeral storage, failing only when the pod will not be recreated", async () => {
    const pod = { phase: "Failed", reason: "Evicted", message: "The node was low on resource: ephemeral-storage. Container workspace was using 12Gi, request is 0.", conditions: [scheduled] };
    const recreating = await statusOf({ pod });
    expect(recreating).toMatchObject({ state: "provisioning", phase: "evicted", problem: { code: "out_of_disk", retryable: false } });
    expect(recreating.message).toContain("set hostRequirements.storage");
    expect(recreating.diagnostics!.pod).toMatchObject({ phase: "Failed", reason: "Evicted" });
    const final = await statusOf({ pod, sandboxConditions: [cond("Finished", "True", { message: "pod failed" })] });
    expect(final).toMatchObject({ state: "failed", phase: "evicted", problem: { code: "out_of_disk" } });
  });

  it("explains OOMKilled with restarts, naming the memory limit", async () => {
    const status = await statusOf({
      pod: {
        phase: "Running",
        qosClass: "Guaranteed",
        conditions: [scheduled],
        initContainerStatuses: initDone,
        containerStatuses: [{ name: MAIN, state: { running: {} }, lastState: { terminated: { exitCode: 137, reason: "OOMKilled" } }, restartCount: 2, ready: false }],
      },
      podSpec: { nodeName: "node-1" },
    });
    expect(status).toMatchObject({ phase: "out-of-memory", problem: { code: "out_of_memory", retryable: false, detail: "OOMKilled" } });
    expect(status.message).toBe("workspace was OOMKilled (exit 137) (2 restarts) at its 4000M memory limit — raise hostRequirements.memory");
    expect(status.diagnostics!.pod).toMatchObject({ node: "node-1", qosClass: "Guaranteed" });
  });

  it("explains preemption from the DisruptionTarget condition, and a lost node", async () => {
    const preempted = await statusOf({ pod: { phase: "Running", conditions: [scheduled, cond("DisruptionTarget", "True", { reason: "PreemptionByScheduler", message: "high-priority pod" })], containerStatuses: [{ name: MAIN, state: { running: {} } }] } });
    expect(preempted).toMatchObject({ phase: "preempted", problem: { code: "evicted", retryable: true, detail: "PreemptionByScheduler" } });
    const lost = await statusOf({ pod: { phase: "Failed", reason: "NodeLost", message: "Node node-3 which was running pod is unresponsive", conditions: [scheduled] } });
    expect(lost).toMatchObject({ state: "provisioning", phase: "node-lost", problem: { code: "node_lost", retryable: true } });
  });

  it("explains ContainerCreating stuck on a volume mount", async () => {
    const status = await statusOf({
      pod: { phase: "Pending", conditions: [scheduled], initContainerStatuses: initDone, containerStatuses: [{ name: MAIN, state: { waiting: { reason: "ContainerCreating" } }, restartCount: 0 }] },
      podSpec: { nodeName: "node-1" },
      events: [event(`Pod/${NAME}`, "FailedMount", 'MountVolume.SetUp failed for volume "hangar-disk": mount failed: exit status 32')],
    });
    expect(status).toMatchObject({ state: "provisioning", phase: "volume", problem: { code: "disk_unavailable", phase: "disk", detail: "FailedMount" } });
  });

  it("leaves a Running but not Ready pod (bootstrap still running) as bootstrapping, with the pod summary", async () => {
    fake.exec = () => ({ stdout: JSON.stringify({ state: "running", step: "clone", updatedAt: at(1) }) });
    const status = await statusOf({
      pod: { phase: "Running", conditions: [scheduled, cond("ContainersReady", "False"), cond("Ready", "False", { reason: "ContainersNotReady" })], initContainerStatuses: initDone, containerStatuses: [{ name: MAIN, state: { running: {} }, started: true, ready: false, restartCount: 0 }] },
      podSpec: { nodeName: "node-1" },
      events: [event(`Pod/${NAME}`, "Unhealthy", "Readiness probe failed:")],
    });
    expect(status).toMatchObject({ state: "bootstrapping", phase: "clone" });
    expect(status.problem).toBeUndefined();
    expect(status.diagnostics!.pod!.conditions).toContainEqual({ type: "Ready", status: "False", reason: "ContainersNotReady" });
    expect(status.diagnostics!.pod!.containers[1]).toMatchObject({ name: MAIN, started: true, ready: false, state: "running" });
  });

  it("says an image without /bin/sh cannot run the probe, and a copy that failed", async () => {
    const probe = (state: Record<string, unknown>, lastState?: Record<string, unknown>) => ({ name: "hangar-probe", state, ...(lastState ? { lastState } : {}), ready: false, restartCount: 2 });
    const noShell = await statusOf({
      pod: { phase: "Pending", conditions: [scheduled], initContainerStatuses: [probe({ waiting: { reason: "CrashLoopBackOff" } }, { terminated: { exitCode: 128, reason: "StartError" } }), { name: "hangar-bundle", state: { waiting: { reason: "PodInitializing" } } }] },
    });
    expect(noShell).toMatchObject({ state: "failed", phase: "bundle", problem: { code: "bootstrap_failed", retryable: false, phase: "image" } });
    expect(noShell.message).toContain("the environment image has no /bin/sh");
    const copyFailed = await statusOf({
      pod: { phase: "Pending", conditions: [scheduled], initContainerStatuses: [{ name: "hangar-probe", state: { terminated: { exitCode: 0 } } }, { name: "hangar-bundle", state: { terminated: { exitCode: 1 } }, restartCount: 0 }] },
    });
    expect(copyFailed).toMatchObject({ state: "failed", phase: "bundle", message: "bundle copy exited 1" });
  });

  it("still answers status when events and logs are forbidden", async () => {
    fake.routes = [({ path }) => (/\/events$|\/log$/.test(path) ? { status: 403, body: { message: "forbidden" } } : undefined)];
    const status = await statusOf({
      pod: { phase: "Running", conditions: [scheduled], initContainerStatuses: initDone, containerStatuses: [{ name: MAIN, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1 } }, restartCount: 3 }] },
    });
    expect(status).toMatchObject({ state: "failed", phase: "crash-loop" });
    expect(status.diagnostics!.events.map((e) => e.message)).toEqual(["cannot read events: forbidden", "cannot read logs: forbidden"]);
    expect(status.diagnostics!.logs).toEqual([]);
  });

  it("reads bootstrap.json when ready: degraded runtimes and the busy signal", async () => {
    fake.exec = () => ({
      stdout: JSON.stringify({ state: "ready", activeAt: at(30), runtimes: [{ name: "t3-server", version: "1", kind: "ws", port: 3773, healthy: false, error: "EADDRINUSE" }], updatedAt: at(1) }),
    });
    const status = await statusOf({
      sandboxConditions: [cond("Ready", "True")],
      pod: { phase: "Running", conditions: [scheduled], containerStatuses: [{ name: MAIN, state: { running: {} }, ready: true, restartCount: 0 }] },
    });
    expect(status).toMatchObject({ state: "ready", phase: "degraded", message: "unhealthy runtime: t3-server (EADDRINUSE)", problem: { code: "runtime_crashed", phase: "runtime:t3-server" } });
    expect(status.lastActiveAt).toBe(at(30));
  });
});
