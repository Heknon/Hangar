import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type MoveResult, type Network, type VerbRequest } from "../packages/protocol/src/index.ts";
import { inProcessClient, type ProviderClient } from "../packages/provider-kit/src/index.ts";
import { dockerProvider } from "../providers/docker/src/index.ts";
import { kubeClient, kubernetesProvider, loadKubeAuth } from "../providers/kubernetes/src/index.ts";
import { silentLogger } from "../packages/telemetry/src/index.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { GatewayFileConfig } from "../apps/broker/src/config.ts";
import { startFakeSts } from "../apps/broker/src/fake-aws-sts.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../apps/broker/src/server.ts";
import { api, GATEWAY_SECRET, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../apps/broker/src/testkit.ts";

/**
 * Environment networks, workload identity and move (next.md section 19) on real providers, with the real bundle:
 * the broker and the gateway on this machine, where containers and pods reach them (HANGAR_E2E_HOST_IP, default
 * 192.0.2.2), and each environment's control runtime carrying its peers' connections, as uid 1000.
 *
 * On Docker (whenever Docker runs): two providers that name the daemon's bridge as their private network, and one
 * that names none. Members reach each other by name (/etc/hosts), directly on the bridge and through the gateway's
 * relay otherwise; a connection open through the relay survives a gateway restart; and the identity token the
 * control runtime keeps in the environment assumes a role on a fake AWS STS.
 *
 * Docker and Kubernetes (restricted) together, on a real cluster with a bundle image and a user image of this
 * branch imported:
 *   HANGAR_K8S_REAL_KUBECONFIG=/etc/rancher/k3s/k3s.yaml HANGAR_K8S_REAL_NAMESPACE=<ns> \
 *   HANGAR_TEST_BUNDLE_IMAGE=hangar-bundle:<tag> HANGAR_TEST_USER_IMAGE=<user image> \
 *   bun test --timeout 1200000 test/networks.e2e.test.ts
 * A Docker and a Kubernetes environment in one network reach each other by name (the pod through HANGAR_PEERS:
 * a restricted pod cannot write /etc/hosts), then the Docker one moves to Kubernetes and keeps its envId, its
 * shares, its network and its kept files, and reaches its peer again, now directly inside the cluster.
 */

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const hostIp = process.env.HANGAR_E2E_HOST_IP ?? "192.0.2.2";
const prefix = `w6-4b-${randomBytes(3).toString("hex")}`;
/** debian with a user dev, uid 1000 (kubernetes: import it into the cluster and name it here). */
const IMAGE = process.env.HANGAR_TEST_USER_IMAGE ?? "hangar-w6-4b-user:dev";
const SPEC = { image: IMAGE, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" }, customizations: { hangar: { state: ["~/notes"] } } };
const PORT = 9000;
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const dir = mkdtempSync(join(tmpdir(), "hangar-networks-e2e-"));
let bundleDir = "";

/**
 * A TCP echo server, a one-shot client and a client that holds its connection open until /tmp/go appears, run with
 * the bundle's own program as Bun (the image has no other runtime).
 */
const SCRIPT = `const net = require("node:net");
const fs = require("node:fs");
const [mode, host, port] = process.argv.slice(2);
if (mode === "serve") {
  net.createServer((s) => s.on("data", (d) => s.write(d)).on("error", () => {})).listen(Number(host), "127.0.0.1", () => console.log("listening"));
} else if (mode === "once") {
  const s = net.connect({ host, port: Number(port) }, () => s.write("ping\\n"));
  s.setEncoding("utf8");
  let got = "";
  s.on("data", (d) => { got += d; if (got.includes("\\n")) { process.stdout.write(got); process.exit(0); } });
  s.on("error", (e) => { console.error(e.message); process.exit(1); });
  setTimeout(() => { console.error("no answer"); process.exit(1); }, 30000);
} else {
  const log = (line) => fs.appendFileSync("/tmp/hold.log", line + "\\n");
  const s = net.connect({ host, port: Number(port) }, () => s.write("one\\n"));
  s.setEncoding("utf8");
  s.on("data", (d) => { log("got " + d.trim()); if (d.includes("two")) process.exit(0); });
  s.on("close", () => log("closed"));
  s.on("error", (e) => log("error " + e.message));
  const t = setInterval(() => { if (fs.existsSync("/tmp/go")) { clearInterval(t); s.write("two\\n"); } }, 200);
}
`;
const BUN = 'BUN_BE_BUN=1 /opt/hangar/platform/linux-$([ "$(uname -m)" = aarch64 ] && echo arm64 || echo x64)/hangar /tmp/net-e2e.js';

beforeAll(async () => {
  if (!dockerOk) return;
  if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM mirror.gcr.io/library/debian:bookworm-slim\nRUN useradd -m -u 1000 -s /bin/bash dev\n", stdio: ["pipe", "ignore", "inherit"], timeout: 600_000 });
  }
  bundleDir = join((await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root);
}, 900_000);

afterAll(() => {
  if (dockerOk) for (const id of docker("ps", "-aq", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-f", "-v", id]);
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
  let last: unknown;
  for (;;) {
    const value = await Promise.resolve()
      .then(fn)
      .catch((error) => ((last = error), undefined));
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ""}`);
    await Bun.sleep(1000);
  }
}

/** A program's output, without blocking this process (the broker and the gateway in it answer the environments). */
function run(argv: string[], input?: string) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdin.end(input ?? "");
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}

interface System {
  broker: RunningBroker;
  gateway: RunningGateway;
  restartGateway(): Promise<void>;
  alice: ReturnType<typeof api>;
  close(): Promise<void>;
}

/** A broker and a gateway both on addresses containers and pods reach; environments relay through the gateway. */
async function system(providers: Record<string, ProviderClient>): Promise<System> {
  const [gatewayPort, brokerPort] = [await freePort(), await freePort()];
  const broker = await startBroker(
    testConfig(tempDir(), {
      gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
      environmentGatewayUrl: `ws://${hostIp}:${gatewayPort}`,
      listen: { host: "0.0.0.0", port: brokerPort },
      environmentBrokerUrl: `http://${hostIp}:${brokerPort}`,
    }),
    {
      db: testDb(),
      providers,
      policy: Policy.parse({ ...testPolicy({ running: 8, total: 12 }), images: { allow: ["**"] }, networkProfiles: { e2e: { egress: ["**"], default: true } }, snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "64mb" } }),
      templates: testTemplates(),
      reaper: false,
      logger: silentLogger,
    },
  );
  const gatewayConfig = GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "0.0.0.0", port: gatewayPort }, brokerUrl: broker.url } });
  const alice = api(broker.url, TOKENS.alice);
  const it: System = {
    broker,
    gateway: await startGateway(gatewayConfig, { logger: silentLogger }),
    alice,
    async restartGateway() {
      await it.gateway.close();
      await Bun.sleep(2000);
      it.gateway = await startGateway(gatewayConfig, { logger: silentLogger });
    },
    async close() {
      const { body } = await alice<{ items: Environment[] }>("GET", "/v1/environments");
      for (const env of body.items ?? []) await alice("DELETE", `/v1/environments/${env.envId}`).catch(() => undefined);
      await it.gateway.close().catch(() => undefined);
      await broker.close();
    },
  };
  return it;
}

