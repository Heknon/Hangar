import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync, type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcessClient } from "../../packages/provider-kit/src/index.ts";
import { memoryProvider } from "../../providers/memory/src/index.ts";
import { webhookSignature } from "../../apps/broker/src/broker/webhooks.ts";
import { testBroker, TOKENS } from "../../apps/broker/src/testkit.ts";
import type { WebhookCreated, WebhookDelivery } from "../../packages/protocol/src/index.ts";

/**
 * The verification examples (verify.ts, verify.py, verify.go), each run as the receiver it is, behind a real broker:
 * a test delivery is accepted, one after the secret is rotated is refused, and a replay of an old one and a malformed
 * signature are refused too. The Go one is built first (`go build -o`) and run as that binary, so stopping it stops
 * the receiver itself (`go run` would leave its child listening). Each receiver runs in a process group of its own,
 * stopped whole once its test is done, and the build, its cache and its temporary files are in one directory,
 * removed afterwards.
 */

const go = [process.env.GO, "go", "/usr/local/go/bin/go"].find((bin) => bin && spawnSync(bin, ["version"], { stdio: "ignore" }).status === 0);
const python = ["python3", "/usr/local/bin/python3"].find((bin) => spawnSync(bin, ["-c", "import sys; assert sys.version_info >= (3, 10)"]).status === 0);
const work = mkdtempSync(join(tmpdir(), "hangar-webhook-examples-"));
const goEnv = { GOCACHE: join(work, "cache"), GOTMPDIR: work, GOPATH: join(work, "path"), GOTOOLCHAIN: "local", GOFLAGS: "-mod=mod", GO111MODULE: "auto" };
const goBinary = join(work, "verify-go");

const RECEIVERS: { name: string; argv?: string[] }[] = [
  { name: "TypeScript", argv: [process.execPath, join(import.meta.dir, "verify.ts")] },
  { name: "Python", ...(python ? { argv: [python, "-B", join(import.meta.dir, "verify.py")] } : {}) },
  { name: "Go", ...(go ? { argv: [goBinary] } : {}) },
];

let broker: Awaited<ReturnType<typeof testBroker>>;
const children: ChildProcess[] = [];
/** Where each receiver listened: nothing may answer there once its test is over. */
const ports: number[] = [];

beforeAll(async () => {
  // Three examples' test deliveries, all alice's: more than the default limit of tests per owner a minute.
  broker = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: { webhooks: { allowPrivate: ["127.0.0.1/32"], testsPerMinute: 60 } } });
  if (go) {
    const built = spawnSync(go, ["build", "-o", goBinary, join(import.meta.dir, "verify.go")], { env: { ...process.env, ...goEnv }, encoding: "utf8" });
    if (built.status !== 0) throw new Error(`go build verify.go: ${built.stderr}`);
  }
}, 180_000);

afterAll(async () => {
  await Promise.all(children.map(stop));
  await broker.close();
  // Go's build cache is written read-only.
  spawnSync("chmod", ["-R", "u+w", work]);
  rmSync(work, { recursive: true, force: true });
});

/** Stops a receiver and anything it started (its process group), and waits for it to be gone. */
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
  await exited;
}

/** Whether anything accepts a connection at `port` on loopback. */
const listening = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), done(true)));
    socket.once("error", () => done(false));
  });

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

/** Starts a receiver and answers what it printed so far, once it listens. */
async function start(argv: string[], secret: string, port: number): Promise<{ output: () => string; child: ChildProcess }> {
  const child = spawn(argv[0]!, argv.slice(1), {
    env: { ...process.env, ...goEnv, HANGAR_WEBHOOK_SECRET: secret, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(child);
  ports.push(port);
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  child.stderr!.on("data", (chunk) => (out += chunk));
  const deadline = Date.now() + 120_000;
  while (!out.includes("listening")) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`${argv.join(" ")} did not start: ${out}`);
    await Bun.sleep(50);
  }
  return { output: () => out, child };
}

/** Waits for the receiver to print `line` (its output comes through a pipe, a moment after its answer), `times` times. */
async function printed(running: { output: () => string }, line: string, times = 1): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (running.output().split(line).length - 1 < times) {
    if (Date.now() > deadline) expect(running.output().split(line).length - 1, running.output()).toBeGreaterThanOrEqual(times);
    await Bun.sleep(20);
  }
}

