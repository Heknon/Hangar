import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type Template, type Zone } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { dockerProvider } from "@hangar/provider-docker";
import { kubeClient, kubernetesProvider, loadKubeAuth } from "@hangar/provider-kubernetes";
import { startBroker, type RunningBroker } from "./server.ts";
import { api, tempDir, testConfig, testDb, testPolicy, TOKENS } from "./testkit.ts";
import { silentLogger } from "@hangar/telemetry";
import { assertFreshBundle, staleBundleImage } from "../../../packages/bundle/src/source.ts";

/**
 * A Docker environment with a Kubernetes zone: the environment runs on one provider, its zone on another.
 * The agent asks with hangar-zone, deploys through Hangar, and reaches the zone through the API server from
 * outside the cluster. Needs Docker, and a cluster the provider may make namespaces in, reachable from
 * containers at HANGAR_E2E_DOCKER_HOST_IP (an address of this machine the API server has as a SAN, e.g. the
 * node's IP, or the bridge gateway given to k3s as a --tls-san), on a bridge network (the docker provider
 * refuses the host network for the echo runtime, whose ports it could not publish):
 *   HANGAR_K8S_REAL_ADMIN_KUBECONFIG=/etc/rancher/k3s/k3s.yaml HANGAR_E2E_DOCKER_NETWORK=bridge \
 *   HANGAR_E2E_DOCKER_HOST_IP=192.0.2.2 HANGAR_K8S_REAL_CA="$(cat ca.pem)" bun test apps/broker/src/cross-provider.e2e.test.ts
 * The environment runs packages/bundle/dist (build it first); HANGAR_TEST_BUNDLE_IMAGE names the kubernetes
 * provider's bundle image instead of hangar-bundle:dev.
 */
const admin = process.env.HANGAR_K8S_REAL_ADMIN_KUBECONFIG;
/**
 * Where containers reach this machine: the broker and the cluster's API server (which must have it as a SAN).
 */
const network = process.env.HANGAR_E2E_DOCKER_NETWORK;
const nodeIp = process.env.HANGAR_E2E_DOCKER_HOST_IP ?? (network === "host" ? "127.0.0.1" : undefined);
const exec = promisify(execFile);
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const bundleImage = process.env.HANGAR_TEST_BUNDLE_IMAGE ?? "hangar-bundle:dev";
const PORT = 18766;
const prefix = `hangar-xp-${randomBytes(3).toString("hex")}`;