async function ready(s: System, name: string, provider: string): Promise<Environment> {
  const created = await s.alice<Environment>("POST", "/v1/environments", { name, provider, spec: SPEC, runtimes: ["control"] });
  expect(created.status, JSON.stringify(created.body)).toBe(202);
  return until(`${name} ready`, async () => {
    const { body } = await s.alice<Environment>("GET", `/v1/environments/${created.body.envId}`);
    if (body.state === "failed") throw new Error(`${name} failed: ${body.message}`);
    return body.state === "ready" ? body : undefined;
  });
}

/** How to run a shell script in an environment as its user: docker exec, or kubectl exec into the pod. */
type Shell = (script: string, input?: string) => Promise<{ code: number | null; out: string; err: string }>;
const inContainer =
  (name: string): Shell =>
  (script, input) =>
    run(["docker", "exec", "-i", "-u", "dev", name, "sh", "-c", script], input);
const inPod =
  (envId: string): Shell =>
  (script, input) =>
    run(["kubectl", "--kubeconfig", kubeconfig!, "-n", namespace, "exec", "-i", `pod/hangar-${envId}`, "-c", "workspace", "--", "sh", "-c", script], input);

async function serve(sh: Shell) {
  expect((await sh("cat > /tmp/net-e2e.js", SCRIPT)).code).toBe(0);
  expect((await sh(`setsid nohup sh -c '${BUN} serve ${PORT}' >/tmp/serve.log 2>&1 &`)).code).toBe(0);
  await until("the echo server", async () => {
    const log = await sh("cat /tmp/serve.log");
    if (log.out.includes("listening")) return true;
    throw new Error(`${log.out}${log.err}`.trim() || "nothing yet");
  }, 60_000);
}

