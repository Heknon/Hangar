import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type AgentEnrollment, type Environment } from "@islet/protocol";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { silentLogger } from "@islet/telemetry";
import { enroll, startAgent, type RunningAgent } from "./agent.ts";
import { AgentPolicy } from "./config.ts";
import { AgentState } from "./state.ts";
import { tempDir, testBroker, TOKENS } from "../testkit.ts";
import { kubeClient, kubernetesProvider, loadKubeAuth } from "@islet/provider-kubernetes";

/**
 * The agent with the kubernetes provider, against a real cluster, in a namespace of its own: the control plane
 * holds no kubeconfig, the agent does. One environment is created, runs a command (POST :run, which the agent
 * answers through its own gateway) and is deleted. The environments' NetworkPolicy lets in the gateway's pods
 * alone; this agent runs on the host, so its gateway reaches each pod's control port through kubectl
 * port-forward, where an agent deployed in the cluster (labelled as the gateway) dials the pod.
 *   ISLET_K8S_REAL_KUBECONFIG=/etc/rancher/k3s/k3s.yaml ISLET_TEST_BUNDLE_IMAGE=islet-bundle:dev bun test apps/broker/src/agent/kubernetes.e2e.test.ts
 * The bundle image must be in the cluster (`bun packages/bundle/src/build.ts --image`, then imported).
 */
const kubeconfig = process.env.ISLET_K8S_REAL_KUBECONFIG;
const namespace = `islet-test-agent-${randomBytes(3).toString("hex")}`;
const IMAGE = process.env.ISLET_K8S_REAL_IMAGE ?? "mirror.gcr.io/library/debian:bookworm-slim";
const kubectl = (...args: string[]) => execFileSync("kubectl", ["--kubeconfig", kubeconfig!, ...args], { encoding: "utf8" });

const forwards = new Map<string, { port: number; child: ChildProcess }>();
async function forward(envId: string): Promise<number> {
  const known = forwards.get(envId);
  if (known && known.child.exitCode === null) return known.port;
  const child = spawn("kubectl", ["--kubeconfig", kubeconfig!, "-n", namespace, "port-forward", `pod/islet-${envId}`, ":7022"], { stdio: ["ignore", "pipe", "pipe"] });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.on("data", (chunk) => {
      const match = /127\.0\.0\.1:(\d+)/.exec(String(chunk));
      if (match) resolve(Number(match[1]));
    });
    child.once("exit", (code) => reject(new Error(`kubectl port-forward exited ${code}`)));
  });
  forwards.set(envId, { port, child });
  return port;
}

describe.skipIf(!kubeconfig)("an agent with the kubernetes provider", () => {
  let t: Awaited<ReturnType<typeof testBroker>>;
  let agent: RunningAgent;

  beforeAll(async () => {
    kubectl("create", "namespace", namespace);
    t = await testBroker({
      config: { agents: { pollWaitSeconds: 2, pollIntervalMs: 50 } },
      policy: Policy.parse({ apiVersion: "islet/1", kind: "Policy", images: { allow: ["mirror.gcr.io/**"] }, networkProfiles: { open: { egress: ["**"], default: true } } }),
      templates: new Map([["default", { name: "default", spec: { image: IMAGE, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" } } }]]),
    });
    const kube = kubeClient(() => loadKubeAuth({ kubeconfig: kubeconfig! }));
    const inner = inProcessClient(
      kubernetesProvider({
        config: {
          kubeconfig,
          namespace,
          bundleImage: process.env.ISLET_TEST_BUNDLE_IMAGE ?? "islet-bundle:dev",
          bundleImagePullPolicy: "IfNotPresent",
          networkProfiles: { open: { egress: ["0.0.0.0/0"] } },
          defaultNetworkProfile: "open",
          dns: { namespaceSelector: { "kubernetes.io/metadata.name": "kube-system" }, podSelector: { "k8s-app": "kube-dns" }, ports: [53] },
        } as never,
        client: kube,
      }),
    );
    const provider: ProviderClient = {
      description: inner.description,
      async call(verb, request) {
        const response = await inner.call(verb, request);
        if (verb !== "connect") return response;
        const port = await forward((request as { envId: string }).envId);
        const endpoints = (response as { endpoints: { runtime: string; url?: string }[] }).endpoints;
        return { endpoints: endpoints.map((each) => (each.runtime === "control" ? { ...each, url: `http://127.0.0.1:${port}` } : each)) } as never;
      },
    } as ProviderClient;
    const dir = tempDir();
    const state = new AgentState(join(dir, "state"));
    const created = await t.as(TOKENS.alice)<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
    const credential = await enroll({ controlPlane: t.url, token: created.body.token, name: "k8s-agent", version: "test" });
    state.saveCredential(credential);
    agent = await startAgent({
      controlPlane: t.url,
      state,
      credential,
      providers: { cluster: provider },
      gateway: { listen: { host: "127.0.0.1", port: 0 } },
      policy: AgentPolicy.parse({}),
      auditPath: join(dir, "audit.jsonl"),
      version: "test",
      logger: silentLogger,
    });
  }, 120_000);

  afterAll(async () => {
    for (const { child } of forwards.values()) child.kill();
    await agent?.close();
    await t?.close();
    spawnSync("kubectl", ["--kubeconfig", kubeconfig!, "delete", "namespace", namespace, "--wait=false"]);
  });

  it("creates, runs a command in and deletes an environment on the agent's cluster", async () => {
    const alice = t.as(TOKENS.alice);
    const created = await alice<Environment>("POST", "/v1/environments", { name: "k8s-one", provider: "cluster", runtimes: ["echo"] });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    const deadline = Date.now() + 300_000;
    for (;;) {
      const env = (await alice<Environment>("GET", "/v1/environments/k8s-one")).body;
      if (env.state === "ready") break;
      if (env.state === "failed" || Date.now() > deadline) throw new Error(`k8s-one is ${env.state}: ${JSON.stringify(env)}`);
      await Bun.sleep(1000);
    }
    expect(kubectl("-n", namespace, "get", "pods", "-o", "name")).toContain(`islet-${created.body.envId}`);

    const response = await fetch(`${t.url}/v1/environments/k8s-one:run`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json" }, body: JSON.stringify({ argv: ["sh", "-c", "echo on $(hostname); exit 4"] }) });
    expect(response.status, await response.clone().text()).toBe(200);
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as { channel: string; data?: string; code?: number });
    expect(lines.filter((l) => l.channel === "stdout").map((l) => Buffer.from(l.data!, "base64").toString()).join("")).toBe(`on islet-${created.body.envId}\n`);
    expect(lines.at(-1)).toMatchObject({ channel: "exit", code: 4 });

    expect((await alice("DELETE", "/v1/environments/k8s-one")).status).toBeLessThan(300);
    for (let i = 0; i < 120; i++) {
      if ((await alice("GET", "/v1/environments/k8s-one")).status === 404) break;
      await Bun.sleep(1000);
    }
    expect((await alice("GET", "/v1/environments/k8s-one")).status).toBe(404);
  }, 600_000);
});
