import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import WebSocket from "ws";
import { Policy, type Environment, type VerbRequest } from "../packages/protocol/src/index.ts";
import { inProcessClient, type ProviderClient } from "../packages/provider-kit/src/index.ts";
import { dockerProvider } from "../providers/docker/src/index.ts";
import { kubeClient, kubernetesProvider, loadKubeAuth } from "../providers/kubernetes/src/index.ts";
import { silentLogger } from "../packages/telemetry/src/index.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { sshProvider } from "../providers/ssh/src/index.ts";
import { GatewayFileConfig } from "../apps/broker/src/config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../apps/broker/src/server.ts";
import { api, GATEWAY_SECRET, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../apps/broker/src/testkit.ts";

/**
 * hangar run, shell, ssh and port on real providers, with the real bundle, as a person runs them: the CLI as its
 * own process (in a real PTY for shell), the broker and the gateway, and the environment's control runtime. Each
 * provider gets the same checks: exit codes, stdin, a non-root user, a shell's size, resize, Ctrl-C and job
 * control, a reconnect across a gateway restart that gets the missed output and the same shell, tcp bytes
 * both ways, real ssh through `hangar ssh setup`'s Host block, port forward and a preview (HTTP and a
 * WebSocket) to the echo runtime's port with their refusals and a closed port, the busy signal, and a live
 * rename.
 *
 * docker and ssh (Docker over ssh hosts) run whenever Docker does. Kubernetes runs restricted (no root, uid 1000)
 * on a real cluster with a bundle image of this branch, both with an image that has a passwd entry for the uid
 * (ssh needs one: sshd refuses a user it cannot look up) and with one that has none (run, shell and tcp):
 *   HANGAR_K8S_REAL_KUBECONFIG=/etc/rancher/k3s/k3s.yaml HANGAR_K8S_REAL_NAMESPACE=<ns> \
 *   HANGAR_TEST_BUNDLE_IMAGE=hangar-bundle:<tag> HANGAR_TEST_SSHD_IMAGE=<the image below, imported> \
 *   bun test --timeout 900000 test/control.test.ts
 * There the gateway runs on this machine, outside the cluster, so the test reaches each pod's control port with
 * kubectl port-forward (a deployment runs the gateway in the cluster and reaches the Service).
 */

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const kubeconfig = process.env.HANGAR_K8S_REAL_KUBECONFIG;
const namespace = process.env.HANGAR_K8S_REAL_NAMESPACE ?? "hangar-test";
const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "apps", "cli", "src", "bin.ts");
const prefix = `w4-2b-${randomBytes(3).toString("hex")}`;
const BASE_IMAGE = "hangar-test-ssh-host:dev";
/** debian with OpenSSH's server and a user dev with uid 1000. */
const SSHD_IMAGE = process.env.HANGAR_TEST_SSHD_IMAGE ?? "hangar-w4-2b-sshd:dev";
const PLAIN_IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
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
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const dir = mkdtempSync(join(tmpdir(), "hangar-control-e2e-"));
let bundleDir = "";

beforeAll(async () => {
  if (!dockerOk) return;
  if (spawnSync("docker", ["image", "inspect", SSHD_IMAGE], { stdio: "ignore" }).status !== 0) {
    if (spawnSync("docker", ["image", "inspect", BASE_IMAGE], { stdio: "ignore" }).status !== 0) {
      execFileSync("docker", ["build", "-q", "-t", BASE_IMAGE, "-"], { input: HOST_DOCKERFILE, stdio: ["pipe", "ignore", "inherit"], timeout: 600_000 });
    }
    execFileSync("docker", ["build", "-q", "-t", SSHD_IMAGE, "-"], { input: `FROM ${BASE_IMAGE}\nRUN useradd -m -u 1000 -s /bin/bash dev\nCMD []\n`, stdio: ["pipe", "ignore", "inherit"] });
  }
  bundleDir = join((await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root);
  mkdirSync(join(dir, ".ssh"), { recursive: true, mode: 0o700 });
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "e2e@laptop", "-f", join(dir, ".ssh", "id_ed25519")]);
}, 900_000);