async function pairPath(s: System, network: string, from: string, to: string) {
  return until(`the path ${from} → ${to}`, async () => {
    const { body } = await s.alice<Network>("GET", `/v1/networks/${network}`);
    return body.pairs?.find((p) => p.from === from && p.to === to);
  }, 60_000);
}

describe.skipIf(!dockerOk)("environment networks on docker", () => {
  let s: System;
  beforeAll(async () => {
    const provider = (name: string, direct: boolean) =>
      inProcessClient(dockerProvider({ namePrefix: `${prefix}-${name}`, bundleDir, networks: { e2e: "bridge" }, ...(direct ? { directNetwork: "docker-bridge" } : {}) } as never, { logger: silentLogger }));
    s = await system({ near: provider("n", true), near2: provider("m", true), far: provider("f", false) });
  }, 600_000);
  afterAll(async () => {
    await s?.close();
  }, 300_000);

  it("reach each other by name, directly on a shared bridge and through the relay otherwise; a relayed connection outlives a gateway restart; the identity token assumes a role", async () => {
    expect((await s.alice("POST", "/v1/networks", { name: "app" })).status).toBe(201);
    const [web, db, api_] = await Promise.all([ready(s, "web", "near"), ready(s, "db", "near2"), ready(s, "api", "far")]);
    for (const env of [web, db, api_]) expect((await s.alice("POST", "/v1/networks/app/members", { env: env.name })).status).toBe(200);
    expect((await s.alice("POST", `/v1/environments/${db.envId}/network-ports`, { port: PORT })).status).toBe(200);
    const sh = { web: inContainer(`${prefix}-n-${web.envId}`), db: inContainer(`${prefix}-m-${db.envId}`), api: inContainer(`${prefix}-f-${api_.envId}`) };
    await serve(sh.db);
    for (const each of [sh.web, sh.api]) expect((await each("cat > /tmp/net-e2e.js", SCRIPT)).code).toBe(0);

    // The name is in /etc/hosts (the bootstrap let the user write it), at a loopback address of its own.
    const resolved = await until("db's name in web", async () => (await sh.web("getent hosts db.app.hangar")).out.trim() || undefined, 60_000);
    expect(resolved).toMatch(/^127\.77\.\d+\.\d+\s+db\.app\.hangar$/);
    // Not root: uid 1000, as every program in the environment.
    expect((await sh.web("id -u")).out.trim()).toBe("1000");

    // web and db share the bridge: direct.
    const fromWeb = await until("web reaches db", async () => {
      const r = await sh.web(`${BUN} once db.app.hangar ${PORT}`);
      return r.code === 0 ? r.out : undefined;
    }, 60_000);
    expect(fromWeb).toBe("ping\n");
    expect(await pairPath(s, "app", web.envId, db.envId)).toMatchObject({ path: "direct" });

    // api's provider names no private network: through the gateway.
    const fromApi = await until("api reaches db", async () => {
      const r = await sh.api(`${BUN} once db.app.hangar ${PORT}`);
      return r.code === 0 ? r.out : undefined;
    }, 60_000);
    expect(fromApi).toBe("ping\n");
    expect(await pairPath(s, "app", api_.envId, db.envId)).toMatchObject({ path: "relay" });

    // A port db did not expose is refused though something listens on it, directly and through the relay.
    expect((await sh.db(`setsid nohup sh -c '${BUN} serve ${PORT + 1}' >/tmp/serve2.log 2>&1 &`)).code).toBe(0);
    await until("the second echo server", async () => (await sh.db("cat /tmp/serve2.log")).out.includes("listening") || undefined, 60_000);
    for (const from of [sh.web, sh.api]) expect((await from(`${BUN} once db.app.hangar ${PORT + 1}`)).code).not.toBe(0);

    // A connection open through the relay, across a gateway restart: the same connection, nothing lost.
    expect((await sh.api(`rm -f /tmp/go /tmp/hold.log; setsid nohup sh -c '${BUN} hold db.app.hangar ${PORT}' >/tmp/hold.out 2>&1 &`)).code).toBe(0);
    await until("the held connection's first echo", async () => (await sh.api("cat /tmp/hold.log 2>/dev/null")).out.includes("got one"), 60_000);
    await s.restartGateway();
    expect((await sh.api("touch /tmp/go")).code).toBe(0);
    const held = await until("the second echo after the restart", async () => {
      const log = (await sh.api("cat /tmp/hold.log")).out;
      return log.includes("got two") ? log : undefined;
    }, 120_000);
    expect(held.trim().split("\n")).toEqual(["got one", "got two"]);

    // Workload identity: the control runtime keeps one (audience hangar) in a file; one for AWS comes from the
    // broker with the environment's credential, and a fake AWS STS takes it.
    const kept = (await sh.web("/opt/hangar/bin/hangar identity token")).out.trim();
    // (Kept since boot, before web joined app: its `networks` catch up at the next refresh, within 5 minutes.)
    const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    expect(claims(kept)).toMatchObject({ aud: "hangar", sub: `env:alice/${web.envId}`, env_id: web.envId, env_name: "web", owner: "alice" });
    const token = (await sh.web("/opt/hangar/bin/hangar identity token --audience sts.amazonaws.com")).out.trim();
    expect(claims(token)).toMatchObject({ aud: "sts.amazonaws.com", sub: `env:alice/${web.envId}`, networks: ["app"] });
    expect(claims(token)).not.toHaveProperty("provider");
    const issuer = "hangar.test";
    const sts = await startFakeSts({
      allowHttp: true,
      providers: [{ url: issuer, clientIds: ["sts.amazonaws.com"] }],
      fetch: (url) => fetch(url.replace(`https://${issuer}`, s.broker.url)),
      roles: [
        {
          arn: "arn:aws:iam::123456789012:role/deploy",
          trust: {
            Statement: [
              {
                Effect: "Allow",
                Principal: { Federated: `arn:aws:iam::123456789012:oidc-provider/${issuer}` },
                Action: "sts:AssumeRoleWithWebIdentity",
                Condition: { StringEquals: { [`${issuer}:aud`]: "sts.amazonaws.com", [`${issuer}:sub`]: `env:alice/${web.envId}` } },
              },
            ],
          },
        },
      ],
    });
    try {
      const body = new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: "arn:aws:iam::123456789012:role/deploy", RoleSessionName: "web", WebIdentityToken: token });
      const answer = await fetch(sts.url, { method: "POST", body });
      const xml = await answer.text();
      expect(answer.status, xml).toBe(200);
      expect(xml).toContain(`<SubjectFromWebIdentityToken>env:alice/${web.envId}</SubjectFromWebIdentityToken>`);
      expect(xml).toContain("arn:aws:sts::123456789012:assumed-role/deploy/web");
      // Another environment's token is refused by the same role.
      const other = (await sh.api("/opt/hangar/bin/hangar identity token --audience sts.amazonaws.com")).out.trim();
      const refused = await fetch(sts.url, { method: "POST", body: new URLSearchParams({ ...Object.fromEntries(body), WebIdentityToken: other }) });
      expect([refused.status, await refused.text()]).toEqual([403, expect.stringContaining("AccessDenied")]);
    } finally {
      await sts.close();
    }
  }, 900_000);
});

