import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { componentsScript, resolveSpec } from "@hangar/core";
import { inProcessClient, runConformance } from "@hangar/provider-kit";
import type { ResolvedSpec } from "@hangar/protocol";
import { parseConfig } from "./config.ts";
import { FakeKubeApi } from "./fake-api.ts";
import { kubernetesProvider } from "./index.ts";
import { kubeClient, parseKubeconfig, type KubeObject } from "./kube.ts";
import { CLAIM_UID_LABEL, DISK, MAIN, inputsSecretName, networkPolicy, paths, sandbox, sandboxTemplate, service } from "./manifests.ts";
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

const id = { envId: "env-abc", owner: "alice", requestId: "req-1", specHash: "sha256:x", labels: { team: "a" }, runtimes: [{ name: "t3-server" }] };

describe("manifests", () => {
  it("builds the cold-path Sandbox per the bundle contract (persistent by default)", () => {
    const object = sandbox(id, spec(), config);
    expect(object.apiVersion).toBe("agents.x-k8s.io/v1beta1");
    expect(object.metadata).toEqual({
      name: "hangar-env-abc",
      namespace: NS,
      labels: { "hangar.dev/managed": "true", "hangar.dev/env-id": "env-abc", "hangar.dev/owner-hash": expect.stringMatching(/^[0-9a-f]{16}$/) },
      annotations: {
        "hangar.dev/owner": "alice",
        "hangar.dev/request-id": "req-1",
        "hangar.dev/spec-hash": "sha256:x",
        "hangar.dev/labels": '{"team":"a"}',
        "hangar.dev/runtimes": '[{"name":"t3-server"}]',
      },
    });
    expect(object.spec).toEqual({
      operatingMode: "Running",
      service: false,
      volumeClaimTemplates: [
        { metadata: { name: DISK }, spec: { accessModes: ["ReadWriteOnce"], storageClassName: "fast", resources: { requests: { storage: "20000M" } } } },
      ],
      podTemplate: {
        metadata: { labels: { "hangar.dev/managed": "true", "hangar.dev/env-id": "env-abc" } },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 10,
          securityContext: { seccompProfile: { type: "RuntimeDefault" } },
          initContainers: [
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
              command: ["/opt/hangar/bin/hangar-init"],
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
          ],
        },
      },
    });
  });

  it("runs restricted and sandboxed when configured", () => {
    const restricted = parseConfig({ ...baseConfig, restricted: true, isolation: "sandboxed", runtimeClassName: "kata" });
    const pod = (sandbox(id, spec({ remoteUser: undefined, customizations: { hangar: { secrets: ["llm-key"], lifecycle: { persistent: false } } } }), restricted).spec as {
      podTemplate: { spec: Record<string, unknown> & { containers: Record<string, unknown>[]; volumes: unknown[] } };
    }).podTemplate.spec;
    expect(pod.runtimeClassName).toBe("kata");
    expect(pod.securityContext).toEqual({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    expect(pod.containers[0]!.securityContext).toEqual({
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(pod.containers[0]!.env).toContainEqual({ name: "HOME", value: "/home/hangar" });
    expect(pod.volumes).toContainEqual({ name: DISK, emptyDir: {} });
    const explicit = sandbox(id, spec({ customizations: { hangar: { secrets: ["llm-key"], lifecycle: { persistent: true } } } }), config).spec as { volumeClaimTemplates?: unknown[] };
    expect(explicit.volumeClaimTemplates).toHaveLength(1);
    expect((sandbox(id, spec({ customizations: { hangar: { secrets: ["llm-key"], lifecycle: { persistent: false } } } }), config).spec as { volumeClaimTemplates?: unknown[] }).volumeClaimTemplates).toBeUndefined();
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

  it("builds the warm-path SandboxTemplate without per-env inputs", () => {
    const template = sandboxTemplate("hangar-python-123", "123", spec(), config);
    const blueprint = template.spec as { networkPolicyManagement: string; podTemplate: { spec: { volumes: { name: string }[]; containers: { env: { name: string }[]; readinessProbe: { exec: { command: string[] } } }[] } } };
    expect(template.kind).toBe("SandboxTemplate");
    expect(blueprint.networkPolicyManagement).toBe("Managed");
    expect(blueprint.podTemplate.spec.volumes.map((v) => v.name)).toEqual(["hangar-bundle", "hangar-run"]);
    expect(blueprint.podTemplate.spec.containers[0]!.env.map((e) => e.name)).not.toContain("HANGAR_INPUTS");
    expect(blueprint.podTemplate.spec.containers[0]!.readinessProbe.exec.command[2]).toMatch(/^test ! -e \/run\/hangar\/\.inputs-delivered \|\| grep/);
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
    expect(() => sandbox(id, spec({ image: undefined, build: { dockerfile: "Dockerfile" } }), config)).toThrow(/prebuilt images/);
    expect(() => sandbox(id, spec({ features: { "ghcr.io/x/y:1": {} } }), config)).toThrow(/features/);
    expect(() => sandbox(id, spec({ customizations: { hangar: { secrets: ["llm-key"], network: "nope" } } }), config)).toThrow(/network profile nope/);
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
  const sb = (conditions: object[], mode = "Running") => obj("s", { spec: { operatingMode: mode }, status: { conditions } });
  it("maps agent-sandbox conditions and pod state", () => {
    expect(observe(sb([cond("Ready", "True")]), sb([cond("Ready", "True")]), undefined, false)).toEqual({ state: "ready" });
    expect(observe(sb([]), sb([cond("Suspended", "True")], "Suspended"), undefined, false)).toEqual({ state: "stopped" });
    expect(observe(sb([]), sb([cond("Suspended", "False")], "Suspended"), undefined, false)).toEqual({ state: "stopping" });
    expect(observe(sb([]), sb([cond("Finished", "True", { message: "Pod failed" })]), undefined, false)).toEqual({ state: "failed", message: "Pod failed" });
    expect(observe(sb([]), sb([]), undefined, false)).toEqual({ state: "pending" });
    expect(observe(sb([]), sb([]), obj("p", { status: { phase: "Pending", conditions: [cond("PodScheduled", "False", { message: "0/3 nodes have enough cpu" })] } }), false)).toEqual({
      state: "pending",
      message: "0/3 nodes have enough cpu",
    });
    expect(
      observe(sb([]), sb([]), obj("p", { status: { phase: "Pending", conditions: [cond("PodScheduled", "True")], initContainerStatuses: [{ name: "hangar-bundle", state: { waiting: { reason: "ImagePullBackOff" } } }] } }), false),
    ).toEqual({ state: "provisioning", phase: "bundle", message: "ImagePullBackOff" });
    expect(
      observe(sb([]), sb([]), runningPod({ containerStatuses: [{ name: MAIN, state: { waiting: { reason: "InvalidImageName", message: "bad ref" } } }] }), false),
    ).toEqual({ state: "failed", phase: "image", message: "InvalidImageName: bad ref" });
    expect(
      observe(sb([]), sb([]), runningPod({ containerStatuses: [{ name: MAIN, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 3 } } }] }), false),
    ).toEqual({ state: "failed", phase: "init", message: "hangar-init exited 3 (restarting)" });
    expect(observe(sb([]), sb([]), runningPod(), false)).toEqual({ state: "bootstrapping", phase: "init", readBootstrap: true });
    expect(observe(obj("c", { metadata: { name: "c", deletionTimestamp: "2026-01-01T00:00:00Z" } }), undefined, undefined, true)).toEqual({ state: "deleted" });
    expect(observe(obj("c"), undefined, undefined, true)).toEqual({ state: "pending", phase: "claim" });
    // A warm pod is Ready while idle, so readiness alone is not enough.
    expect(observe(obj("c"), sb([cond("Ready", "True")]), runningPod(), true).readBootstrap).toBe(true);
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

/** Just enough of the agent-sandbox controllers, kubelet and hangar-init to drive the provider. */
function simulateCluster(fake: FakeKubeApi, options: { suspendLagMs?: number } = {}) {
  const pods = new Map<string, { ticks: number; delivered: string | undefined; cold: boolean; generation: number }>();
  const suspending = new Map<string, number>();
  let generations = 0;
  const podPath = (name: string) => `${paths.pods(NS)}/${name}`;
  const hasInputs = (name: string) => {
    const sim = pods.get(name);
    return sim ? sim.cold || sim.delivered !== undefined : false;
  };
  fake.onRequest = () => {
    for (const claim of fake.list(paths.claims(NS))) {
      const status = (claim.status ?? {}) as { sandbox?: { name: string } };
      if (status.sandbox) continue;
      const pool = (claim.spec as { warmPoolRef: { name: string } }).warmPoolRef.name;
      const template = fake.objects.get(`${paths.templates(NS)}/${pool}`)!;
      const blueprint = structuredClone(template.spec) as { podTemplate: { metadata: { labels: Record<string, string> } } };
      blueprint.podTemplate.metadata.labels[CLAIM_UID_LABEL] = claim.metadata.uid!;
      const name = `${pool}-${pods.size}`;
      fake.put(`${paths.sandboxes(NS)}/${name}`, { metadata: { name, uid: name, creationTimestamp: new Date().toISOString() }, spec: { ...blueprint, operatingMode: "Running" } });
      claim.status = { sandbox: { name } };
    }
    const claimed = new Set(fake.list(paths.claims(NS)).map((c) => (c.status as { sandbox: { name: string } }).sandbox.name));
    for (const pod of fake.list(paths.pods(NS))) {
      if (!fake.objects.has(`${paths.sandboxes(NS)}/${pod.metadata.name}`)) fake.objects.delete(podPath(pod.metadata.name));
    }
    for (const sb of fake.list(paths.sandboxes(NS))) {
      const name = sb.metadata.name;
      const spec = sb.spec as { operatingMode: string; podTemplate: { metadata: { labels: Record<string, string> }; spec: { volumes: { name: string }[] } } };
      if (!sb.metadata.labels?.["hangar.dev/env-id"] && !claimed.has(name)) {
        fake.objects.delete(`${paths.sandboxes(NS)}/${name}`);
        continue;
      }
      if (spec.operatingMode === "Suspended") {
        // A controller that has not caught up yet: the pod is still there and not yet suspended.
        const since = suspending.get(name) ?? Date.now();
        suspending.set(name, since);
        if (Date.now() - since < (options.suspendLagMs ?? 0) && pods.has(name)) {
          sb.status = { conditions: [cond("Suspended", "False"), cond("Ready", "True")] };
          continue;
        }
        fake.objects.delete(podPath(name));
        pods.delete(name);
        sb.status = { conditions: [cond("Suspended", "True"), cond("Ready", "False")] };
        continue;
      }
      suspending.delete(name);
      const sim = pods.get(name) ?? { ticks: 0, delivered: undefined, cold: spec.podTemplate.spec.volumes.some((v) => v.name === "hangar-inputs"), generation: ++generations };
      pods.set(name, sim);
      sim.ticks++;
      const bootstrapped = hasInputs(name) && sim.ticks >= 3;
      const ready = bootstrapped || (!sim.cold && !sim.delivered);
      fake.put(podPath(name), {
        metadata: { name, labels: spec.podTemplate.metadata.labels },
        status: {
          phase: "Running",
          conditions: [cond("PodScheduled", "True"), cond("Ready", String(ready === true ? "True" : "False"))],
          initContainerStatuses: [{ name: "hangar-bundle", state: { terminated: { exitCode: 0 } } }],
          containerStatuses: [{ name: MAIN, state: { running: {} }, ready }],
        },
      });
      sb.status = { conditions: [cond("Ready", ready ? "True" : "False", { lastTransitionTime: new Date().toISOString() })] };
    }
  };
  fake.exec = ({ pod, command, stdin }) => {
    const script = command.at(-1)!;
    const sim = pods.get(pod)!;
    if (script.includes("head -c")) {
      sim.delivered = stdin;
      return { exitCode: 0 };
    }
    if (!hasInputs(pod)) return { stdout: "" };
    const ready = sim.ticks >= 3;
    return {
      stdout: JSON.stringify({ state: ready ? "ready" : "running", step: ready ? undefined : "clone", runtimes: [{ name: "t3-server", version: "0.0.40", kind: "ws", port: 8080, healthy: ready }], updatedAt: "now" }),
    };
  };
  return pods;
}

describe("provider against a fake API server", () => {
  const fake = new FakeKubeApi();
  let url = "";
  const pods = simulateCluster(fake);
  beforeAll(async () => {
    url = await fake.listen();
  });
  afterAll(() => fake.close());
  const provider = () => kubernetesProvider({ config: baseConfig, client: kubeClient({ server: url, token: fake.token }) });

  it("passes conformance on the cold path (one Sandbox per env)", async () => {
    const results = await runConformance(inProcessClient(provider()), { spec: spec(), runtimes: [{ name: "t3-server" }], timeoutMs: 10_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(fake.requests).toContain(`POST ${paths.sandboxes(NS)}`);
    expect(fake.requests).toContain(`POST ${paths.networkPolicies(NS)}`);
    expect(fake.requests.some((r) => r.startsWith("EXEC") && r.includes("bootstrap.json"))).toBe(true);
    expect([...fake.objects.keys()].filter((k) => k.includes("hangar-env-"))).toEqual([]);
  });

  it("passes conformance on the warm path (SandboxClaim from a warm pool) and delivers inputs through exec", async () => {
    fake.requests.length = 0;
    const warmSpec = resolveSpec({ defaults: spec(), template: { name: "python", spec: {} } }).spec;
    const client = inProcessClient(provider());
    const results = await runConformance(client, { spec: warmSpec, runtimes: [{ name: "t3-server" }], timeoutMs: 10_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    const templates = fake.list(paths.templates(NS));
    expect(templates).toHaveLength(1);
    expect(fake.list(paths.warmPools(NS))[0]!.spec).toEqual({ replicas: 2, sandboxTemplateRef: { name: templates[0]!.metadata.name } });
    expect(fake.requests).toContain(`POST ${paths.claims(NS)}`);
    expect(fake.requests).not.toContain(`POST ${paths.sandboxes(NS)}`);
    const delivered = [...pods.values()].map((p) => p.delivered).filter(Boolean);
    expect(delivered.length).toBeGreaterThan(0);
    expect(JSON.parse(delivered[0]!)).toMatchObject({ owner: "conformance", spec: { image: "registry.internal/python:3.12" } });
  });

  it("start refreshes secrets, connect exposes ws ports through a Service, keepDisk orphans the PVC", async () => {
    const client = inProcessClient(provider());
    const { envId } = await client.call("create", { requestId: "r-keep", owner: "bob", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" } });
    const secretPath = `${paths.secrets(NS)}/${inputsSecretName(envId)}`;
    const secrets = () => JSON.parse(Buffer.from(fake.objects.get(secretPath)!.data!["inputs.json"]!, "base64").toString()).secrets;
    expect(secrets()).toEqual({ "llm-key": "one" });
    while ((await client.call("status", { envId })).state !== "ready");
    const { endpoints } = await client.call("connect", { envId });
    expect(endpoints).toEqual([{ runtime: "t3-server", kind: "ws", url: `http://hangar-${envId}.${NS}.svc.cluster.local:8080` }]);
    expect((fake.objects.get(`${paths.services(NS)}/hangar-${envId}`)!.spec as { selector: object }).selector).toEqual({ "hangar.dev/env-id": envId });

    await client.call("stop", { envId });
    await client.call("start", { envId, secrets: { "llm-key": "two" } });
    expect(secrets()).toEqual({ "llm-key": "two" });

    const pvc = `${paths.pvcs(NS)}/${DISK}-hangar-${envId}`;
    fake.put(pvc, { metadata: { name: `${DISK}-hangar-${envId}`, ownerReferences: [{ kind: "Sandbox" }] } });
    await client.call("delete", { envId, keepDisk: true });
    expect(fake.objects.get(pvc)?.metadata.ownerReferences).toBeUndefined();
    await expect(client.call("status", { envId })).rejects.toMatchObject({ code: "not_found" });
  });

  it("maps API errors", async () => {
    const bad = kubernetesProvider({ config: baseConfig, client: kubeClient({ server: url, token: "wrong" }) });
    await expect(inProcessClient(bad).call("status", { envId: "env-x" })).rejects.toMatchObject({ code: "unauthorized" });
    const down = kubernetesProvider({ config: baseConfig, client: kubeClient({ server: "http://127.0.0.1:1", token: "t" }) });
    await expect(inProcessClient(down).call("status", { envId: "env-x" })).rejects.toMatchObject({ code: "backend_unavailable" });
  });
});

describe("restart against a controller that lags", () => {
  const fake = new FakeKubeApi();
  let url = "";
  const controller = { suspendLagMs: 150 };
  const pods = simulateCluster(fake, controller);
  beforeAll(async () => {
    url = await fake.listen();
  });
  afterAll(() => fake.close());
  const provider = (extra: Record<string, unknown> = {}) =>
    inProcessClient(kubernetesProvider({ config: { ...baseConfig, suspendPollMs: 1, ...extra }, client: kubeClient({ server: url, token: fake.token }) }));
  const inputsOf = (envId: string) => JSON.parse(Buffer.from(fake.objects.get(`${paths.secrets(NS)}/${inputsSecretName(envId)}`)!.data!["inputs.json"]!, "base64").toString());

  it("waits for the old pod to go before setting Running, so stop then start is a real restart with fresh inputs", async () => {
    const client = provider();
    const hangar = { url: "http://hangar.test", token: "hgv_one" };
    const assertion = { issuer: "https://hangar.test", jwksUrl: "https://hangar.test/.well-known/jwks.json" };
    const { envId } = await client.call("create", { requestId: "lag", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" }, hangar, assertion });
    expect(inputsOf(envId)).toMatchObject({ hangar, assertion, secrets: { "llm-key": "one" } });
    while ((await client.call("status", { envId })).state !== "ready");
    const name = `hangar-${envId}`;
    const before = pods.get(name)!.generation;

    await client.call("stop", { envId });
    expect(fake.objects.has(`${paths.pods(NS)}/${name}`)).toBe(true);
    await client.call("start", { envId, secrets: { "llm-key": "two" }, hangar: { ...hangar, token: "hgv_two" } });
    expect(inputsOf(envId)).toMatchObject({ hangar: { token: "hgv_two" }, secrets: { "llm-key": "two" } });
    while ((await client.call("status", { envId })).state !== "ready");
    expect(pods.get(name)!.generation).toBeGreaterThan(before);
    await client.call("delete", { envId });
  });

  it("gives up with a retryable error when the pod never goes", async () => {
    controller.suspendLagMs = 60_000;
    const client = provider({ suspendTimeoutSeconds: 0.05 });
    const { envId } = await client.call("create", { requestId: "stuck", owner: "alice", spec: spec(), specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "one" } });
    while ((await client.call("status", { envId })).state !== "ready");
    await client.call("stop", { envId });
    await expect(client.call("start", { envId })).rejects.toMatchObject({ code: "backend_unavailable", retryable: true });
    await client.call("delete", { envId });
  });
});