afterAll(() => {
  if (dockerOk) for (const id of docker("ps", "-aq", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) spawnSync("docker", ["rm", "-fv", id]);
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

async function until<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 240_000): Promise<T> {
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
  restartGateway(): Promise<void>;
  closeGateway(): Promise<void>;
  env: Environment;
  cliEnv: Record<string, string | undefined>;
  close(): Promise<void>;
}

/** A broker, a gateway on a port the broker knows, and one environment, ready. */
async function system(client: ProviderClient, spec: object, runtimes: string[]): Promise<System> {
  const port = await freePort();
  const broker = await startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${port}` }), {
    db: testDb(),
    providers: { local: client },
    policy: Policy.parse({ ...testPolicy({ running: 4, total: 8 }), images: { allow: ["**"] }, networkProfiles: { e2e: { egress: ["**"], default: true } } }),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
  });
  const gatewayConfig = GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port }, brokerUrl: broker.url } });
  const it: System = {
    broker,
    gateway: await startGateway(gatewayConfig, { logger: silentLogger }),
    async closeGateway() {
      await it.gateway.close();
    },
    async restartGateway() {
      it.gateway = await startGateway(gatewayConfig, { logger: silentLogger });
    },
    env: undefined as unknown as Environment,
    cliEnv: { ...process.env, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, HOME: dir, HANGAR_CONFIG: join(dir, "config.json") },
    async close() {
      // The environment goes with the test: its container or pod, and its disk.
      if (it.env) await api(broker.url, TOKENS.alice)("DELETE", `/v1/environments/${it.env.envId}`).catch(() => undefined);
      await it.gateway.close().catch(() => undefined);
      await broker.close();
    },
  };
  const alice = api(broker.url, TOKENS.alice);
  const created = await alice<Environment>("POST", "/v1/environments", { name: `${prefix}-e`.slice(0, 20), spec, runtimes });
  expect(created.status, JSON.stringify(created.body)).toBe(202);
  it.env = await until("the environment ready", async () => {
    const { body } = await alice<Environment>("GET", `/v1/environments/${created.body.envId}`);
    if (body.state === "failed") throw Object.assign(new Error(`failed: ${body.message}`), { fatal: true });
    return body.state === "ready" ? body : undefined;
  }, 300_000);
  return it;
}

/** A WebSocket's first answer to `message`. */
function echoOver(url: string, headers: Record<string, string>, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.on("open", () => socket.send(message));
    socket.on("message", (data) => (socket.close(), resolve(String(data))));
    socket.on("error", reject);
    socket.on("unexpected-response", (_req, res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
  });
}

/** Any program, without blocking this process (the broker and the gateway in it answer what the program asks). */
function run(argv: string[], env: Record<string, string | undefined>) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}

/** The CLI as its own process, with pipes. */
function hangar(s: System, args: string[], options: { stdin?: string; signalAfterMs?: number; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child: ChildProcess = spawn(process.execPath, [CLI, ...args], { env: { ...s.cliEnv, ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    child.stderr!.on("data", (chunk) => (err += chunk));
    child.stdin!.end(options.stdin ?? "");
    if (options.signalAfterMs !== undefined) setTimeout(() => child.kill("SIGINT"), options.signalAfterMs);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** The CLI in a real terminal (its controlling terminal through setsid -c, so a resize is SIGWINCH). */
function terminal(s: System, args: string[]) {
  let output = "";
  const decoder = new TextDecoder();
  const pty = new Bun.Terminal({ cols: 100, rows: 30, data: (_t, data) => (output += decoder.decode(data)) });
  const proc = Bun.spawn(["setsid", "-c", process.execPath, CLI, ...args], { terminal: pty, env: s.cliEnv });
  return {
    pty,
    proc,
    seen: () => output,
    async until(pattern: RegExp, what: string, ms = 20_000) {
      const deadline = Date.now() + ms;
      while (!pattern.test(output)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(output.slice(-800))}`);
        await Bun.sleep(25);
      }
    },
  };
}