describe.skipIf(!dockerOk)("a running environment moved between docker providers", () => {
  it("keeps what it wrote until its pause, as the move pauses it first and moves the snapshot that pause took (review B3)", async () => {
    let source = "";
    const inner = inProcessClient(dockerProvider({ namePrefix: `${prefix}-ma`, bundleDir, networks: { e2e: "bridge" } } as never, { logger: silentLogger }));
    // Something written in the environment as the move runs, right before its source stops.
    const a: ProviderClient = {
      description: inner.description,
      call: (async (verb: string, request: unknown) => {
        if (verb === "pause" && source) expect((await inContainer(source)("echo written-during-move > ~/notes/late.txt")).code).toBe(0);
        return inner.call(verb as never, request as never);
      }) as ProviderClient["call"],
    };
    const b = inProcessClient(dockerProvider({ namePrefix: `${prefix}-mb`, bundleDir, networks: { e2e: "bridge" } } as never, { logger: silentLogger }));
    const s = await system({ a, b });
    try {
      const env = await ready(s, "mv", "a");
      source = `${prefix}-ma-${env.envId}`;
      expect((await inContainer(source)("mkdir -p ~/notes && echo before > ~/notes/before.txt")).code).toBe(0);
      const moved = await s.alice<MoveResult>("POST", `/v1/environments/${env.envId}:move`, { provider: "b" });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      await until("ready on b", async () => {
        const { body } = await s.alice<Environment>("GET", `/v1/environments/${env.envId}`);
        return body.provider === "b" && body.state === "ready" ? true : undefined;
      });
      const target = inContainer(`${prefix}-mb-${env.envId}`);
      expect((await target("cat ~/notes/before.txt ~/notes/late.txt")).out).toBe("before\nwritten-during-move\n");
      expect(spawnSync("docker", ["inspect", source], { stdio: "ignore" }).status).not.toBe(0);
    } finally {
      await s.close();
    }
  }, 900_000);
});

