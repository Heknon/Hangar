import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { componentsScript, resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance } from "@hangar/provider-kit";
import type { ResolvedSpec } from "@hangar/protocol";
import { parseConfig } from "./config.ts";
import { FakeKubeApi } from "./fake-api.ts";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, parseKubeconfig, type KubeObject } from "./kube.ts";
import { DISK, MAIN, diskClaim, diskName, inputsSecretName, networkPolicy, paths, pod, podSpec, poolName, service, warmPod } from "./manifests.ts";
import { observe, withBootstrap } from "./status.ts";

const NS = "hangar-envs";
const baseConfig = {
  namespace: NS,
  bundleImage: "registry.internal/hangar-bundle:0.1.0",
  storageClass: "fast",
  networkProfiles: { restricted: { egress: ["10.20.0.0/16:443", { host: "github.com", cidrs: ["140.82.112.0/20"], ports: [22, 443] }] } },
  warmPools: { python: { replicas: 2 } },
  runtimePorts: { "t3-server": 8080 },
};
const config = parseConfig(baseConfig);

const spec = (extra: Record<string, unknown> = {}): ResolvedSpec =>
  resolveSpec({
    defaults: {
      image: "registry.internal/python:3.12",
      hostRequirements: { cpus: 2, memory: "4gb", storage: "20gb" },
      containerEnv: { LANG: "C.UTF-8", TOKEN: "${secret:llm-key}" },
      remoteUser: "dev",
      customizations: { hangar: { network: "restricted", secrets: ["llm-key"], runtimes: ["t3-server"] } },
      ...extra,
    },
  }).spec;

type PodSpec = Record<string, unknown> & { containers: (Record<string, unknown> & { env: { name: string }[]; readinessProbe: { exec: { command: string[] } } })[]; volumes: Record<string, unknown>[] };

describe("manifests", () => {
  it("builds an environment's pod per the bundle contract, its disk a PersistentVolumeClaim", () => {
    const object = pod("hangar-env-abc", { "hangar.dev/env-id": "env-abc" }, spec(), config, { inputsSecret: "hangar-env-abc-inputs", disk: { claimName: "hangar-env-abc-disk" } });
    expect(object).toMatchObject({ apiVersion: "v1", kind: "Pod", metadata: { name: "hangar-env-abc", namespace: NS, labels: { "hangar.dev/env-id": "env-abc" } } });
    expect(object.spec).toEqual({
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: "Always",
      terminationGracePeriodSeconds: 10,
      securityContext: { seccompProfile: { type: "RuntimeDefault" } },
      initContainers: [
        // The image probe runs in the environment image, so the copy skips what the image already has.
        {
          name: "hangar-probe",
          image: "registry.internal/python:3.12",
          imagePullPolicy: "IfNotPresent",
          command: ["/bin/sh", "-c", componentsScript(), "hangar-components", "detect", "/mnt/hangar/.image", "node=node", "t3=t3", "claude-code=claude", "codex=codex", "opencode=opencode", "python=python3", "uv=uv"],
          env: [
            { name: "LANG", value: "C.UTF-8" },
            { name: "HANGAR_HOME", value: "/opt/hangar" },
          ],
          securityContext: {
            runAsUser: 0,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"], add: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"] },
          },
          volumeMounts: [{ name: "hangar-bundle", mountPath: "/mnt/hangar" }],
        },
        {
          name: "hangar-bundle",
          image: "registry.internal/hangar-bundle:0.1.0",
          imagePullPolicy: "IfNotPresent",
          command: ["/bin/sh", "-c", componentsScript(), "hangar-components", "copy", "/opt/hangar", "/mnt/hangar", "node", "t3", "claude-code", "codex", "opencode", "python", "uv"],
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
          volumeMounts: [{ name: "hangar-bundle", mountPath: "/mnt/hangar" }],
        },
      ],
      containers: [
        {
          name: MAIN,
          image: "registry.internal/python:3.12",
          imagePullPolicy: "IfNotPresent",
          command: ["/opt/hangar/bin/hangar", "environment", "boot"],
          env: [
            { name: "LANG", value: "C.UTF-8" },
            { name: "HANGAR_HOME", value: "/opt/hangar" },
            { name: "HANGAR_INPUTS", value: "/run/hangar/inputs/inputs.json" },
          ],
          resources: { requests: { cpu: "2", memory: "4000M" }, limits: { cpu: "2", memory: "4000M" } },
          securityContext: {
            runAsUser: 0,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"], add: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"] },
          },
          readinessProbe: {
            exec: { command: ["/bin/sh", "-c", `grep -q '"state": *"ready"' /run/hangar/bootstrap.json`] },
            periodSeconds: 2,
            failureThreshold: 1,
          },
          volumeMounts: [
            { name: "hangar-bundle", mountPath: "/opt/hangar", readOnly: true },
            { name: "hangar-run", mountPath: "/run/hangar" },
            { name: "hangar-inputs", mountPath: "/run/hangar/inputs", readOnly: true },
            { name: DISK, mountPath: "/workspace", subPath: "workspace" },
            { name: DISK, mountPath: "/home/dev", subPath: "home" },
          ],
        },
      ],
      volumes: [
        { name: "hangar-bundle", emptyDir: {} },
        { name: "hangar-run", emptyDir: { medium: "Memory" } },
        { name: "hangar-inputs", secret: { secretName: "hangar-env-abc-inputs", defaultMode: 0o400 } },
        { name: DISK, persistentVolumeClaim: { claimName: "hangar-env-abc-disk" } },
      ],
    });
    expect(diskClaim("hangar-env-abc-disk", spec(), config, { "hangar.dev/env-id": "env-abc" })).toEqual({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: "hangar-env-abc-disk", namespace: NS, labels: { "hangar.dev/env-id": "env-abc", "hangar.dev/role": "disk" } },
      spec: { accessModes: ["ReadWriteOnce"], storageClassName: "fast", resources: { requests: { storage: "20000M" } } },
    });
  });

  it("runs restricted and sandboxed when configured, on an emptyDir without a disk", () => {
    const restricted = parseConfig({ ...baseConfig, restricted: true, isolation: "sandboxed", runtimeClassName: "kata" });
    const p = podSpec(spec({ remoteUser: undefined }), restricted, { inputsSecret: "s" }) as unknown as PodSpec;
    expect(p.runtimeClassName).toBe("kata");
    expect(p.securityContext).toEqual({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    expect(p.containers[0]!.securityContext).toEqual({
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(p.containers[0]!.env as unknown[]).toContainEqual({ name: "HOME", value: "/home/hangar" });
    expect(p.volumes).toContainEqual({ name: DISK, emptyDir: {} });
  });

  it("mounts a sub-directory of a shared disk", () => {
    const p = podSpec(spec(), config, { disk: { claimName: "shared", subPathPrefix: "envs/env-abc/" } }) as unknown as PodSpec & { containers: { volumeMounts: { subPath?: string }[] }[] };
    expect(p.containers[0]!.volumeMounts.map((m) => m.subPath).filter(Boolean)).toEqual(["envs/env-abc/workspace", "envs/env-abc/home"]);
  });

  it("always lets environments reach the broker's egress CIDRs, whatever the profile", () => {
    const withBroker = parseConfig({ ...baseConfig, brokerEgress: [{ cidr: "10.96.0.10/32", ports: [8080] }] });
    const egress = (networkPolicy("env-abc", spec({ customizations: { hangar: { network: undefined, secrets: ["llm-key"] } } }), withBroker, { labels: {} }).spec as { egress: unknown[] }).egress;
    expect(egress).toHaveLength(2);
    expect(egress[1]).toEqual({ to: [{ ipBlock: { cidr: "10.96.0.10/32" } }], ports: [{ protocol: "TCP", port: 8080 }] });
  });

  it("builds a default-deny NetworkPolicy with DNS, the profile and gateway ingress", () => {
    expect(networkPolicy("env-abc", spec(), config, { labels: {} }).spec).toEqual({
      podSelector: { matchLabels: { "hangar.dev/env-id": "env-abc" } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          from: [
            { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "hangar" } }, podSelector: { matchLabels: { "app.kubernetes.io/name": "hangar-gateway" } } },
          ],
        },
      ],
      egress: [
        {
          to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
          ports: [
            { protocol: "UDP", port: 53 },
            { protocol: "TCP", port: 53 },
          ],
        },
        { to: [{ ipBlock: { cidr: "10.20.0.0/16" } }], ports: [{ protocol: "TCP", port: 443 }] },
        {
          to: [{ ipBlock: { cidr: "140.82.112.0/20" } }],
          ports: [
            { protocol: "TCP", port: 22 },
            { protocol: "TCP", port: 443 },
          ],
        },
      ],
    });
  });

  it("builds warm pods without per-env inputs, labelled with their pool, each with its own disk", () => {
    const name = `${poolName("python", "123")}-a1b2c3`;
    const warm = warmPod(name, poolName("python", "123"), "123", "python", spec(), config, true);
    const p = warm.spec as unknown as PodSpec;
    expect(warm.metadata.labels).toEqual({ "hangar.dev/managed": "true", "hangar.dev/pool": "hangar-pool-python-123", "hangar.dev/shape": "123", "hangar.dev/role": "pool" });
    expect(p.volumes).toContainEqual({ name: DISK, persistentVolumeClaim: { claimName: diskName(name) } });
    expect(p.volumes.map((v) => v.name)).not.toContain("hangar-inputs");
    expect(p.containers[0]!.env.map((e) => e.name)).not.toContain("HANGAR_INPUTS");
    expect(p.containers[0]!.readinessProbe.exec.command[2]).toMatch(/^test ! -e \/run\/hangar\/\.inputs-delivered \|\| grep/);
    expect((warmPod(name, "p", "123", "python", spec(), config, false).spec as unknown as PodSpec).volumes).toContainEqual({ name: DISK, emptyDir: {} });
  });

  it("builds a ClusterIP Service", () => {
    expect(service("env-abc", { a: "b" }, [8080, 3000, 8080], config, {}).spec).toEqual({
      type: "ClusterIP",
      selector: { a: "b" },
      ports: [
        { name: "p3000", port: 3000, targetPort: 3000, protocol: "TCP" },
        { name: "p8080", port: 8080, targetPort: 8080, protocol: "TCP" },
      ],
    });
  });

  it("refuses what it cannot run", () => {
    expect(() => podSpec(spec({ image: undefined, build: { dockerfile: "Dockerfile" } }), config, {})).toThrow(/prebuilt images/);
    expect(() => podSpec(spec({ features: { "ghcr.io/x/y:1": {} } }), config, {})).toThrow(/features/);
    expect(() => podSpec(spec({ customizations: { hangar: { secrets: ["llm-key"], network: "nope" } } }), config, {})).toThrow(/network profile nope/);
    expect(() => parseConfig({ ...baseConfig, networkProfiles: { x: { egress: ["github.com:443"] } } })).toThrow(/NetworkPolicy matches IPs only/);
  });
});