describe("the webhook verification examples", () => {
  for (const receiver of RECEIVERS) {
    it.skipIf(!receiver.argv)(`${receiver.name}: accepts the broker's deliveries (through a rotation), and refuses a wrong secret, a replay and a malformed signature`, async () => {
      const alice = broker.as(TOKENS.alice);
      const port = await freePort();
      const url = `http://127.0.0.1:${port}/hangar`;
      const { body: hook } = await alice<WebhookCreated>("POST", "/v1/webhooks", { url, events: ["env.ready"] });
      const running = await start(receiver.argv!, hook.secret, port);
      try {
        await exercise(alice, hook, url, running);
      } finally {
        await stop(running.child);
      }
      await alice("DELETE", `/v1/webhooks/${hook.id}`);
    }, 180_000);
  }

  it("leave no receiver running once their tests are done", async () => {
    expect(ports.length).toBeGreaterThan(0);
    expect(await Promise.all(ports.map(async (port) => [port, await listening(port)]))).toEqual(ports.map((port) => [port, false]));
  });
});

/**
 * What each receiver is put through: a delivery; one after the secret rotated (the old one still signs, beside the
 * new); one after a second rotation (the receiver's secret no longer signs); a replay; a malformed signature; and a
 * header with two v1= of which only the second is the receiver's.
 */
async function exercise(alice: ReturnType<typeof broker.as>, hook: WebhookCreated, url: string, running: { output: () => string }): Promise<void> {
  const accepted = await alice<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`);
  expect(accepted.body, running.output()).toMatchObject({ state: "delivered", statusCode: 204 });
  await printed(running, "event webhook.test evt-");

  // Rotated, the receiver still holding the old secret: still accepted, as the old one signs too for a day.
  const rotated = await alice<WebhookCreated>("POST", `/v1/webhooks/${hook.id}:rotate`);
  expect(rotated.body.previousSecretExpiresAt).toBeString();
  const overlapping = await alice<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`);
  expect(overlapping.body, running.output()).toMatchObject({ state: "delivered", statusCode: 204 });
  await printed(running, "event webhook.test evt-", 2);

  // Rotated again: the receiver's secret is two rotations old and signs nothing. Refused, and the broker logs why.
  await alice("POST", `/v1/webhooks/${hook.id}:rotate`);
  const refused = await alice<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`);
  expect(refused.body).toMatchObject({ statusCode: 401, error: "status" });
  await printed(running, "refused: bad signature");

  // A delivery signed rightly, but ten minutes ago: a replay.
  const body = JSON.stringify({ id: "evt-replayed", type: "env.ready", createdAt: new Date().toISOString(), owner: "alice", data: {} });
  const old = Math.floor(Date.now() / 1000) - 600;
  const replay = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-hangar-signature": webhookSignature(hook.secret, old, body) }, body });
  expect(replay.status).toBe(401);
  await printed(running, "refused: too old");
  const malformed = await fetch(url, { method: "POST", headers: { "x-hangar-signature": "t=now,v1=zz" }, body });
  expect(malformed.status).toBe(401);
  await printed(running, "refused: malformed signature");
  // The same body signed now, with the secret the receiver holds, is accepted: only its age was wrong.
  // Signed now with a secret the receiver does not hold and the one it does, as during a rotation: accepted.
  const fresh = await fetch(url, { method: "POST", headers: { "x-hangar-signature": webhookSignature([rotated.body.secret, hook.secret], Math.floor(Date.now() / 1000), body) }, body });
  expect(fresh.status).toBe(204);
  await printed(running, "event env.ready evt-replayed");
}