/** The kubernetes provider, naming the node as its private network, with each pod's control port forwarded here. */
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
        directNetwork: "node",
      } as never,
      client: kube,
    }),
  );
  const forwards = new Map<string, { port: number; child: ChildProcess; pod: string }>();
  afterAll(() => {
    for (const { child } of forwards.values()) child.kill();
  });
  const forward = async (envId: string): Promise<number> => {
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
    async call(verb, request, options) {
      const response = await inner.call(verb, request, options);
      if (verb !== "connect") return response;
      const { envId } = request as VerbRequest<"connect">;
      const endpoints = (response as { endpoints: { runtime: string; kind: string; url?: string }[] }).endpoints;
      const port = await forward(envId);
      // The gateway runs here, outside the cluster: it reaches the control port through the forward. Peers in the
      // cluster keep the Service address the provider gave as their direct route.
      return { endpoints: endpoints.map((each) => (each.runtime === "control" ? { ...each, url: `http://127.0.0.1:${port}` } : each)) } as never;
    },
  } as ProviderClient;
}

describe.skipIf(!dockerOk || !kubeconfig)("environment networks across docker and kubernetes, and a move between them", () => {
  let s: System;
  beforeAll(async () => {
    s = await system({
      dock: inProcessClient(dockerProvider({ namePrefix: `${prefix}-d`, bundleDir, networks: { e2e: "bridge" }, directNetwork: "node" } as never, { logger: silentLogger })),
      kube: kubernetesClient(),
    });
  }, 600_000);
  afterAll(async () => {
    await s?.close();
  }, 300_000);

  it("a docker and a kubernetes environment reach each other by name; the docker one moves to kubernetes keeping its envId, shares, network and files", async () => {
    expect((await s.alice("POST", "/v1/networks", { name: "mix" })).status).toBe(201);
    const [web, db] = await Promise.all([ready(s, "web", "dock"), ready(s, "db", "kube")]);
    for (const env of [web, db]) expect((await s.alice("POST", "/v1/networks/mix/members", { env: env.name })).status).toBe(200);
    for (const env of [web, db]) expect((await s.alice("POST", `/v1/environments/${env.envId}/network-ports`, { port: PORT })).status).toBe(200);
    const webSh = inContainer(`${prefix}-d-${web.envId}`);
    const dbSh = inPod(db.envId);
    await serve(webSh);
    await serve(dbSh);

    // The docker environment by /etc/hosts; the restricted pod cannot write it, so by HANGAR_PEERS (hangar network hosts).
    const lookup = (sh: Shell, name: string) => until(`${name}'s address`, async () => (await sh(`/opt/hangar/bin/hangar network hosts | awk '$2 == "${name}" { print $1 }'`)).out.trim() || undefined, 90_000);
    expect(await until("db's name in web", async () => (await webSh("getent hosts db.mix.hangar")).out.trim() || undefined, 90_000)).toMatch(/^127\.77\./);
    expect((await dbSh("id -u")).out.trim()).toBe("1000");
    const webAddress = await lookup(dbSh, "web.mix.hangar");
    expect(webAddress).toMatch(/^127\.77\./);
    const once = (sh: Shell, host: string) =>
      until(`a reply from ${host}`, async () => {
        const r = await sh(`${BUN} once ${host} ${PORT}`);
        return r.code === 0 ? r.out : undefined;
      }, 90_000);

    // Both providers say they share "node", but they do not route to each other: the Service's name means nothing
    // outside the cluster, and Docker drops traffic from the pods' bridge to a container's port published on
    // loopback. Each side tries the direct address, falls back to the relay, and says why.
    expect(await once(webSh, "db.mix.hangar")).toBe("ping\n");
    expect(await pairPath(s, "mix", web.envId, db.envId)).toMatchObject({ path: "relay", reason: expect.stringMatching(/^direct: /) });
    expect(await once(dbSh, webAddress)).toBe("ping\n");
    expect(await pairPath(s, "mix", db.envId, web.envId)).toMatchObject({ path: "relay", reason: expect.stringMatching(/^direct: /) });

    // Shared with bob, a kept file, then moved.
    expect((await s.alice("POST", `/v1/environments/${web.envId}/shares`, { with: "bob", role: "user" })).status).toBe(200);
    expect((await webSh("mkdir -p ~/notes && echo before-the-move > ~/notes/plan.txt")).code).toBe(0);
    const moved = await s.alice<MoveResult>("POST", `/v1/environments/${web.envId}:move`, { provider: "kube" });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body).toMatchObject({ envId: web.envId, from: "dock", to: "kube" });
    const after = await until("web ready on kubernetes", async () => {
      const { body } = await s.alice<Environment>("GET", `/v1/environments/${web.envId}`);
      return body.provider === "kube" && body.state === "ready" ? body : undefined;
    }, 600_000);
    expect([after.envId, after.name]).toEqual([web.envId, "web"]);
    expect(spawnSync("docker", ["inspect", `${prefix}-d-${web.envId}`]).status).not.toBe(0);
    const shares = await s.alice<{ items: { with: string; role: string }[] }>("GET", `/v1/environments/${web.envId}/shares`);
    expect(shares.body.items.map((x) => [x.with, x.role])).toEqual([["bob", "user"]]);
    const network = await s.alice<Network>("GET", "/v1/networks/mix");
    expect(network.body.members.map((m) => [m.envId, m.provider, m.ports])).toEqual(
      expect.arrayContaining([
        [web.envId, "kube", [PORT]],
        [db.envId, "kube", [PORT]],
      ]),
    );
    const movedSh = inPod(web.envId);
    expect((await movedSh("cat ~/notes/plan.txt")).out).toBe("before-the-move\n");

    // Programs stopped with the move: start the server again; inside the cluster now, db reaches it directly.
    await serve(movedSh);
    expect(await once(dbSh, await lookup(dbSh, "web.mix.hangar"))).toBe("ping\n");
    expect(await once(movedSh, await lookup(movedSh, "db.mix.hangar"))).toBe("ping\n");
    const inside = await until("a direct path inside the cluster", async () => {
      const { body } = await s.alice<Network>("GET", "/v1/networks/mix");
      const pair = body.pairs?.find((p) => p.from === web.envId && p.to === db.envId);
      return pair?.path === "direct" ? pair : undefined;
    }, 90_000);
    expect(inside.path).toBe("direct");
  }, 1_200_000);
});