const cond = (type: string, status: string, extra: object = {}) => ({ type, status, ...extra });
const obj = (name: string, rest: Partial<KubeObject> = {}): KubeObject => ({ metadata: { name }, ...rest });
const runningPod = (extra: object = {}) =>
  obj("p", {
    status: {
      phase: "Running",
      conditions: [cond("PodScheduled", "True")],
      initContainerStatuses: [{ name: "hangar-bundle", state: { terminated: { exitCode: 0 } } }],
      containerStatuses: [{ name: MAIN, state: { running: {} }, ready: false }],
      ...extra,
    },
  });

describe("status mapping", () => {
  const anchor = (desired = "running", extra: Partial<KubeObject["metadata"]> = {}) => obj("a", { metadata: { name: "a", annotations: { "hangar.dev/desired": desired }, ...extra } });
  it("maps the desired state and the pod's status", () => {
    expect(observe(anchor(), runningPod({ conditions: [cond("PodScheduled", "True"), cond("Ready", "True")] }), false)).toEqual({ state: "ready", readBootstrap: true });
    expect(observe(anchor("paused"), undefined, false)).toEqual({ state: "paused" });
    expect(observe(anchor("paused"), runningPod(), false)).toEqual({ state: "pausing" });
    expect(observe(anchor(), undefined, false)).toMatchObject({ state: "failed", problem: { code: "environment_crashed", retryable: true } });
    expect(observe(anchor(), obj("p", { status: { phase: "Failed" } }), false)).toEqual({ state: "failed", message: "pod failed" });
    expect(observe(anchor(), obj("p", { metadata: { name: "p", deletionTimestamp: "2026-01-01T00:00:00Z" } }), false)).toMatchObject({ state: "pending" });
    expect(observe(anchor(), obj("p", { status: { phase: "Pending", conditions: [cond("PodScheduled", "False", { message: "0/3 nodes have enough cpu" })] } }), false)).toEqual({
      state: "pending",
      message: "0/3 nodes have enough cpu",
    });
    expect(
      observe(anchor(), obj("p", { status: { phase: "Pending", conditions: [cond("PodScheduled", "True")], initContainerStatuses: [{ name: "hangar-bundle", state: { waiting: { reason: "ImagePullBackOff" } } }] } }), false),
    ).toEqual({ state: "provisioning", phase: "bundle", message: "ImagePullBackOff" });
    expect(observe(anchor(), runningPod({ containerStatuses: [{ name: MAIN, state: { waiting: { reason: "InvalidImageName", message: "bad ref" } } }] }), false)).toEqual({
      state: "failed",
      phase: "image",
      message: "InvalidImageName: bad ref",
    });
    expect(observe(anchor(), runningPod({ containerStatuses: [{ name: MAIN, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 3 } } }] }), false)).toEqual({
      state: "failed",
      phase: "init",
      message: "hangar environment boot exited 3 (restarting)",
    });
    expect(observe(anchor(), runningPod(), false)).toEqual({ state: "bootstrapping", phase: "init", readBootstrap: true });
    expect(observe(anchor("running", { deletionTimestamp: "2026-01-01T00:00:00Z" }), undefined, true)).toEqual({ state: "deleted" });
    // A warm pod is Ready while idle, so readiness alone is not enough.
    expect(observe(anchor(), runningPod({ conditions: [cond("PodScheduled", "True"), cond("Ready", "True")] }), true)).toEqual({ state: "bootstrapping", phase: "init", readBootstrap: true });
  });

  it("refines with bootstrap.json", () => {
    const running = { state: "bootstrapping" as const, phase: "init", readBootstrap: true };
    const report = (state: "running" | "ready" | "failed", extra: object = {}) => ({ state, log: [], runtimes: [], updatedAt: "now", ...extra });
    expect(withBootstrap(running, undefined, false)).toEqual({ state: "bootstrapping", phase: "inputs" });
    expect(withBootstrap(running, report("running", { step: "clone" }), false)).toEqual({ state: "bootstrapping", phase: "clone" });
    expect(withBootstrap(running, report("failed", { step: "postCreateCommand", message: "exit 1", log: ["a", "b"] }), false)).toMatchObject({
      state: "failed",
      phase: "postCreateCommand",
      message: "exit 1\na\nb",
      problem: { code: "bootstrap_failed", phase: "bootstrap:postCreateCommand", retryable: false },
    });
    expect(withBootstrap(running, report("ready"), false)).toEqual({ state: "bootstrapping", phase: "runtimes" });
    expect(withBootstrap(running, report("ready"), true)).toEqual({ state: "ready" });
    expect(withBootstrap({ state: "ready", readBootstrap: true }, report("ready"), false)).toEqual({ state: "ready" });
    expect(withBootstrap({ state: "ready", readBootstrap: true }, undefined, false)).toEqual({ state: "ready" });
  });
});

