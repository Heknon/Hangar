import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type ForkResponse, type Snapshot, type VerbRequest } from "../packages/protocol/src/index.ts";
import { inProcessClient, type ProviderClient } from "../packages/provider-kit/src/index.ts";
import { dockerProvider } from "../providers/docker/src/index.ts";
import { kubeClient, kubernetesProvider, loadKubeAuth } from "../providers/kubernetes/src/index.ts";
import { sshProvider } from "../providers/ssh/src/index.ts";
import { silentLogger } from "../packages/telemetry/src/index.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { GatewayFileConfig } from "../apps/broker/src/config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../apps/broker/src/server.ts";
import { api, GATEWAY_SECRET, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../apps/broker/src/testkit.ts";

/**
 * Named snapshots and fork on real providers, with the real bundle, as a person runs them: the CLI as its own
 * process, the broker and the gateway, and the environment's control runtime and init taking light snapshots
 * and restoring them on a fresh disk. Each provider gets the same checks, as the environment's non-root user
 * (uid 1000): a file in a path the template keeps, a named snapshot taken while it runs, a change, a restore
 * that brings the file back, and a fork that has the file and its own envId.
 *
 * Environments upload snapshots to the broker, so it listens where containers and pods reach this machine
 * (HANGAR_E2E_HOST_IP, default 192.0.2.2). docker and ssh (Docker over an ssh host) run whenever Docker does.
 * Kubernetes runs restricted, on a real cluster with a bundle image of this branch:
 *   HANGAR_K8S_REAL_KUBECONFIG=/etc/rancher/k3s/k3s.yaml HANGAR_K8S_REAL_NAMESPACE=<ns> \
 *   HANGAR_TEST_BUNDLE_IMAGE=hangar-bundle:<tag> bun test --timeout 900000 test/snapshots.test.ts
 * With HANGAR_K8S_REAL_STORAGE_CLASS naming a CSI class that clones (csi-hostpath), the kubernetes fork copies
 * the whole disk by PVC clone instead, and a disk snapshot is saved and restored.
 */

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const storageClass = process.env.HANGAR_K8S_REAL_STORAGE_CLASS;
const hostIp = process.env.HANGAR_E2E_HOST_IP ?? "192.0.2.2";
const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "apps", "cli", "src", "bin.ts");
const prefix = `w5-3-${randomBytes(3).toString("hex")}`;
const BASE_IMAGE = "hangar-test-ssh-host:dev";
/** debian with a user dev, uid 1000 (kubernetes: import it into the cluster and name it here). */
const IMAGE = process.env.HANGAR_TEST_USER_IMAGE ?? "hangar-w5-3-user:dev";
const HOST_DOCKERFILE = `FROM mirror.gcr.io/library/debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server docker.io && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd
COPY --chmod=755 <<'EOF' /start.sh
#!/bin/sh
set -e
mkdir -p /root/.ssh
echo "$AUTHORIZED_KEY" > /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
ssh-keygen -A
exec /usr/sbin/sshd -D -e -o PermitRootLogin=prohibit-password
EOF
CMD ["/start.sh"]
`;
/** A path the template keeps in its snapshots, in the user's home. */
const SPEC = { image: IMAGE, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" }, customizations: { hangar: { state: ["~/notes"] } } };
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const dir = mkdtempSync(join(tmpdir(), "hangar-snapshots-e2e-"));
let bundleDir = "";

beforeAll(async () => {
  if (!dockerOk) return;
  if (spawnSync("docker", ["image", "inspect", BASE_IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["build", "-q", "-t", BASE_IMAGE, "-"], { input: HOST_DOCKERFILE, stdio: ["pipe", "ignore", "inherit"], timeout: 600_000 });
  }
  if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM mirror.gcr.io/library/debian:bookworm-slim\nRUN useradd -m -u 1000 -s /bin/bash dev\n", stdio: ["pipe", "ignore", "inherit"], timeout: 600_000 });
  }
  bundleDir = join((await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root);
}, 900_000);

afterAll(() => {
  if (dockerOk) for (const id of docker("ps", "-aq", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-f", id]);
  if (dockerOk) for (const id of docker("volume", "ls", "-q", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) spawnSync("docker", ["volume", "rm", "-f", id]);
  rmSync(dir, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

async function until<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 300_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await Promise.resolve().then(fn).catch(() => undefined);
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(1000);
  }
}

interface System {
  broker: RunningBroker;
  gateway: RunningGateway;
  cliEnv: Record<string, string | undefined>;
  close(): Promise<void>;
}

/** A broker that environments reach on the host's address, with snapshots on, and a gateway on a port the broker knows. */
async function system(client: ProviderClient): Promise<System> {
  const [port, brokerPort] = [await freePort(), await freePort()];
  const broker = await startBroker(
    testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${port}`, listen: { host: "0.0.0.0", port: brokerPort }, environmentBrokerUrl: `http://${hostIp}:${brokerPort}` }),
    {
      db: testDb(),
      providers: { local: client },
      policy: Policy.parse({ ...testPolicy({ running: 6, total: 10 }), images: { allow: ["**"] }, networkProfiles: { e2e: { egress: ["**"], default: true } }, snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "64mb" } }),
      templates: testTemplates(),
      reaper: false,
      logger: silentLogger,
    },
  );
  const gateway = await startGateway(GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port }, brokerUrl: broker.url } }), { logger: silentLogger });
  return {
    broker,
    gateway,
    cliEnv: { ...process.env, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, HOME: dir, HANGAR_CONFIG: join(dir, "config.json") },
    async close() {
      const alice = api(broker.url, TOKENS.alice);
      const { body } = await alice<{ items: Environment[] }>("GET", "/v1/environments");
      for (const env of body.items) await alice("DELETE", `/v1/environments/${env.envId}`).catch(() => undefined);
      await gateway.close().catch(() => undefined);
      await broker.close();
    },
  };
}

/** The CLI as its own process (the broker and the gateway in this one answer what it asks). */
function hangar(s: System, args: string[]) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child: ChildProcess = spawn(process.execPath, [CLI, ...args], { env: s.cliEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    child.stderr!.on("data", (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill(), 600_000);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}

/** Records the disk sources a provider is asked to create from: a fork that knows a method cannot work never asks. */
function recording(client: ProviderClient): ProviderClient & { sources: string[] } {
  const sources: string[] = [];
  return {
    description: client.description,
    sources,
    call(verb, request, options) {
      if (verb === "create" && (request as VerbRequest<"create">).source) sources.push((request as VerbRequest<"create">).source!.method);
      return client.call(verb, request, options);
    },
  } as ProviderClient & { sources: string[] };
}

function checks(label: string, client: () => ProviderClient, expected: { fork: "light" | "volume-clone"; skipped?: string[]; disk?: boolean }) {
  describe(label, () => {
    let s: System;
    let provider: ReturnType<typeof recording>;
    beforeAll(async () => {
      provider = recording(client());
      s = await system(provider);
    }, 600_000);
    afterAll(async () => {
      await s?.close();
    }, 300_000);

    it("saves a named snapshot while it runs, restores it, and forks it, as uid 1000", async () => {
      const name = `${prefix}-a`.slice(0, 20);
      const created = await api(s.broker.url, TOKENS.alice)<Environment>("POST", "/v1/environments", { name, spec: SPEC, runtimes: ["control"] });
      expect(created.status, JSON.stringify(created.body)).toBe(202);
      await until("the environment ready", async () => (await api(s.broker.url, TOKENS.alice)<Environment>("GET", `/v1/environments/${name}`)).body.state === "ready", 300_000);

      const write = await hangar(s, ["run", name, "--", "sh", "-c", "id -u; mkdir -p ~/notes && echo before > ~/notes/plan.txt"]);
      expect([write.code, write.out.trim(), write.err]).toEqual([0, "1000", ""]);

      const saved = await hangar(s, ["snapshot", "save", name, "before"]);
      expect(saved.code, saved.err).toBe(0);
      expect(saved.out).toMatch(/^saved before of [a-z0-9-]+: the repository's files and uncommitted work, and agent history, \d+ KB\n/);
      const listed = await hangar(s, ["snapshot", "list", name, "--json"]);
      expect((JSON.parse(listed.out) as { items: Snapshot[] }).items.filter((x) => x.name).map((x) => [x.name, x.kind, x.reason])).toEqual([["before", "light", "manual"]]);

      expect((await hangar(s, ["run", name, "--", "sh", "-c", "echo after > ~/notes/plan.txt"])).code).toBe(0);
      const restored = await hangar(s, ["snapshot", "restore", name, "before", "--yes"]);
      expect([restored.code, restored.out.split("\n")[0]], restored.err).toEqual([0, `${name} is back to before`]);
      expect((await hangar(s, ["run", name, "--", "cat", "/home/dev/notes/plan.txt"])).out).toBe("before\n");

      // A fork, from how it is now.
      expect((await hangar(s, ["run", name, "--", "sh", "-c", "echo forked > ~/notes/plan.txt"])).code).toBe(0);
      const copy = `${name.slice(0, 14)}-copy`;
      const forked = await hangar(s, ["fork", name, copy, "--json"]);
      expect(forked.code, forked.err).toBe(0);
      const result = JSON.parse(forked.out) as ForkResponse;
      expect(result).toMatchObject({ method: expected.fork, fidelity: expected.fork === "light" ? "workspace" : "disk", environment: { name: copy, state: "ready" } });
      expect(result.envId).not.toBe(created.body.envId);
      // What it passed over, from the stored probe, without trying it: the provider was asked for no copy it cannot make.
      expect(result.skipped.map((x): string => x.method)).toEqual(expected.skipped ?? []);
      expect(provider.sources).toEqual(expected.fork === "light" ? [] : [expected.fork]);
      const inFork = await hangar(s, ["run", copy, "--", "sh", "-c", "id -u; cat ~/notes/plan.txt"]);
      expect([inFork.code, inFork.out]).toEqual([0, "1000\nforked\n"]);

      // Deleted with its named snapshots, unless they are kept.
      expect((await hangar(s, ["delete", copy, "--yes"])).code).toBe(0);
      expect((await hangar(s, ["delete", name, "--yes", "--keep-snapshots"])).code).toBe(0);
      const kept = await api(s.broker.url, TOKENS.alice)<{ items: Snapshot[] }>("GET", `/v1/environments/${created.body.envId}/snapshots`);
      expect(kept.body.items.filter((x) => x.name).map((x) => x.name)).toEqual(["before"]);
    }, 900_000);

    if (expected.disk) {
      it("saves a disk snapshot and restores it", async () => {
        const name = `${prefix}-d`.slice(0, 20);
        await api(s.broker.url, TOKENS.alice)("POST", "/v1/environments", { name, spec: SPEC, runtimes: ["control"] });
        await until("the environment ready", async () => (await api(s.broker.url, TOKENS.alice)<Environment>("GET", `/v1/environments/${name}`)).body.state === "ready", 300_000);
        expect((await hangar(s, ["run", name, "--", "sh", "-c", "echo disk-before > ~/whole-disk.txt"])).code).toBe(0);
        const saved = await hangar(s, ["snapshot", "save", name, "whole", "--disk"]);
        expect([saved.code, saved.out.split("\n")[0]?.replace(/, [\d.]+ [KMG]B$/, "")], saved.err).toEqual([0, `saved whole of ${name}: the whole disk`]);
        expect((await hangar(s, ["run", name, "--", "sh", "-c", "echo disk-after > ~/whole-disk.txt"])).code).toBe(0);
        const restored = await hangar(s, ["snapshot", "restore", name, "whole", "--yes"]);
        expect(restored.code, restored.err).toBe(0);
        expect((await hangar(s, ["run", name, "--", "cat", "/home/dev/whole-disk.txt"])).out).toBe("disk-before\n");
        expect((await hangar(s, ["delete", name, "--yes"])).code).toBe(0);
      }, 900_000);
    }
  });
}

describe.skipIf(!dockerOk)("on docker", () => {
  checks("docker", () => inProcessClient(dockerProvider({ namePrefix: `${prefix}-d`, bundleDir, networks: { e2e: "bridge" } }, { logger: silentLogger })), { fork: "light" });
});

describe.skipIf(!dockerOk)("on ssh (Docker over an ssh host)", () => {
  let identityFile = "";
  let port = 0;
  let knownHosts = "";
  beforeAll(async () => {
    identityFile = join(dir, "host-id");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", identityFile]);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "ca")]);
    const container = `${prefix}-host`;
    docker("run", "-d", "--name", container, "-e", `AUTHORIZED_KEY=${readFileSync(`${identityFile}.pub`, "utf8").trim()}`, "-v", "/var/run/docker.sock:/var/run/docker.sock", "-p", "127.0.0.1::22", BASE_IMAGE);
    port = Number(docker("port", container, "22/tcp").split("\n")[0]!.split(":").at(-1));
    await until("the host key", () => spawnSync("docker", ["exec", container, "test", "-s", "/etc/ssh/ssh_host_ed25519_key.pub"]).status === 0);
    knownHosts = join(dir, "known_hosts");
    writeFileSync(knownHosts, `[127.0.0.1]:${port} ${docker("exec", container, "cat", "/etc/ssh/ssh_host_ed25519_key.pub").split(" ").slice(0, 2).join(" ")}\n`);
    await until("the host's sshd", () => spawnSync("ssh", ["-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${knownHosts}`, "-i", identityFile, "-p", String(port), "root@127.0.0.1", "docker", "version"]).status === 0);
    mkdirSync(join(dir, "cm"), { recursive: true });
  }, 300_000);
  checks(
    "ssh",
    () =>
      inProcessClient(
        sshProvider(
          { hosts: [{ name: "a", address: "127.0.0.1", port, user: "root", identityFile, bin: "docker", publishHost: "127.0.0.1" }], bundleDir, knownHostsFile: knownHosts, controlDir: join(dir, "cm"), namePrefix: `${prefix}-s`, networks: { e2e: "bridge" }, caKey: join(dir, "ca") },
          { logger: silentLogger },
        ),
      ),
    { fork: "light" },
  );
});

/** The kubernetes provider, restricted, with each pod's control port forwarded to this machine, where the gateway runs. */
function kubernetesClient(): ProviderClient {
  const kube = kubeClient(() => loadKubeAuth({ kubeconfig: kubeconfig! }));
  const inner = inProcessClient(
    kubernetesProvider({
      config: {
        kubeconfig,
        namespace,
        bundleImage: process.env.HANGAR_TEST_BUNDLE_IMAGE ?? "hangar-bundle:dev",
        bundleImagePullPolicy: "IfNotPresent",
        imagePullPolicy: "IfNotPresent",
        networkProfiles: { e2e: { egress: ["0.0.0.0/0"] } },
        defaultNetworkProfile: "e2e",
        gateway: { podSelector: { "app.kubernetes.io/name": "hangar-gateway" } },
        dns: { namespaceSelector: { "kubernetes.io/metadata.name": "kube-system" }, podSelector: { "k8s-app": "kube-dns" }, ports: [53] },
        restricted: true,
        runAsUser: 1000,
        ...(storageClass ? { storageClass } : {}),
      } as never,
      client: kube,
    }),
  );
  const forwards = new Map<string, { port: number; child: ChildProcess; pod: string }>();
  afterAll(() => {
    for (const { child } of forwards.values()) child.kill();
  });
  const forward = async (envId: string): Promise<number> => {
    // A restore makes a new pod under the same name: a forward to the old one has ended, or is about to.
    const pod = JSON.parse(execFileSync("kubectl", ["--kubeconfig", kubeconfig!, "-n", namespace, "get", "pod", `hangar-${envId}`, "-o", "json"], { encoding: "utf8" })).metadata.uid as string;
    const known = forwards.get(envId);
    if (known && known.child.exitCode === null && known.pod === pod) return known.port;
    known?.child.kill();
    const child = spawn("kubectl", ["--kubeconfig", kubeconfig!, "-n", namespace, "port-forward", `pod/hangar-${envId}`, ":7022"], { stdio: ["ignore", "pipe", "pipe"] });
    const port = await new Promise<number>((resolve, reject) => {
      child.stdout!.on("data", (chunk) => {
        const match = /127\.0\.0\.1:(\d+)/.exec(String(chunk));
        if (match) resolve(Number(match[1]));
      });
      child.once("exit", (code) => reject(new Error(`kubectl port-forward exited ${code}`)));
    });
    forwards.set(envId, { port, child, pod });
    return port;
  };
  return {
    description: inner.description,
    async call(verb, request) {
      const response = await inner.call(verb, request);
      if (verb !== "connect") return response;
      const { envId } = request as VerbRequest<"connect">;
      const endpoints = (response as { endpoints: { runtime: string; kind: string; url?: string }[] }).endpoints;
      const port = await forward(envId);
      return { endpoints: endpoints.map((each) => (each.runtime === "control" ? { ...each, url: `http://127.0.0.1:${port}` } : each)) } as never;
    },
  } as ProviderClient;
}

describe.skipIf(!kubeconfig)("on kubernetes, restricted", () => {
  checks(`kubernetes restricted${storageClass ? `, storage class ${storageClass}` : ""}`, kubernetesClient, storageClass ? { fork: "volume-clone", disk: true } : { fork: "light", skipped: ["volume-clone", "volume-snapshot"] });
});
