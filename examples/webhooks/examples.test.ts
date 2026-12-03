import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync, type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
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
 * signature are refused too. Go builds with a cache of its own, removed afterwards.
 */

const go = [process.env.GO, "go", "/usr/local/go/bin/go"].find((bin) => bin && spawnSync(bin, ["version"], { stdio: "ignore" }).status === 0);
const python = ["python3", "/usr/local/bin/python3"].find((bin) => spawnSync(bin, ["-c", "import sys; assert sys.version_info >= (3, 10)"]).status === 0);
const goCache = mkdtempSync(join(tmpdir(), "hangar-go-cache-"));

const RECEIVERS: { name: string; argv?: string[] }[] = [
  { name: "TypeScript", argv: [process.execPath, join(import.meta.dir, "verify.ts")] },
  { name: "Python", ...(python ? { argv: [python, "-B", join(import.meta.dir, "verify.py")] } : {}) },
  { name: "Go", ...(go ? { argv: [go, "run", join(import.meta.dir, "verify.go")] } : {}) },
];

let broker: Awaited<ReturnType<typeof testBroker>>;
const children: ChildProcess[] = [];

beforeAll(async () => {
  broker = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: { webhooks: { allowPrivate: ["127.0.0.1/32"] } } });
});

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await broker.close();
  // Go's build cache is written read-only.
  spawnSync("chmod", ["-R", "u+w", goCache]);
  rmSync(goCache, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

/** Starts a receiver and answers what it printed so far, once it listens. */
async function start(argv: string[], secret: string, port: number): Promise<{ output: () => string }> {
  const child = spawn(argv[0]!, argv.slice(1), {
    env: { ...process.env, HANGAR_WEBHOOK_SECRET: secret, PORT: String(port), GOCACHE: goCache, GOTOOLCHAIN: "local", GOFLAGS: "-mod=mod", GO111MODULE: "auto", GOPATH: join(goCache, "path") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  child.stderr!.on("data", (chunk) => (out += chunk));
  const deadline = Date.now() + 120_000;
  while (!out.includes("listening")) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`${argv.join(" ")} did not start: ${out}`);
    await Bun.sleep(50);
  }
  return { output: () => out };
}

/** Waits for the receiver to print `line` (its output comes through a pipe, a moment after its answer). */
async function printed(running: { output: () => string }, line: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!running.output().includes(line)) {
    if (Date.now() > deadline) expect(running.output()).toContain(line);
    await Bun.sleep(20);
  }
}

describe("the webhook verification examples", () => {
  for (const receiver of RECEIVERS) {
    it.skipIf(!receiver.argv)(`${receiver.name}: accepts the broker's deliveries, and refuses a wrong secret, a replay and a malformed signature`, async () => {
      const alice = broker.as(TOKENS.alice);
      const port = await freePort();
      const url = `http://127.0.0.1:${port}/hangar`;
      const { body: hook } = await alice<WebhookCreated>("POST", "/v1/webhooks", { url, events: ["env.ready"] });
      const running = await start(receiver.argv!, hook.secret, port);

      const accepted = await alice<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`);
      expect(accepted.body, running.output()).toMatchObject({ state: "delivered", statusCode: 204 });
      await printed(running, "event webhook.test evt-");

      // The secret rotated, the receiver still holding the old one: refused, and the broker logs why.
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
      const fresh = await fetch(url, { method: "POST", headers: { "x-hangar-signature": webhookSignature(hook.secret, Math.floor(Date.now() / 1000), body) }, body });
      expect(fresh.status).toBe(204);
      await printed(running, "event env.ready evt-replayed");
    }, 180_000);
  }
});
