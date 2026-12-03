import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy } from "../packages/protocol/src/index.ts";
import { inProcessClient } from "../packages/provider-kit/src/index.ts";
import { silentLogger } from "../packages/telemetry/src/index.ts";
import { buildBundle } from "../packages/bundle/src/build.ts";
import { dockerProvider } from "../providers/docker/src/index.ts";
import { GatewayFileConfig } from "../apps/broker/src/config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../apps/broker/src/server.ts";
import { GATEWAY_SECRET, tempDir, testConfig, testDb, TOKENS } from "../apps/broker/src/testkit.ts";
import { Hangar, verifyWebhook, type WebhookEvent } from "../packages/sdk/src/index.ts";

/**
 * Both SDKs end to end on the docker provider, with the real bundle: an environment made, waited for, a command run
 * in it, a port exposed, a named snapshot, paused, resumed and deleted, and a webhook that hears each of those and
 * verifies every delivery's signature. The TypeScript SDK runs here; the Python SDK runs the same story as its own
 * process (sdks/python/tests/e2e_docker.py).
 */

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const python = ["python3", "/usr/local/bin/python3"].find((bin) => spawnSync(bin, ["-c", "import sys; assert sys.version_info >= (3, 11)"]).status === 0);
const prefix = `w6-5-sdk-${randomBytes(3).toString("hex")}`;
const IMAGE = "mirror.gcr.io/library/debian:bookworm-slim";
const dir = mkdtempSync(join(tmpdir(), "hangar-sdk-e2e-"));
let broker: RunningBroker;
let gateway: RunningGateway;
let receiver: Server;
let hookUrl = "";
const received: { path: string; signature: string; body: string }[] = [];

beforeAll(async () => {
  if (!dockerOk) return;
  const bundleDir = (await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: join(dir, "bundle") })).root;
  receiver = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => (received.push({ path: req.url ?? "", signature: String(req.headers["x-hangar-signature"]), body }), res.writeHead(200).end()));
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hangar`;
  const freePort = () =>
    new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => done(port));
      });
    });
  // Commands run through the gateway, as they do in a deployment; the environment reaches the broker (to upload a
  // snapshot) on Docker's bridge.
  const [gatewayPort, brokerPort] = [await freePort(), await freePort()];
  const bridge = spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).stdout.trim();
  broker = await startBroker(testConfig(tempDir(), {
    listen: { host: "0.0.0.0", port: brokerPort },
    environmentBrokerUrl: `http://${bridge}:${brokerPort}`,
    gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
    webhooks: { allowPrivate: ["127.0.0.1/32"] }, background: { webhookSeconds: 1 },
  }), {
    db: testDb(),
    providers: { local: inProcessClient(dockerProvider({ namePrefix: prefix, bundleDir, networks: { e2e: "bridge" } }, { logger: silentLogger })) },
    policy: Policy.parse({ apiVersion: "hangar/1", kind: "Policy", images: { allow: ["**"] }, networkProfiles: { e2e: { egress: ["**"], default: true } }, snapshots: { enabled: true }, limits: { perUser: { running: 4, total: 8 } } }),
    templates: new Map([["default", { name: "default", spec: { image: IMAGE } }]]),
    reaper: false,
    logger: silentLogger,
  });
  gateway = await startGateway(GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url } }), { logger: silentLogger });
}, 900_000);

afterAll(async () => {
  await gateway?.close();
  await broker?.close();
  receiver?.close();
  if (dockerOk) {
    const ids = spawnSync("docker", ["ps", "-aq", "--filter", `name=${prefix}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (ids.length) spawnSync("docker", ["rm", "-f", "-v", ...ids]);
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${prefix}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (volumes.length) spawnSync("docker", ["volume", "rm", "-f", ...volumes]);
  }
  rmSync(dir, { recursive: true, force: true });
});

async function until<T>(what: string, check: () => T | undefined, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

describe.skipIf(!dockerOk)("the SDKs on docker", () => {
  it("TypeScript: creates, runs, previews, snapshots, pauses, resumes and deletes, hearing each by webhook", async () => {
    const hangar = new Hangar({ url: broker.url, token: TOKENS.alice });
    const hook = await hangar.webhooks.create({ url: `${hookUrl}/ts`, events: ["env.ready", "env.paused", "env.resumed", "env.snapshot", "env.deleted"] });
    const events = () => received.filter((each) => each.path === "/hangar/ts" && each.body.includes('"sdk-ts"')).map((each) => verifyWebhook({ secret: hook.secret, signature: each.signature, body: each.body }));
    const seen = (type: string) => until(type, () => events().find((event: WebhookEvent) => event.type === type));

    const env = await hangar.environments.create({ name: "sdk-ts", template: "default", runtimes: ["echo"] });
    expect((await hangar.environments.waitFor(env.envId, "ready", { timeoutMs: 300_000 })).state).toBe("ready");
    expect((await seen("env.ready")).data).toMatchObject({ environment: { envId: env.envId, name: "sdk-ts", provider: "local" } });

    const run = await hangar.environments.run(env.envId, ["sh", "-c", "echo hello from $(uname -s); echo oops >&2; exit 3"]);
    expect(run).toMatchObject({ exitCode: 3, stdout: "hello from Linux\n", stderr: "oops\n" });

    const port = await hangar.environments.preview(env.envId, 8080);
    expect(port).toMatchObject({ port: 8080, visibility: "private", source: "user" });
    expect((await hangar.environments.ports(env.envId)).map((each) => each.port)).toContain(8080);

    const snapshot = await hangar.environments.snapshot(env.envId, { name: "before-pause" });
    expect(snapshot.name).toBe("before-pause");
    expect((await hangar.environments.snapshots(env.envId)).map((each) => each.name)).toContain("before-pause");
    await seen("env.snapshot");

    await hangar.environments.pause(env.envId);
    await hangar.environments.waitFor(env.envId, "paused", { timeoutMs: 120_000 });
    await seen("env.paused");
    await hangar.environments.resume(env.envId);
    await hangar.environments.waitFor(env.envId, "ready", { timeoutMs: 300_000 });
    await seen("env.resumed");
    expect((await hangar.environments.run(env.envId, ["true"])).exitCode).toBe(0);

    await hangar.environments.delete(env.envId);
    expect((await seen("env.deleted")).data).toMatchObject({ reason: "user" });
    expect((await hangar.webhooks.deliveries(hook.id)).every((each) => each.state === "delivered")).toBe(true);
  }, 900_000);

  it.skipIf(!python)("Python: the same, from its own process", async () => {
    const child = Bun.spawn([python!, "-B", "tests/e2e_docker.py"], {
      cwd: join(import.meta.dir, "../sdks/python"),
      env: { ...process.env, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, HANGAR_HOOK_URL: `${hookUrl}/py` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${out}\n${err}`).toBe(0);
    const secret = /^secret (\S+)$/m.exec(out)![1]!;
    const events = received.filter((each) => each.path === "/hangar/py").map((each) => verifyWebhook({ secret, signature: each.signature, body: each.body }).type);
    for (const type of ["env.ready", "env.paused", "env.resumed", "env.deleted"] as const) expect(events).toContain(type);
    expect(out).toContain("run 3 'hello from Linux\\n' 'oops\\n'");
  }, 900_000);
});