describe.skipIf(!admin || !nodeIp || !dockerOk)("a Docker environment with a Kubernetes zone", () => {
  let broker: RunningBroker | undefined;
  afterAll(async () => {
    await broker?.close();
    for (const id of execFileSync("docker", ["ps", "-aq", "--filter", `name=${prefix}`], { encoding: "utf8" }).split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-f", id]);
  });
  const until = async <T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 180_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await fn().catch(() => undefined);
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  };

  it("asks for a namespace from inside the container, deploys, reaches it over the API server, and the zone goes with the environment", async () => {
    assertFreshBundle(join(import.meta.dirname, "..", "..", "..", "packages", "bundle", "dist", "opt", "hangar"));
    const stale = staleBundleImage(bundleImage);
    if (stale) throw new Error(stale);
    const kube = kubeClient(() => loadKubeAuth({ kubeconfig: admin! }));
    const k8s = kubernetesProvider({
      config: {
        kubeconfig: admin,
        namespace: "hangar-test",
        bundleImage,
        gateway: { podSelector: { "app.kubernetes.io/name": "hangar-gateway" } },
        // The environment is outside the cluster: it reaches zones at the API server's address on the node.
        zones: { dynamic: "namespace", namespacePrefix: "hz-", apiServer: `https://${nodeIp}:6443`, apiServerCa: process.env.HANGAR_K8S_REAL_CA! },
      },
      client: kube,
    });
    const docker = dockerProvider({ namePrefix: prefix, zones: true, ...(network ? { networks: { e2e: network } } : {}), bundleDir: join(import.meta.dirname, "..", "..", "..", "packages", "bundle", "dist", "opt", "hangar") }, { logger: silentLogger });
    const policy = Policy.parse({
      ...testPolicy({ running: 4, total: 10 }),
      images: { allow: ["**"] },
      ...(network ? { networkProfiles: { e2e: { egress: ["**"], default: true } } } : {}),
      zones: { rules: [{ name: "e2e", match: { templates: ["perf"] }, targets: [{ mode: "dynamic", kinds: ["namespace"], provider: "k8s", quota: { cpus: 1, memory: "1gb" } }] }] },
    });
    const templates = new Map<string, Template>([
      ["perf", { name: "perf", spec: { image: "mirror.gcr.io/library/debian:bookworm-slim", customizations: { hangar: { zones: { kinds: ["namespace"], max: { cpus: 1, memory: "1gb", count: 1 } } } } } }],
    ]);
    broker = await startBroker(testConfig(tempDir(), { listen: { host: "0.0.0.0", port: PORT }, publicUrl: `http://${nodeIp}:${PORT}`, environmentBrokerUrl: `http://${nodeIp}:${PORT}` }), {
      db: testDb(),
      providers: { docker: inProcessClient(docker), k8s: inProcessClient(k8s) },
      policy,
      templates,
      eventPollMs: 200,
      reaper: false,
    });
    const alice = api(broker.url, TOKENS.alice);
    const created = await alice<Environment & { error?: { message: string } }>("POST", "/v1/environments", { template: "perf", provider: "docker", runtimes: ["echo"] });
    expect([created.status, created.body.error?.message]).toEqual([202, undefined]);
    const env = created.body;
    expect(env.provider).toBe("docker");
    await until("ready", async () => ((await alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.state === "ready" ? true : undefined));
    const container = `${prefix}-${env.envId}`;
    // Async: the broker answering the container runs on this same event loop.
    const sh = async (script: string) => (await exec("docker", ["exec", container, "/bin/sh", "-c", script])).stdout.trim();
    // kubectl is the agent's own tool; the test brings it, as an image would.
    execFileSync("docker", ["cp", "-L", "/usr/local/bin/kubectl", `${container}:/usr/local/bin/kubectl`]);

    const kinds = JSON.parse(await sh("/opt/hangar/bin/hangar-zone kinds")) as { kind: string; provider: string }[];
    expect(kinds.map((k) => [k.kind, k.provider])).toEqual([["namespace", "k8s"]]);
    const zone = JSON.parse(await sh("/opt/hangar/bin/hangar-zone request --kind namespace --cpus 1 --memory 512mb --reason 'integration tests against a real cluster'")) as Zone;
    expect(zone).toMatchObject({ state: "ready", kind: "namespace", provider: "k8s", handle: expect.stringMatching(/^hz-/) });
    // No egress policy was made for a pod that does not exist in the cluster.
    expect((await kube.request("GET", `/apis/networking.k8s.io/v1/namespaces/hangar-test/networkpolicies?labelSelector=hangar.dev%2Fzone%3D${zone.zoneId}`)).items ?? []).toEqual([]);

    const manifest = `apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec: { containers: [{ name: web, image: mirror.gcr.io/library/busybox:1.37, command: ["sh", "-c", "mkdir -p /w && echo from-the-zone > /w/index.html && httpd -f -p 8080 -h /w"], resources: { limits: { cpu: 200m, memory: 64Mi } } }] }
---
apiVersion: v1
kind: Service
metadata: { name: web }
spec: { selector: { app: web }, ports: [{ port: 8080 }] }
`;
    await sh(`cat <<'EOF' | /opt/hangar/bin/hangar-zone deploy ${zone.zoneId} site -f -\n${manifest}EOF`);
    await until("the app ready", async () => ((JSON.parse(await sh(`/opt/hangar/bin/hangar-zone apps ${zone.zoneId}`)) as { state: string }[])[0]?.state === "ready" ? true : undefined));

    // Reached from the container through the API server: connect writes the kubeconfig, port-forward gets to the service.
    const connected = JSON.parse(await sh(`/opt/hangar/bin/hangar-zone connect ${zone.zoneId}`)) as { env: { KUBECONFIG: string } };
    const k = `kubectl --kubeconfig ${connected.env.KUBECONFIG}`;
    expect(await sh(`${k} get pods -l hangar.dev/app=site -o jsonpath='{.items[0].status.phase}'`)).toBe("Running");
    // A GET with bash alone: the image has no HTTP client, and the bundle carries no runtime to script one.
    const get = `bash -c 'exec 3<>/dev/tcp/127.0.0.1/18080 && printf "GET / HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n" >&3 && tail -n 1 <&3' 2>/dev/null`;
    const served = await sh(`(${k} port-forward svc/web 18080:8080 >/tmp/pf.log 2>&1 &); for i in $(seq 1 30); do ${get} && break; sleep 1; done`);
    expect(served).toBe("from-the-zone");
    // Read and debug, not write: the agent deploys through Hangar, which is why release can promise to remove it all.
    await expect(sh(`${k} delete svc web`)).rejects.toThrow(/forbidden/i);

    // Deleting the environment releases the zone: the namespace goes whole.
    await alice("DELETE", `/v1/environments/${env.envId}`);
    expect((await alice<{ items: Zone[] }>("GET", `/v1/environments/${env.envId}/zones`)).body.items[0]).toMatchObject({ state: "released", message: expect.stringContaining("removed site") });
    await until("the namespace gone", async () => ((await kube.request("GET", `/api/v1/namespaces/${zone.handle}`, undefined, { allow404: true })) === undefined ? true : undefined), 120_000);
  }, 600_000);
});