interface Checks {
  /** What `id -un` says inside (an assigned uid with no passwd entry has no name). */
  user: string;
  uid: string;
  /** Whether the environment has an sshd on 2222 (the sshd runtime), or the test starts one as the user. */
  sshd: "runtime" | "user" | "none";
  /** Read the busy signal's file from outside, when the provider lets the test. */
  activityMtime?: (s: System) => number | undefined;
  /** The direct ssh address a provider gives is preferred. */
  direct?: boolean;
}

/** Everything a person does with run, shell and ssh, the same on every provider. */
function checks(label: string, setup: () => Promise<System>, expected: Checks) {
  describe(label, () => {
    let s: System;
    beforeAll(async () => {
      s = await setup();
    }, 600_000);
    afterAll(() => s?.close());
    const name = () => s.env.name;

    it("run: streams stdout and stderr apart, as the environment's non-root user, and exits with the command's code", async () => {
      const result = await hangar(s, ["run", name(), "--", "sh", "-c", "whoami 2>/dev/null || echo nameless; id -u; pwd; echo oops >&2; exit 7"]);
      expect(result.err).toBe("oops\n");
      expect(result.out.split("\n").slice(0, 2)).toEqual([expected.user, expected.uid]);
      expect(result.code).toBe(7);
      const piped = await hangar(s, ["run", name(), "--", "sh", "-c", "wc -c; cat /dev/null"], { stdin: "x".repeat(300_000) });
      expect(piped).toMatchObject({ code: 0, out: "300000\n" });
      const interrupted = await hangar(s, ["run", name(), "--", "sleep", "60"], { signalAfterMs: 2500 });
      expect(interrupted.code).toBe(130);
    }, 60_000);

    it("shell: a login shell of the window's size that follows a resize, with Ctrl-C and job control, and the shell's exit code", async () => {
      const t = terminal(s, ["shell", name()]);
      await t.until(/[$#] $/, "the prompt");
      t.pty.write("id -u; stty size; tty\r");
      await t.until(new RegExp(`${expected.uid}\\r\\r?\\n30 100\\r\\r?\\n/dev/pts/\\d+`), "the user, size and terminal");
      t.pty.resize(132, 40);
      await Bun.sleep(400);
      t.pty.write("stty size\r");
      await t.until(/40 132/, "the new size");
      t.pty.write("sleep 60; echo slept\r");
      await Bun.sleep(800);
      t.pty.write("\x03");
      t.pty.write("echo alive-$((40+2))\r");
      await t.until(/alive-42/, "the shell after Ctrl-C", 5000);
      t.pty.write("sleep 60 &\rjobs\r");
      await t.until(/\[1\]\s*\+?\s*Running/, "a background job");
      t.pty.write("kill %1; exit 3\r");
      expect(await t.proc.exited).toBe(3);
      expect(t.seen()).not.toMatch(/\nslept/);
      t.pty.close();
    }, 60_000);

    it("shell: reconnects across a gateway restart to the same shell, with what it missed", async () => {
      const t = terminal(s, ["shell", name()]);
      await t.until(/[$#] $/, "the prompt");
      t.pty.write("echo pid=$$\r");
      await t.until(/pid=\d+/, "the shell's pid");
      const pid = /pid=(\d+)/.exec(t.seen())![1];
      t.pty.write("sleep 3; echo missed-$((6*7))\r");
      await Bun.sleep(400);
      await s.closeGateway();
      await t.until(/connection lost; reconnecting/, "the CLI noticing");
      await Bun.sleep(4000);
      await s.restartGateway();
      await t.until(/reconnected to/, "the reconnect", 30_000);
      await t.until(/missed-42/, "what it missed");
      t.pty.write("echo pid=$$\r");
      await t.until(new RegExp(`pid=${pid}[\\s\\S]*pid=${pid}`), "the same shell");
      t.pty.write("exit\r");
      expect(await t.proc.exited).toBe(0);
      t.pty.close();
    }, 90_000);

    it.skipIf(expected.sshd === "none")("tcp and ssh: bytes both ways to sshd, then real ssh through the Host block ssh setup writes", async () => {
      if (expected.sshd === "user") {
        // No root, so no sshd runtime: the user starts their own, as anyone without root would.
        const started = await hangar(s, ["run", name(), "--", "sh", "-c", [
          "set -e; mkdir -p ~/.sshd && cd ~/.sshd",
          "[ -f hostkey ] || ssh-keygen -q -t ed25519 -N '' -f hostkey",
          "printf 'Port 2222\\nListenAddress 127.0.0.1\\nHostKey %s/hostkey\\nPidFile %s/pid\\nUsePAM no\\nStrictModes no\\nAuthorizedKeysFile .ssh/authorized_keys\\n' \"$PWD\" \"$PWD\" > config",
          "setsid /usr/sbin/sshd -D -e -f config >log 2>&1 </dev/null &",
          "sleep 1; cat log",
        ].join("\n")]);
        expect(started.code, started.out + started.err).toBe(0);
      }
      // ssh's own exchange, by hand: the server's banner comes back, ours goes in and the key exchange follows.
      const banner = await hangar(s, ["ssh", name(), "--stdio"], { stdin: "SSH-2.0-hangar_e2e\r\n" });
      expect(banner.out).toMatch(/^SSH-2\.0-OpenSSH/);
      expect(banner.out.length).toBeGreaterThan(200);

      const config = join(dir, `ssh_config-${label}`);
      const setup = await hangar(s, ["ssh", "setup", name(), "--key", join(dir, ".ssh", "id_ed25519.pub"), "--config", config]);
      expect(setup.code, setup.err).toBe(0);
      expect(setup.out).toContain(`next: ssh hangar-${name()}`);
      // Not spawnSync: the broker and the gateway answer the ProxyCommand from this process.
      const ssh = await run(["ssh", "-F", config, "-o", "BatchMode=yes", `hangar-${name()}`, "id -u; echo via-ssh-$((1+1))"], s.cliEnv);
      expect([ssh.code, ssh.out], ssh.err).toEqual([0, `${expected.uid}\nvia-ssh-2\n`]);
      expect(readFileSync(config, "utf8")).toContain(`ProxyCommand ${process.execPath} ${CLI} ssh ${s.env.envId} --stdio`);

      // hangar ssh itself: the provider's own address when this machine reaches it, else the tunnel.
      const direct = await hangar(s, ["ssh", name(), "--", "echo", "interactive-ok"], { env: { HANGAR_SSH: "ssh -v -o BatchMode=yes" } });
      expect([direct.code, direct.out], direct.err).toEqual([0, "interactive-ok\n"]);
      if (expected.direct) expect(direct.err).not.toContain("Executing proxy command");
      else expect(direct.err).toContain("Executing proxy command");
    }, 120_000);

    it("port: forward and a preview carry bytes both ways, HTTP and a WebSocket, and refuse what they should", async () => {
      const alice = api(s.broker.url, TOKENS.alice);
      // forward: the echo runtime on 8080, through a local listener.
      const local = await freePort();
      const forward = spawn(process.execPath, [CLI, "port", "forward", name(), "8080", "--local-port", String(local)], { env: s.cliEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
      let forwardErr = "";
      forward.stderr!.on("data", (chunk) => (forwardErr += chunk));
      await until("the forward's listener", () => /Forwarding localhost/.test(forwardErr), 30_000);
      const body = Buffer.alloc(2_000_000);
      for (let i = 0; i < body.length; i++) body[i] = (i * 7) % 256;
      const posted = await fetch(`http://127.0.0.1:${local}/echo`, { method: "POST", body });
      expect(Buffer.from(await posted.arrayBuffer()).equals(body)).toBe(true);
      expect(await echoOver(`ws://127.0.0.1:${local}/`, {}, "over a forward")).toBe("over a forward");
      const before = expected.activityMtime?.(s) ?? 0;
      forward.kill("SIGINT");
      expect(await new Promise((resolve) => forward.on("close", resolve))).toBe(0);
      if (expected.activityMtime) expect(expected.activityMtime(s)!).toBeGreaterThanOrEqual(before);

      // A preview through the gateway: the URL hangar port preview prints, a token as the console gets one.
      const previewed = await hangar(s, ["port", "preview", name(), "8080", "--json"]);
      expect(previewed.code, previewed.err).toBe(0);
      const url = (JSON.parse(previewed.out) as { url: string }).url;
      expect(url).toBe(`${s.gateway.url.replace("0.0.0.0", "127.0.0.1")}/e/${s.env.envId}/p8080/`);
      const connected = await alice<{ endpoints: { token: string }[] }>("POST", `/v1/environments/${s.env.envId}:connect`, { runtime: "p8080" });
      const token = connected.body.endpoints[0]!.token;
      const seen = (await (await fetch(`${url}hangar-request?hangar_token=${token}`)).json()) as { headers: Record<string, string> };
      expect(seen.headers).toMatchObject({ host: "localhost:8080", "x-hangar-user": "alice" });
      const echoed = await fetch(url, { method: "POST", headers: { "x-hangar-token": token }, body });
      expect(Buffer.from(await echoed.arrayBuffer()).equals(body)).toBe(true);
      expect(await echoOver(url.replace(/^http/, "ws"), { "x-hangar-token": token }, "through a preview")).toBe("through a preview");

      // Refusals: no token, someone else, the control runtime's token, and a port that is not exposed.
      const none = await fetch(url);
      expect([none.status, none.headers.get("x-hangar-gateway")]).toEqual([401, "token-rejected"]);
      expect((await api(s.broker.url, TOKENS.bob)("POST", `/v1/environments/${s.env.envId}:connect`, { runtime: "p8080" })).status).toBe(404);
      const control = (await alice<{ endpoints: { token: string }[] }>("POST", `/v1/environments/${s.env.envId}:connect`, { runtime: "control" })).body.endpoints[0]!.token;
      expect((await fetch(url, { headers: { "x-hangar-token": control } })).status).toBe(401);
      expect((await alice("POST", `/v1/environments/${s.env.envId}:connect`, { runtime: "p8081" })).status).toBe(404);
      const own = await hangar(s, ["port", "preview", name(), "7022"]);
      expect(own.code).toBe(1);
      expect(own.err).toContain("port 7022 is the control runtime's own and cannot be exposed");

      // A port with nothing listening: the preview says so, and so does a forward.
      expect((await hangar(s, ["port", "preview", name(), "8099"])).code).toBe(0);
      const closedToken = (await alice<{ endpoints: { token: string }[] }>("POST", `/v1/environments/${s.env.envId}:connect`, { runtime: "p8099" })).body.endpoints[0]!.token;
      const closed = await fetch(`${s.gateway.url.replace("0.0.0.0", "127.0.0.1")}/e/${s.env.envId}/p8099/`, { headers: { "x-hangar-token": closedToken } });
      expect([closed.status, closed.headers.get("x-hangar-gateway")]).toEqual([502, "port-unavailable"]);

      // Closed: no more tokens for it.
      expect((await hangar(s, ["port", "close", name(), "8080"])).code).toBe(0);
      expect((await alice("POST", `/v1/environments/${s.env.envId}:connect`, { runtime: "p8080" })).status).toBe(404);
      const listed = await hangar(s, ["port", "list", name(), "--json"]);
      expect((JSON.parse(listed.out) as { items: { port: number }[] }).items.map((p) => p.port)).toEqual([8099]);
    }, 120_000);

    it.skipIf(!expected.activityMtime)("a running command touches the busy signal", async () => {
      const before = expected.activityMtime!(s) ?? 0;
      await Bun.sleep(1100);
      const result = await hangar(s, ["run", name(), "--", "sleep", "1"]);
      expect(result.code).toBe(0);
      expect(expected.activityMtime!(s)).toBeGreaterThan(before);
    }, 30_000);

    it("a rename reaches the running environment at once", async () => {
      const alice = api(s.broker.url, TOKENS.alice);
      const renamed = `${prefix}-r`.slice(0, 20);
      expect((await alice("PATCH", `/v1/environments/${s.env.envId}`, { name: renamed })).status).toBe(200);
      s.env = { ...s.env, name: renamed };
      const result = await hangar(s, ["run", renamed, "--", "sh", "-c", 'echo "$HANGAR_ENV_NAME"; sh -lc \'echo "$HANGAR_ENV_NAME"\'']);
      expect(result.out).toBe(`${renamed}\n${renamed}\n`);
    }, 30_000);
  });
}

const sshdSpec = { image: SSHD_IMAGE, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" } };

describe.skipIf(!dockerOk)("on docker", () => {
  const containerOf = (s: System) => `${prefix}-d-${s.env.envId}`;
  checks(
    "docker",
    () => system(inProcessClient(dockerProvider({ namePrefix: `${prefix}-d`, bundleDir, networks: { e2e: "bridge" } }, { logger: silentLogger })), sshdSpec, ["sshd", "echo"]),
    {
      user: "dev",
      uid: "1000",
      sshd: "runtime",
      activityMtime: (s) => {
        const r = spawnSync("docker", ["exec", containerOf(s), "stat", "-c", "%Y", "/run/hangar/activity/control"], { encoding: "utf8" });
        return r.status === 0 ? Number(r.stdout.trim()) * 1000 : undefined;
      },
    },
  );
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
  }, 300_000);
  checks(
    "ssh",
    () =>
      system(
        inProcessClient(
          sshProvider(
            {
              hosts: [{ name: "a", address: "127.0.0.1", port, user: "root", identityFile, bin: "docker", publishHost: "127.0.0.1" }],
              bundleDir,
              knownHostsFile: knownHosts,
              controlDir: join(dir, "cm"),
              namePrefix: `${prefix}-s`,
              networks: { e2e: "bridge" },
              caKey: join(dir, "ca"),
            },
            { logger: silentLogger },
          ),
        ),
        sshdSpec,
        ["sshd", "echo"],
      ),
    { user: "dev", uid: "1000", sshd: "runtime", direct: true },
  );
});

/** The kubernetes provider with each pod's control port forwarded to this machine, where the gateway runs. */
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
      } as never,
      client: kube,
    }),
  );
  const forwards = new Map<string, { port: number; child: ChildProcess }>();
  afterAll(() => {
    for (const { child } of forwards.values()) child.kill();
  });
  const forward = async (envId: string): Promise<number> => {
    const known = forwards.get(envId);
    if (known && known.child.exitCode === null) return known.port;
    const child = spawn("kubectl", ["--kubeconfig", kubeconfig!, "-n", namespace, "port-forward", `pod/hangar-${envId}`, ":7022"], { stdio: ["ignore", "pipe", "pipe"] });
    const port = await new Promise<number>((resolve, reject) => {
      child.stdout!.on("data", (chunk) => {
        const match = /127\.0\.0\.1:(\d+)/.exec(String(chunk));
        if (match) resolve(Number(match[1]));
      });
      child.once("exit", (code) => reject(new Error(`kubectl port-forward exited ${code}`)));
    });
    forwards.set(envId, { port, child });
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

describe.skipIf(!kubeconfig || !process.env.HANGAR_TEST_SSHD_IMAGE)("on kubernetes, restricted", () => {
  checks("kubernetes restricted, uid 1000 in the image's passwd", () => system(kubernetesClient(), sshdSpec, ["control", "echo"]), { user: "dev", uid: "1000", sshd: "user" });
  checks(
    "kubernetes restricted, an assigned uid with no passwd entry",
    () => system(kubernetesClient(), { image: PLAIN_IMAGE, remoteUser: "dev", hostRequirements: { cpus: 0.5, memory: "512mb", storage: "1gb" } }, ["control", "echo"]),
    { user: "nameless", uid: "1000", sshd: "none" },
  );
});