describe("kubeconfig", () => {
  it("reads token and client-certificate users", () => {
    const text = `
apiVersion: v1
current-context: a
contexts:
- name: a
  context: { cluster: c, user: u, namespace: team }
- name: b
  context: { cluster: c, user: cert }
clusters:
- name: c
  cluster: { server: "https://k8s.example:6443/", certificate-authority-data: ${Buffer.from("CA").toString("base64")} }
users:
- name: u
  user: { token: abc }
- name: cert
  user: { client-certificate-data: ${Buffer.from("CERT").toString("base64")}, client-key-data: ${Buffer.from("KEY").toString("base64")} }
`;
    expect(parseKubeconfig(text)).toEqual({ server: "https://k8s.example:6443", ca: Buffer.from("CA"), token: "abc", namespace: "team" });
    expect(parseKubeconfig(text, "b")).toEqual({ server: "https://k8s.example:6443", ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(() => parseKubeconfig(text.replace("user: { token: abc }", "user: { exec: { command: aws } }"))).toThrow(/exec/);
  });
});

/** Just enough of the kubelet, graceful pod deletion and hangar environment boot to drive the provider. */
function simulateCluster(fake: FakeKubeApi, options: { deleteLagMs?: number } = {}) {
  const pods = new Map<string, { uid: string; ticks: number; delivered: string | undefined; cold: boolean; generation: number }>();
  const terminating = new Map<string, number>();
  let generations = 0;
  const hasInputs = (name: string) => {
    const sim = pods.get(name);
    return sim ? sim.cold || sim.delivered !== undefined : false;
  };
  // Pods shut down gracefully, and a disk goes only after its pod (pvc-protection): a DELETE marks
  // them, they go once the lag has passed, and a POST of the same name meanwhile is a conflict.
  fake.routes.push(({ method, path }) => {
    if (method !== "DELETE" || !(path.startsWith(`${paths.pods(NS)}/`) || path.startsWith(`${paths.pvcs(NS)}/`)) || !(options.deleteLagMs ?? 0)) return undefined;
    const existing = fake.objects.get(path);
    if (!existing) return undefined;
    if (!terminating.has(path)) terminating.set(path, Date.now());
    fake.put(path, { ...existing, metadata: { ...existing.metadata, deletionTimestamp: new Date().toISOString() } });
    return { status: 200, body: existing };
  });
  fake.onRequest = () => {
    for (const [path, since] of terminating) {
      if (Date.now() - since < (options.deleteLagMs ?? 0)) continue;
      fake.objects.delete(path);
      terminating.delete(path);
    }
    for (const p of fake.list(paths.pods(NS))) {
      const name = p.metadata.name;
      if (p.metadata.deletionTimestamp) continue;
      let sim = pods.get(name);
      if (!sim || sim.uid !== p.metadata.uid) {
        const volumes = (p.spec as { volumes: { name: string }[] }).volumes;
        sim = { uid: p.metadata.uid!, ticks: 0, delivered: undefined, cold: volumes.some((v) => v.name === "hangar-inputs"), generation: ++generations };
        pods.set(name, sim);
      }
      sim.ticks++;
      const bootstrapped = hasInputs(name) && sim.ticks >= 3;
      const ready = bootstrapped || (!sim.cold && !sim.delivered);
      const status = {
        phase: "Running",
        conditions: [cond("PodScheduled", "True"), cond("Ready", ready ? "True" : "False")],
        initContainerStatuses: [{ name: "hangar-bundle", state: { terminated: { exitCode: 0 } } }],
        containerStatuses: [{ name: MAIN, state: { running: {} }, ready }],
      };
      // Like the kubelet: write status (and bump resourceVersion) only when it changed.
      if (JSON.stringify(p.status) !== JSON.stringify(status)) fake.put(`${paths.pods(NS)}/${name}`, { ...p, status });
    }
  };
  fake.exec = ({ pod: name, command, stdin }) => {
    const script = command.at(-1)!;
    const sim = pods.get(name)!;
    if (script.includes("head -c")) {
      sim.delivered = stdin;
      return { exitCode: 0 };
    }
    // Like the real bundle: waiting for inputs is itself reported.
    if (!hasInputs(name)) return { stdout: JSON.stringify({ state: "running", step: "inputs", log: [], runtimes: [], updatedAt: "now" }) };
    const ready = sim.ticks >= 3;
    return {
      stdout: JSON.stringify({ state: ready ? "ready" : "running", step: ready ? undefined : "clone", runtimes: [{ name: "t3-server", version: "0.0.40", kind: "ws", port: 8080, healthy: ready }], updatedAt: "now" }),
    };
  };
  return pods;
}

const untilReady = async (client: ReturnType<typeof inProcessClient>, envId: string) => {
  while ((await client.call("status", { envId })).state !== "ready");
};

describe("provider against a fake API server", () => {
  const fake = new FakeKubeApi();
  let url = "";
  const pods = simulateCluster(fake);
  beforeAll(async () => {
    url = await fake.listen();
  });
  afterAll(() => fake.close());
  const provider = (extra: Record<string, unknown> = {}) => kubernetesProvider({ config: { ...baseConfig, ...extra }, client: kubeClient({ server: url, token: fake.token }) });
  const warmSpec = resolveSpec({ defaults: spec(), template: { name: "python", spec: {} } }).spec;
  const poolPods = () => fake.list(paths.pods(NS)).filter((p) => p.metadata.labels?.["hangar.dev/pool"]);

  it("passes conformance on the cold path (a pod and a disk per env), and deleting removes the disk", async () => {
    const results = await runConformance(inProcessClient(provider()), { spec: spec(), runtimes: [{ name: "t3-server" }], timeoutMs: 10_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(fake.requests).toContain(`POST ${paths.pods(NS)}`);
    expect(fake.requests).toContain(`POST ${paths.pvcs(NS)}`);
    expect(fake.requests).toContain(`POST ${paths.networkPolicies(NS)}`);
    expect(fake.requests.some((r) => r.startsWith("EXEC") && r.includes("bootstrap.json"))).toBe(true);
    expect([...fake.objects.keys()].filter((k) => k.includes("hangar-env-"))).toEqual([]);
  });

  it("passes conformance on the warm path: claims a ready warm pod and its disk, delivers inputs through exec, tops the pool up", async () => {
    const client = inProcessClient(provider());
    // The first create of a template misses (the pool is empty) and warms the pool for the next.
    const first = await client.call("create", { requestId: "warm-up", owner: "alice", spec: warmSpec, specHash: "h", runtimes: [{ name: "t3-server" }] });
    expect(poolPods()).toHaveLength(2);
    await client.call("list", {});
    fake.requests.length = 0;

    const results = await runConformance(client, { spec: warmSpec, runtimes: [{ name: "t3-server" }], timeoutMs: 10_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(fake.requests.some((r) => r.startsWith(`PATCH ${paths.pods(NS)}/hangar-pool-python-`))).toBe(true);
    expect(fake.requests.some((r) => r.startsWith(`PATCH ${paths.pvcs(NS)}/hangar-pool-python-`))).toBe(true);
    const delivered = [...pods.values()].map((p) => p.delivered).filter(Boolean);
    expect(delivered.length).toBeGreaterThan(0);
    expect(JSON.parse(delivered[0]!)).toMatchObject({ owner: "conformance", spec: { image: "registry.internal/python:3.12" } });
    // Claimed pods left the pool; the pool was topped back up.
    expect(poolPods()).toHaveLength(2);
    await client.call("delete", { envId: first.envId });
  });

  it("holds the pod to the architecture it reports, the cluster's one when the spec names none", async () => {
    const client = inProcessClient(provider({ architectures: ["arm64"] }));
    const { envId } = await client.call("create", { requestId: "arch-pinned", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }] });
    const pod = fake.objects.get(`${paths.pods(NS)}/hangar-${envId}`)!;
    expect((pod.spec as { nodeSelector?: Record<string, string> }).nodeSelector).toEqual({ "kubernetes.io/arch": "arm64" });
    expect((await client.call("status", { envId })).placement).toMatchObject({ arch: "arm64" });
    await client.call("delete", { envId });

    // Two architectures and none asked for: none reported, none pinned.
    const either = inProcessClient(provider({ architectures: ["amd64", "arm64"] }));
    const free = await either.call("create", { requestId: "arch-free", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }] });
    expect((fake.objects.get(`${paths.pods(NS)}/hangar-${free.envId}`)!.spec as { nodeSelector?: unknown }).nodeSelector).toBeUndefined();
    expect((await either.call("status", { envId: free.envId })).placement?.arch).toBeUndefined();
    await either.call("delete", { envId: free.envId });
  });

  it("a claimed warm environment keeps its disk across stop and start", async () => {
    const client = inProcessClient(provider());
    await client.call("list", {});
    const { envId } = await client.call("create", { requestId: "warm-keep", owner: "bob", spec: warmSpec, specHash: "h", runtimes: [{ name: "t3-server" }] });
    const anchor = () => fake.objects.get(`${paths.secrets(NS)}/${inputsSecretName(envId)}`)!.metadata.annotations!;
    const claimed = anchor()["hangar.dev/pod"]!;
    expect(claimed).toMatch(/^hangar-pool-python-/);
    expect(anchor()["hangar.dev/disk"]).toBe(diskName(claimed));
    await untilReady(client, envId);
    await client.call("pause", { envId });
    expect((await client.call("status", { envId })).state).toBe("paused");
    await client.call("resume", { envId });
    expect(anchor()["hangar.dev/pod"]).toBe(`hangar-${envId}`);
    const restarted = fake.objects.get(`${paths.pods(NS)}/hangar-${envId}`)!;
    expect((restarted.spec as { volumes: Record<string, unknown>[] }).volumes).toContainEqual({ name: DISK, persistentVolumeClaim: { claimName: diskName(claimed) } });
    await untilReady(client, envId);
    await client.call("delete", { envId });
    expect(fake.objects.has(`${paths.pvcs(NS)}/${diskName(claimed)}`)).toBe(false);
  });

  it("two creates racing for one warm pod do not both get it", async () => {
    for (const p of poolPods()) fake.objects.delete(`${paths.pods(NS)}/${p.metadata.name}`);
    const client = inProcessClient(provider({ warmPools: { python: { replicas: 1 } } }));
    const seed = await client.call("create", { requestId: "race-seed", owner: "carol", spec: warmSpec, specHash: "h" });
    await client.call("list", {});
    expect(poolPods()).toHaveLength(1);
    const [a, b] = await Promise.all(["race-a", "race-b"].map((requestId) => client.call("create", { requestId, owner: "carol", spec: warmSpec, specHash: "h" })));
    const podOf = (envId: string) => fake.objects.get(`${paths.secrets(NS)}/${inputsSecretName(envId)}`)!.metadata.annotations!["hangar.dev/pod"];
    expect(podOf(a!.envId)).not.toBe(podOf(b!.envId));
    expect([podOf(a!.envId), podOf(b!.envId)].filter((name) => name?.startsWith("hangar-pool-"))).toHaveLength(1);
    for (const { envId } of [seed, a!, b!]) await client.call("delete", { envId });
  });

  it("with a direct network, says so, gives the control runtime's Service as its direct address, and lets other environments in on 7022 alone", async () => {
    expect((await inProcessClient(provider()).call("capabilities", {})).network).toBeUndefined();
    const client = inProcessClient(provider({ directNetwork: "cluster-1", runtimePorts: { control: 7022 } }));
    expect((await client.call("capabilities", {})).network).toEqual({ direct: ["cluster-1"] });
    const { envId } = await client.call("create", { requestId: "r-direct", owner: "bob", spec: spec(), specHash: "h", runtimes: [{ name: "control" }] });
    await untilReady(client, envId);
    const host = `hangar-${envId}.${NS}.svc.cluster.local`;
    expect((await client.call("connect", { envId })).endpoints).toContainEqual({ runtime: "control", kind: "ws", url: `http://${host}:7022`, direct: [`ws://${host}:7022/`] });
    const policy = fake.objects.get(`${paths.networkPolicies(NS)}/hangar-${envId}`)!.spec as { ingress: unknown[]; egress: unknown[] };
    const environments = { podSelector: { matchLabels: { "hangar.dev/managed": "true", "hangar.dev/role": "environment" } } };
    expect(policy.ingress).toContainEqual({ from: [environments], ports: [{ protocol: "TCP", port: 7022 }] });
    expect(policy.egress).toContainEqual({ to: [environments], ports: [{ protocol: "TCP", port: 7022 }] });
    await client.call("delete", { envId });
  });

  it("start refreshes secrets, connect exposes ws ports through a Service, keepDisk keeps the PVC out of the environment", async () => {
    const client = inProcessClient(provider());
    const { envId } = await client.call("create", { requestId: "r-keep", owner: "bob", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" } });
    const secretPath = `${paths.secrets(NS)}/${inputsSecretName(envId)}`;
    const secrets = () => JSON.parse(Buffer.from(fake.objects.get(secretPath)!.data!["inputs.json"]!, "base64").toString()).secrets;
    expect(secrets()).toEqual({ "llm-key": "one" });
    await untilReady(client, envId);
    const { endpoints } = await client.call("connect", { envId });
    expect(endpoints).toEqual([{ runtime: "t3-server", kind: "ws", url: `http://hangar-${envId}.${NS}.svc.cluster.local:8080` }]);
    expect((fake.objects.get(`${paths.services(NS)}/hangar-${envId}`)!.spec as { selector: object }).selector).toEqual({ "hangar.dev/env-id": envId });

    await client.call("pause", { envId });
    await client.call("resume", { envId, secrets: { "llm-key": "two" } });
    expect(secrets()).toEqual({ "llm-key": "two" });

    const pvc = `${paths.pvcs(NS)}/${diskName(`hangar-${envId}`)}`;
    await client.call("delete", { envId, keepDisk: true });
    expect(fake.objects.get(pvc)?.metadata.labels).toMatchObject({ "hangar.dev/kept-from": envId });
    expect(fake.objects.get(pvc)?.metadata.labels?.["hangar.dev/env-id"]).toBeUndefined();
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
    fake.objects.delete(pvc);
  });

  it("a pod that is gone fails with a retryable problem, and start brings it back", async () => {
    const client = inProcessClient(provider());
    const { envId } = await client.call("create", { requestId: "r-gone", owner: "bob", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }] });
    await untilReady(client, envId);
    fake.objects.delete(`${paths.pods(NS)}/hangar-${envId}`);
    expect(await client.call("status", { envId })).toMatchObject({ state: "failed", problem: { code: "environment_crashed", retryable: true } });
    await client.call("resume", { envId });
    await untilReady(client, envId);
    await client.call("delete", { envId });
  });

  it("maps API errors", async () => {
    const bad = kubernetesProvider({ config: baseConfig, client: kubeClient({ server: url, token: "wrong" }) });
    await expect(inProcessClient(bad).call("status", { envId: "env-x" })).rejects.toMatchObject({ code: "unauthorized" });
    const down = kubernetesProvider({ config: baseConfig, client: kubeClient({ server: "http://127.0.0.1:1", token: "t" }) });
    await expect(inProcessClient(down).call("status", { envId: "env-x" })).rejects.toMatchObject({ code: "backend_unavailable" });
  });
});

describe("restart with graceful pod shutdown", () => {
  const fake = new FakeKubeApi();
  let url = "";
  const lag = { deleteLagMs: 150 };
  const pods = simulateCluster(fake, lag);
  beforeAll(async () => {
    url = await fake.listen();
  });
  afterAll(() => fake.close());
  const provider = (extra: Record<string, unknown> = {}) =>
    inProcessClient(kubernetesProvider({ config: { ...baseConfig, suspendPollMs: 1, ...extra }, client: kubeClient({ server: url, token: fake.token }) }));
  const inputsOf = (envId: string) => JSON.parse(Buffer.from(fake.objects.get(`${paths.secrets(NS)}/${inputsSecretName(envId)}`)!.data!["inputs.json"]!, "base64").toString());

  it("waits for the old pod to go before creating the new one, so stop then start is a real restart with fresh inputs", async () => {
    const client = provider();
    const hangar = { url: "http://hangar.test", token: "hgv_one" };
    const assertion = { issuer: "https://hangar.test", jwksUrl: "https://hangar.test/.well-known/jwks.json" };
    const { envId } = await client.call("create", { requestId: "lag", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" }, hangar, assertion });
    expect(inputsOf(envId)).toMatchObject({ hangar, assertion, secrets: { "llm-key": "one" } });
    await untilReady(client, envId);
    const name = `hangar-${envId}`;
    const before = pods.get(name)!.generation;

    await client.call("pause", { envId });
    expect(fake.objects.get(`${paths.pods(NS)}/${name}`)?.metadata.deletionTimestamp).toBeDefined();
    expect((await client.call("status", { envId })).state).toBe("pausing");
    await client.call("resume", { envId, secrets: { "llm-key": "two" }, hangar: { ...hangar, token: "hgv_two" } });
    expect(inputsOf(envId)).toMatchObject({ hangar: { token: "hgv_two" }, secrets: { "llm-key": "two" } });
    await untilReady(client, envId);
    expect(pods.get(name)!.generation).toBeGreaterThan(before);
    await client.call("delete", { envId });
  });

  it("keeps the create's trace context in inputs and replaces it with the start's", async () => {
    const client = provider();
    const first = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", otlpEndpoint: "http://otel.internal:4318" };
    const { envId } = await client.call("create", { requestId: "traced", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" }, telemetry: first });
    expect(inputsOf(envId).telemetry).toEqual(first);
    await untilReady(client, envId);
    await client.call("pause", { envId });
    const second = { traceparent: "00-1bf7651916cd43dd8448eb211c80319c-c7ad6b7169203331-01" };
    await client.call("resume", { envId, secrets: { "llm-key": "one" }, telemetry: second });
    expect(inputsOf(envId).telemetry).toEqual(second);
    await client.call("pause", { envId });
    await client.call("resume", { envId, secrets: { "llm-key": "one" } });
    expect(inputsOf(envId)).not.toHaveProperty("telemetry");
    await client.call("delete", { envId });
  });

  it("keeps each context field a start does not give", async () => {
    const client = provider();
    const { envId } = await client.call("create", { requestId: "context", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" }, context: { name: "my-app", url: "https://hangar.internal" } });
    await untilReady(client, envId);
    await client.call("pause", { envId });
    await client.call("resume", { envId, secrets: { "llm-key": "one" }, context: { name: "renamed" } });
    expect(inputsOf(envId).context).toMatchObject({ name: "renamed", url: "https://hangar.internal" });
    await client.call("delete", { envId });
  });

  it("a create that reuses an envId waits for its last pod and disk to go, never adopting them", async () => {
    const client = provider();
    const request = { requestId: "reused", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" } };
    const { envId } = await client.call("create", request);
    await untilReady(client, envId);
    const pod = `${paths.pods(NS)}/hangar-${envId}`;
    const disk = `${paths.pvcs(NS)}/${fake.list(paths.pvcs(NS)).find((p) => p.metadata.labels?.["hangar.dev/env-id"] === envId)!.metadata.name}`;
    const old = { pod: fake.objects.get(pod)!.metadata.uid, disk: fake.objects.get(disk)!.metadata.uid };
    await client.call("delete", { envId });
    expect([fake.objects.get(pod)?.metadata.deletionTimestamp, fake.objects.get(disk)?.metadata.deletionTimestamp].every(Boolean)).toBe(true);

    await client.call("create", { ...request, requestId: "reused-again", envId });
    expect(fake.objects.get(pod)!.metadata.uid).not.toBe(old.pod);
    expect(fake.objects.get(disk)!.metadata.uid).not.toBe(old.disk);
    expect(fake.objects.get(pod)!.metadata.deletionTimestamp).toBeUndefined();
    await untilReady(client, envId);
    await client.call("delete", { envId });
  });

  it("takes an envId another provider gave, the ssh provider's env-<host>-<id> too, up to the 48 characters its names allow (review round 2)", async () => {
    const client = provider();
    expect((await client.call("capabilities", {})).envIds).toEqual({ hosted: true, maxLength: 48 });
    const request = { requestId: "moved-ssh", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" }, envId: "env-h0-abc1" };
    expect((await client.call("create", request)).envId).toBe("env-h0-abc1");
    expect(fake.objects.has(`${paths.pods(NS)}/hangar-env-h0-abc1`)).toBe(true);
    await untilReady(client, "env-h0-abc1");
    await client.call("delete", { envId: "env-h0-abc1" });
    const long = `env-${"h".repeat(20)}-${"a".repeat(23)}`;
    expect(long.length).toBe(48);
    expect((await client.call("create", { ...request, requestId: "moved-long", envId: long })).envId).toBe(long);
    await client.call("delete", { envId: long });
    await expect(client.call("create", { ...request, requestId: "moved-too-long", envId: `${long}a` })).rejects.toMatchObject({ code: "invalid_spec" });
  });

  it("refuses a reused envId with a retryable conflict while its last life is still going", async () => {
    lag.deleteLagMs = 60_000;
    const client = provider({ suspendTimeoutSeconds: 0.05 });
    const request = { requestId: "reused-slow", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" } };
    const { envId } = await client.call("create", request);
    await untilReady(client, envId);
    await client.call("delete", { envId });
    await expect(client.call("create", { ...request, requestId: "reused-slow-2", envId })).rejects.toMatchObject({ code: "conflict", retryable: true, message: expect.stringContaining("still being deleted") });
    lag.deleteLagMs = 150;
  });

  it("gives up with a retryable error when the old pod never goes", async () => {
    lag.deleteLagMs = 60_000;
    const client = provider({ suspendTimeoutSeconds: 0.05 });
    const { envId } = await client.call("create", { requestId: "stuck", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" } });
    await untilReady(client, envId);
    await client.call("pause", { envId });
    await expect(client.call("resume", { envId })).rejects.toMatchObject({ code: "backend_unavailable", retryable: true });
  });
});

describe("storage volumes", () => {
  const fake = new FakeKubeApi();
  let url = "";
  simulateCluster(fake);
  beforeAll(async () => {
    url = await fake.listen();
  });
  afterAll(() => fake.close());
  const client = () => inProcessClient(kubernetesProvider({ config: baseConfig, client: kubeClient({ server: url, token: fake.token }) }));
  /** What policy writes after resolving `storage`. */
  const onVolume = (volume: Record<string, unknown>, template = "python"): ResolvedSpec => {
    const s = resolveSpec({ defaults: spec(), template: { name: template, spec: {} } }).spec;
    return { ...s, customizations: { ...s.customizations, hangar: { ...s.customizations.hangar, storage: volume.name as string, volume: volume as never } } };
  };
  const podOf = (envId: string) => fake.objects.get(`${paths.pods(NS)}/hangar-${envId}`)!;
  const mounts = (envId: string) => (podOf(envId).spec as { containers: { volumeMounts: { name: string; subPath?: string }[] }[] }).containers[0]!.volumeMounts.filter((m) => m.name === DISK);
  const claimOf = (envId: string) => ((podOf(envId).spec as { volumes: { name: string; persistentVolumeClaim?: { claimName: string } }[] }).volumes.find((v) => v.name === DISK)!.persistentVolumeClaim!.claimName);

  it("a shared (RWX) volume per template: environments share one claim, each in its own directory, and warm pools stay out of it", async () => {
    const c = client();
    const shared = onVolume({ name: "team-cache", scope: "template", key: "python", size: "200gb", access: "shared", class: "cephfs" });
    const a = await c.call("create", { requestId: "tpl-a", owner: "alice", spec: shared, specHash: "h" });
    const b = await c.call("create", { requestId: "tpl-b", owner: "bob", spec: shared, specHash: "h" });
    expect(claimOf(a.envId)).toBe(claimOf(b.envId));
    expect(mounts(a.envId).map((m) => m.subPath)).toEqual([`envs/${a.envId}/workspace`, `envs/${a.envId}/home`]);
    expect(mounts(b.envId).map((m) => m.subPath)).toEqual([`envs/${b.envId}/workspace`, `envs/${b.envId}/home`]);
    const claim = fake.objects.get(`${paths.pvcs(NS)}/${claimOf(a.envId)}`)!;
    expect(claim.metadata.labels).toMatchObject({ "hangar.dev/role": "volume", "hangar.dev/volume": "team-cache", "hangar.dev/scope": "template" });
    expect(claim.spec).toEqual({ accessModes: ["ReadWriteMany"], storageClassName: "cephfs", resources: { requests: { storage: "200000M" } } });
    expect(fake.list(paths.pods(NS)).filter((p) => p.metadata.labels?.["hangar.dev/pool"])).toEqual([]);

    // Deleting an environment removes its directory, never the volume.
    await c.call("delete", { envId: a.envId });
    expect(fake.objects.has(`${paths.pvcs(NS)}/${claimOf(b.envId)}`)).toBe(true);
    const cleanup = fake.objects.get(`${paths.pods(NS)}/hangar-${a.envId}-cleanup`)!;
    expect((cleanup.spec as { containers: { command: string[] }[] }).containers[0]!.command).toEqual(["/bin/sh", "-c", `rm -rf /volume/envs/${a.envId}/`]);
    expect(cleanup.metadata.labels).toMatchObject({ "hangar.dev/role": "cleanup", "hangar.dev/cleanup-of": a.envId });
    await c.call("delete", { envId: b.envId });
  });

  it("an exclusive (RWO) volume per user takes one running environment at a time", async () => {
    const c = client();
    const home = onVolume({ name: "user-home", scope: "user", key: "alice", size: "5gb", access: "exclusive" }, "dev");
    const first = await c.call("create", { requestId: "home-1", owner: "alice", spec: home, specHash: "h" });
    await untilReady(c, first.envId);
    await expect(c.call("create", { requestId: "home-2", owner: "alice", spec: home, specHash: "h" })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining(`environment ${first.envId} is using it`),
    });
    await c.call("pause", { envId: first.envId });
    const second = await c.call("create", { requestId: "home-3", owner: "alice", spec: home, specHash: "h" });
    expect(claimOf(second.envId)).toMatch(/^hangar-vol-user-home-[0-9a-f]{10}$/);
    await expect(c.call("resume", { envId: first.envId })).rejects.toMatchObject({ code: "conflict" });
    await c.call("delete", { envId: second.envId });
    await c.call("resume", { envId: first.envId });
    await c.call("delete", { envId: first.envId });
  });

  it("a volume of scope environment is still the environment's own disk, with the volume's size, class and access", async () => {
    const c = client();
    const { envId } = await c.call("create", { requestId: "own", owner: "alice", spec: onVolume({ name: "scratch", scope: "environment", size: "50gb", access: "shared", class: "fast-rwx" }, "dev"), specHash: "h" });
    expect(claimOf(envId)).toBe(diskName(`hangar-${envId}`));
    expect(mounts(envId).map((m) => m.subPath)).toEqual(["workspace", "home"]);
    expect(fake.objects.get(`${paths.pvcs(NS)}/${diskName(`hangar-${envId}`)}`)!.spec).toEqual({ accessModes: ["ReadWriteMany"], storageClassName: "fast-rwx", resources: { requests: { storage: "50000M" } } });
    await c.call("delete", { envId });
    expect(fake.objects.has(`${paths.pvcs(NS)}/${diskName(`hangar-${envId}`)}`)).toBe(false);
  });

  it("refuses a volume with persistent: false", async () => {
    const s = onVolume({ name: "user-home", scope: "user", key: "alice", access: "exclusive" }, "dev");
    s.customizations.hangar.lifecycle = { persistent: false };
    await expect(client().call("create", { requestId: "np", owner: "alice", spec: s, specHash: "h" })).rejects.toMatchObject({ code: "invalid_spec" });
  });
});

describe("zones", () => {
  const fake = new FakeKubeApi();
  let url = "";
  beforeAll(async () => {
    url = await fake.listen();
  });
  afterAll(() => fake.close());
  const CA = "-----BEGIN CERTIFICATE-----\nZONECA\n-----END CERTIFICATE-----\n";
  const zoneConfig = {
    ...baseConfig,
    zones: { dynamic: "namespace", fixedNamespaces: ["team-perf"], apiServer: "https://10.0.0.1:443", apiServerCa: CA, apiServerEgress: [{ cidr: "10.0.0.1/32", ports: [443] }] },
  };
  const client = (config: Record<string, unknown> = zoneConfig) => inProcessClient(kubernetesProvider({ config: config as never, client: kubeClient({ server: url, token: fake.token }), now: () => Date.parse("2026-11-01T10:00:00Z") }));
  fake.routes.push(({ method, path }) =>
    method === "POST" && /\/serviceaccounts\/[^/]+\/token$/.test(path) ? { status: 201, body: { status: { token: "zone-token-123", expirationTimestamp: "2026-11-01T11:00:00Z" } } } : undefined,
  );
  const size = { cpus: 4, memory: "8gb" };

  it("advertises zones only when configured", async () => {
    expect(await client().call("capabilities", {})).toMatchObject({ zoneKinds: ["namespace"], zoneTargets: ["dynamic", "fixed"] });
    expect(await client(baseConfig).call("capabilities", {})).toMatchObject({ zoneKinds: [], zoneTargets: [] });
    await expect(client(baseConfig).call("zoneCreate", { zoneId: "z-abc123", envId: "env-x", owner: "alice", kind: "namespace", target: { mode: "dynamic" }, size })).rejects.toMatchObject({ code: "unsupported_field" });
  });

  it("a dynamic zone: its own namespace (Pod Security baseline), a read-and-debug Role, a quota, policies, and a kubeconfig", async () => {
    const c = client();
    const created = await c.call("zoneCreate", { zoneId: "z-dyn001", envId: "env-abc", owner: "alice", kind: "namespace", target: { mode: "dynamic" }, size });
    expect(created).toEqual({ zoneId: "z-dyn001", handle: "hangar-z-dyn001", state: "ready", warnings: [] });
    const zns = "hangar-z-dyn001";
    expect(fake.objects.get(`/api/v1/namespaces/${zns}`)!.metadata.labels).toMatchObject({
      "app.kubernetes.io/part-of": "zone-z-dyn001",
      "hangar.dev/zone": "z-dyn001",
      "hangar.dev/zone-env": "env-abc",
      "pod-security.kubernetes.io/enforce": "baseline",
    });
    const role = fake.objects.get(`/apis/rbac.authorization.k8s.io/v1/namespaces/${zns}/roles/hangar-zone-z-dyn001`) as KubeObject & { rules: { verbs: string[]; resources: string[] }[] };
    // Read, logs, exec and port-forward; no create, update, patch or delete on anything else: deploys go through Hangar.
    for (const rule of role.rules) {
      const writes = rule.verbs.filter((v) => ["create", "update", "patch", "delete", "deletecollection"].includes(v));
      if (writes.length) expect(rule.resources.every((r) => r === "pods/exec" || r === "pods/portforward")).toBe(true);
    }
    expect(fake.objects.get(`/apis/rbac.authorization.k8s.io/v1/namespaces/${zns}/rolebindings/hangar-zone-z-dyn001`)).toMatchObject({ roleRef: { kind: "Role", name: "hangar-zone-z-dyn001" } });
    expect(fake.objects.get(`/api/v1/namespaces/${zns}/resourcequotas/hangar-zone-z-dyn001`)!.spec).toEqual({ hard: { "requests.cpu": "4", "limits.cpu": "4", "requests.memory": "8000M", "limits.memory": "8000M" } });
    const envPolicy = fake.objects.get(`${paths.networkPolicies(NS)}/hangar-env-abc-z-dyn001`)!;
    expect(envPolicy.spec).toEqual({
      podSelector: { matchLabels: { "hangar.dev/env-id": "env-abc" } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": zns } } }] }, { to: [{ ipBlock: { cidr: "10.0.0.1/32" } }], ports: [{ protocol: "TCP", port: 443 }] }],
    });

    const credentials = await c.call("zoneCredentials", { zoneId: "z-dyn001" });
    if (credentials.kind !== "kubeconfig") throw new Error("expected a kubeconfig");
    expect(credentials).toMatchObject({ namespace: zns, expiresAt: "2026-11-01T11:00:00Z" });
    expect(credentials.kubeconfig).toContain("server: https://10.0.0.1:443");
    expect(credentials.kubeconfig).toContain("token: zone-token-123");
    expect(credentials.kubeconfig).toContain(`certificate-authority-data: ${Buffer.from(CA).toString("base64")}`);

    await c.call("zoneResize", { zoneId: "z-dyn001", size: { cpus: 6, memory: "12gb", pods: 20 } });
    expect((fake.objects.get(`/api/v1/namespaces/${zns}/resourcequotas/hangar-zone-z-dyn001`)!.spec as { hard: Record<string, string> }).hard).toMatchObject({ "limits.cpu": "6", pods: "20" });
    await c.call("zoneDelete", { zoneId: "z-dyn001" });
    expect(fake.objects.has(`/api/v1/namespaces/${zns}`)).toBe(false);
    expect(fake.objects.has(`${paths.networkPolicies(NS)}/hangar-env-abc-z-dyn001`)).toBe(false);
  });

  const app = `
apiVersion: apps/v1
kind: Deployment
metadata: { name: api }
spec:
  replicas: 2
  selector: { matchLabels: { app: api } }
  template:
    metadata: { labels: { app: api } }
    spec: { containers: [{ name: api, image: registry.internal/api:1 }] }
---
apiVersion: v1
kind: Service
metadata: { name: api }
spec: { selector: { app: api }, ports: [{ port: 80 }] }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: api-config }
data: { level: debug }
`;

  it("apps: Hangar applies them, labels every object and pod template, keeps their inventory, prunes and removes exactly it", async () => {
    const c = client();
    await c.call("zoneCreate", { zoneId: "z-app001", envId: "env-abc", owner: "alice", kind: "namespace", target: { mode: "dynamic" }, size });
    const zns = "hangar-z-app001";
    const deployed = await c.call("zoneDeploy", { zoneId: "z-app001", app: "api", manifest: app });
    expect(deployed).toMatchObject({ name: "api", state: "deploying", objects: [{ kind: "Deployment", name: "api", ready: false, status: "0/2 ready" }, { kind: "Service", name: "api", ready: true }, { kind: "ConfigMap", name: "api-config" }] });
    const deployment = fake.objects.get(`/apis/apps/v1/namespaces/${zns}/deployments/api`)! as KubeObject & { spec: { template: { metadata: { labels: Record<string, string> } }; replicas: number } };
    expect(deployment.metadata).toMatchObject({ namespace: zns, labels: { "hangar.dev/zone": "z-app001", "hangar.dev/app": "api", "app.kubernetes.io/part-of": "zone-z-app001" } });
    // Pods carry the zone's labels too, so its NetworkPolicy selects them (in a shared namespace as well).
    expect(deployment.spec.template.metadata.labels).toMatchObject({ app: "api", "hangar.dev/zone": "z-app001", "hangar.dev/app": "api" });
    // Containers without resources get the defaults, so the zone's quota admits them.
    expect((deployment.spec.template as unknown as { spec: { containers: { resources: object }[] } }).spec.containers[0]!.resources).toEqual({ requests: { cpu: "250m", memory: "256Mi" }, limits: { cpu: "250m", memory: "256Mi" } });
    // Limits below the defaults and no requests: the requests follow the limits (Kubernetes refuses a request over its limit).
    await c.call("zoneDeploy", {
      zoneId: "z-app001",
      app: "tiny",
      manifest: "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: tiny }\nspec: { selector: { matchLabels: { app: tiny } }, template: { metadata: { labels: { app: tiny } }, spec: { containers: [{ name: t, image: busybox, resources: { limits: { cpu: 100m, memory: 64Mi } } }] } } }\n",
    });
    const tiny = fake.objects.get(`/apis/apps/v1/namespaces/${zns}/deployments/tiny`) as unknown as { spec: { template: { spec: { containers: { resources: object }[] } } } };
    expect(tiny.spec.template.spec.containers[0]!.resources).toEqual({ requests: { cpu: "100m", memory: "64Mi" }, limits: { cpu: "100m", memory: "64Mi" } });
    await c.call("zoneRemoveApp", { zoneId: "z-app001", app: "tiny" });
    const inventory = fake.objects.get(`/api/v1/namespaces/${zns}/configmaps/hangar-app-z-app001-api`) as KubeObject & { data: { objects: string } };
    expect(JSON.parse(inventory.data.objects).map((o: { kind: string; name: string }) => `${o.kind}/${o.name}`)).toEqual(["Deployment/api", "Service/api", "ConfigMap/api-config"]);

    // A redeploy without the ConfigMap prunes it.
    fake.put(`/apis/apps/v1/namespaces/${zns}/deployments/api`, { ...deployment, status: { readyReplicas: 2 } });
    const again = await c.call("zoneDeploy", { zoneId: "z-app001", app: "api", manifest: app.split("---").slice(0, 2).join("---") });
    expect(again).toMatchObject({ state: "ready", objects: [{ kind: "Deployment", ready: true, status: "2/2 ready" }, { kind: "Service" }] });
    expect(fake.objects.has(`/api/v1/namespaces/${zns}/configmaps/api-config`)).toBe(false);
    expect((await c.call("zoneApps", { zoneId: "z-app001" })).items.map((a) => a.name)).toEqual(["api"]);

    expect(await c.call("zoneRemoveApp", { zoneId: "z-app001", app: "api" })).toEqual({ removed: ["Deployment/api", "Service/api"] });
    expect(fake.objects.has(`/apis/apps/v1/namespaces/${zns}/deployments/api`)).toBe(false);
    expect((await c.call("zoneApps", { zoneId: "z-app001" })).items).toEqual([]);
    await c.call("zoneDelete", { zoneId: "z-app001" });
  });

  it("apps may not bring the zone's own access, limits or network policy, nor leave its namespace", async () => {
    const c = client();
    await c.call("zoneCreate", { zoneId: "z-bad001", envId: "env-abc", owner: "alice", kind: "namespace", target: { mode: "dynamic" }, size });
    const deploy = (manifest: string) => c.call("zoneDeploy", { zoneId: "z-bad001", app: "x", manifest });
    await expect(deploy("apiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata: { name: me }\n")).rejects.toMatchObject({ code: "policy_denied" });
    await expect(deploy("apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: { name: open }\n")).rejects.toMatchObject({ code: "policy_denied" });
    await expect(deploy("apiVersion: v1\nkind: PersistentVolume\nmetadata: { name: pv }\n")).rejects.toMatchObject({ code: "policy_denied", message: expect.stringContaining("cluster-scoped") });
    await expect(deploy("apiVersion: v1\nkind: ConfigMap\nmetadata: { name: c, namespace: kube-system }\n")).rejects.toMatchObject({ code: "invalid_spec" });
    await expect(deploy("apiVersion: v1\nkind: Nope\nmetadata: { name: c }\n")).rejects.toMatchObject({ code: "invalid_spec" });
    await c.call("zoneDelete", { zoneId: "z-bad001" });
  });

  it("a fixed zone in a shared namespace: releasing removes its apps by inventory, and nothing else of the namespace", async () => {
    const c = client();
    const created = await c.call("zoneCreate", { zoneId: "z-fix001", envId: "env-abc", owner: "alice", kind: "namespace", target: { mode: "fixed", namespace: "team-perf" }, size });
    expect(created.warnings).toEqual([]);
    expect(fake.objects.has("/api/v1/namespaces/team-perf/limitranges/hangar-zone-z-fix001")).toBe(false);
    await c.call("zoneDeploy", { zoneId: "z-fix001", app: "load", manifest: app });
    const deployments = "/apis/apps/v1/namespaces/team-perf/deployments";
    fake.put(`${deployments}/teams-own`, { metadata: { name: "teams-own", labels: { app: "theirs" } } });
    expect(await c.call("zoneDelete", { zoneId: "z-fix001" })).toEqual({ state: "deleted", removed: ["load"] });
    expect(fake.objects.has(`${deployments}/api`)).toBe(false);
    expect(fake.objects.has("/api/v1/namespaces/team-perf/configmaps/api-config")).toBe(false);
    expect(fake.objects.has(`${deployments}/teams-own`)).toBe(true);
    expect(fake.objects.has("/api/v1/namespaces/team-perf/serviceaccounts/hangar-zone-z-fix001")).toBe(false);
    expect(fake.objects.has("/apis/rbac.authorization.k8s.io/v1/namespaces/team-perf/roles/hangar-zone-z-fix001")).toBe(false);
    expect(await c.call("zoneStatus", { zoneId: "z-fix001" })).toMatchObject({ state: "deleted" });
    await expect(c.call("zoneCreate", { zoneId: "z-fix002", envId: "env-abc", owner: "alice", kind: "namespace", target: { mode: "fixed", namespace: "prod" }, size })).rejects.toMatchObject({ code: "policy_denied" });
  });
});
