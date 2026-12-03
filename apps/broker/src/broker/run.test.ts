import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { exportJWK, generateKeyPair } from "jose";
import { HangarError, PROTOCOL, RunEvent, type ControlOpenInput } from "@hangar/protocol";
import { openControl } from "@hangar/core";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { assertionVerifier, startControl, type ControlServer } from "../../../../packages/bundle/src/control/server.ts";
import { GatewayFileConfig } from "../config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../server.ts";
import { GATEWAY_SECRET, principal, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS, shareEnv } from "../testkit.ts";
import type { Db } from "./db.ts";

/**
 * The control runtime end to end without a container: the broker, a real gateway, and for each environment
 * the real control server (the bundle's), which the memory provider's connect points at.
 */

const decoder = new TextDecoder();
const dir = mkdtempSync(join(tmpdir(), "hangar-run-"));
const controls = new Map<string, ControlServer>();
let broker: RunningBroker;
let gateway: RunningGateway;
let db: Db;
const memory = memoryProvider({ readyAfterMs: 0 });

/** Failures to switch on: the provider's status, or its pause, throws. */
/** How many status calls the provider was given, per environment. */
const statusCalls = new Map<string, number>();
const faults = { status: false, pause: false, listOmits: new Set<string>(), noControl: new Set<string>(), slowStatus: new Set<string>(), deadControl: new Set<string>() };
const withControl = {
  ...memory,
  async status(request: Parameters<typeof memory.status>[0]) {
    if (faults.status) throw new HangarError("backend_unavailable", "the backend is down");
    statusCalls.set(request.envId, (statusCalls.get(request.envId) ?? 0) + 1);
    if (faults.slowStatus.has(request.envId)) await Bun.sleep(30_000);
    return memory.status(request);
  },
  /** A list that leaves some out, as one over hosts that did not all answer. */
  async list(request: Parameters<typeof memory.list>[0]) {
    const { items } = await memory.list(request);
    return { items: items.filter((item) => !faults.listOmits.has(item.envId)) };
  },
  async pause(request: Parameters<typeof memory.pause>[0]) {
    if (faults.pause) throw new HangarError("backend_unavailable", "the backend is down");
    return memory.pause(request);
  },
  async connect(request: Parameters<typeof memory.connect>[0]) {
    const { endpoints } = await memory.connect(request);
    // One made before every environment had a control runtime: its provider publishes none.
    if (faults.noControl.has(request.envId)) return { endpoints: endpoints.filter((e) => e.runtime !== "control") };
    // A control runtime that is down: nothing listens where the provider says it is.
    if (faults.deadControl.has(request.envId)) return { endpoints: [...endpoints.filter((e) => e.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: "http://127.0.0.1:9" }] };
    let control = controls.get(request.envId);
    if (!control) {
      control = startControl({
        port: 0,
        hostname: "127.0.0.1",
        verify: assertionVerifier({ issuer: "https://hangar.test", audience: request.envId, keys: broker.broker.signer.jwks.keys }),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, HANGAR_ENV_NAME: "before" },
        cwd: dir,
        shell: "/bin/sh",
        stateDir: join(dir, request.envId),
      });
      controls.set(request.envId, control);
    }
    return { endpoints: [...endpoints.filter((e) => e.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: `http://127.0.0.1:${control.port}` }] };
  },
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  const gatewayPort = await freePort();
  db = testDb();
  broker = await startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${gatewayPort}` }), {
    db,
    providers: { local: inProcessClient(withControl) },
    policy: testPolicy({ running: 100, total: 100 }),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
  });
  gateway = await startGateway(
    GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url } }),
    { logger: silentLogger },
  );
});

afterAll(async () => {
  for (const control of controls.values()) await control.stop();
  await gateway.close();
  await broker.close();
});

const alice = principal("alice");
const create = async () => (await broker.broker.create(alice, { runtimes: ["echo"] })).envId;

async function runOver(envId: string, body: unknown, token = TOKENS.alice) {
  const response = await fetch(`${broker.url}/v1/environments/${envId}:run`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) return { status: response.status, error: ((await response.json()) as { error: { code: string; message: string } }).error, events: [] };
  const events = (await response.text()).trim().split("\n").map((line) => RunEvent.parse(JSON.parse(line)));
  const text = (channel: "stdout" | "stderr") =>
    events.filter((e): e is Extract<RunEvent, { channel: "stdout" | "stderr" }> => e.channel === channel).map((e) => Buffer.from(e.data, "base64").toString("utf8")).join("");
  return { status: response.status, type: response.headers.get("content-type"), events, stdout: text("stdout"), stderr: text("stderr"), exit: events.at(-1) };
}

describe("POST /v1/environments/{id}:run", () => {
  it("runs a command as the environment's user and streams its output, the exit code last", async () => {
    const envId = await create();
    const result = await runOver(envId, { argv: ["sh", "-c", "echo hello; echo oops >&2; read x || echo no-stdin; exit 4"] });
    expect(result.status).toBe(200);
    expect(result.type).toBe("application/x-ndjson");
    expect(result.stdout).toBe("hello\nno-stdin\n");
    expect(result.stderr).toBe("oops\n");
    expect(result.exit).toEqual({ channel: "exit", code: 4 });
  });

  it("takes the environment's name and checks who may run, like every environment route", async () => {
    const envId = await create();
    const { name } = await broker.broker.get(alice, envId);
    expect((await runOver(name, { argv: ["true"] })).exit).toEqual({ channel: "exit", code: 0 });
    const bob = await runOver(envId, { argv: ["true"] }, TOKENS.bob);
    expect(bob.status).toBe(404);
    expect((await runOver(envId, { argv: [] })).status).toBe(400);
    const nowhere = await runOver(envId, { argv: ["true"], cwd: "/no/such/place" });
    expect(nowhere.error?.message).toContain("does not exist");
  });

  it("holds output for a caller that does not read it to a bound, and the command waits", async () => {
    const envId = await create();
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    // 1.5 GB of output, and a caller that reads none of it for four seconds.
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = httpRequest(`${broker.url}/v1/environments/${envId}:run`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json" } }, resolve);
      req.on("error", reject);
      req.end(JSON.stringify({ argv: ["sh", "-c", "head -c 1500000000 /dev/zero"] }));
    });
    response.pause();
    await Bun.sleep(4000);
    Bun.gc(true);
    const grown = process.memoryUsage().rss - before;
    response.destroy();
    expect(grown).toBeLessThan(200 << 20);
  }, 20_000);

  it("upgrades to a WebSocket that runs with stdin and signals, and nothing but run", async () => {
    const envId = await create();
    const ws = (open: ControlOpenInput) => {
      const seen = { stdout: "", exit: undefined as number | undefined, error: undefined as string | undefined };
      const connection = openControl({
        url: `${broker.url}/v1/environments/${envId}:run`,
        open,
        headers: { authorization: `Bearer ${TOKENS.alice}` },
        handlers: { stdout: (d) => (seen.stdout += decoder.decode(d)), exit: (e) => (seen.exit = e.code), error: (e) => (seen.error = e.message) },
      });
      return { seen, connection };
    };
    const cat = ws({ type: "run", argv: ["cat"] });
    cat.connection.write("through the broker\n");
    cat.connection.closeStdin();
    await cat.connection.closed;
    expect(cat.seen).toMatchObject({ stdout: "through the broker\n", exit: 0 });

    const sleeper = ws({ type: "run", argv: ["sleep", "30"] });
    await Bun.sleep(300);
    sleeper.connection.signal("INT");
    await sleeper.connection.closed;
    expect(sleeper.seen.exit).toBe(130);

    const shell = ws({ type: "shell", cols: 80, rows: 24 });
    await shell.connection.closed;
    expect(shell.seen.error).toContain("may only run commands");
  });
});

describe("a broker that cannot reach the public gateway name (host routing)", () => {
  it("dials gatewayInternalUrl, and without it says what to set", async () => {
    const port = await freePort();
    const closed = await freePort();
    const start = (internal: boolean) =>
      startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${closed}`, gatewayHostSuffix: "envs.invalid", ...(internal ? { gatewayInternalUrl: `http://127.0.0.1:${port}` } : {}) }), {
        db: testDb(),
        providers: { local: inProcessClient(withControl) },
        policy: testPolicy({ running: 5, total: 5 }),
        templates: testTemplates(),
        reaper: false,
        logger: silentLogger,
      });
    for (const internal of [true, false]) {
      const other = await start(internal);
      const gw = await startGateway(
        GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gatewayHostSuffix: "envs.invalid", gateway: { listen: { host: "127.0.0.1", port }, brokerUrl: other.url } }),
        { logger: silentLogger },
      );
      try {
        const { envId } = await other.broker.create(alice, { runtimes: ["echo"] });
        // The control servers here verify against the first broker's keys: give this environment its own.
        const control = startControl({ port: 0, hostname: "127.0.0.1", verify: assertionVerifier({ issuer: "https://hangar.test", audience: envId, keys: other.broker.signer.jwks.keys }), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: dir, shell: "/bin/sh" });
        controls.set(envId, control);
        const response = await fetch(`${other.url}/v1/environments/${envId}:run`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json" }, body: JSON.stringify({ argv: ["echo", "inside"] }) });
        const text = await response.text();
        if (internal) expect(text).toContain('"channel":"exit","code":0');
        else expect([response.status, text]).toEqual([503, expect.stringContaining(`the broker could not reach the gateway at ${envId}--control.envs.invalid:${closed}; if the broker cannot reach the gateway there, set gatewayInternalUrl`)]);
      } finally {
        await gw.close();
        await other.close();
      }
    }
  }, 30_000);

  it("puts a failure down to the gateway or the runtime only when they wrote the answer", async () => {
    // Something in front of the gateway (an ingress) that answers 502 itself, and a port that does not speak TLS.
    const ingress = createServer((socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
    await new Promise<void>((resolve) => ingress.listen(0, "127.0.0.1", resolve));
    const ingressPort = (ingress.address() as AddressInfo).port;
    // A gateway that checks tokens against another broker's keys than the one that signs them.
    const gwPort = await freePort();
    const mismatched = await startGateway(
      GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gatewayHostSuffix: "envs.invalid", gateway: { listen: { host: "127.0.0.1", port: gwPort }, brokerUrl: broker.url } }),
      { logger: silentLogger },
    );
    const cases: [string, string, (message: string) => void][] = [
      [`http://127.0.0.1:${ingressPort}`, "ingress", (message) => {
        expect(message).toContain(`the broker could not reach the gateway at 127.0.0.1:${ingressPort} (something there that is not Hangar's gateway answered 502)`);
        expect(message).not.toContain("control runtime");
      }],
      [`https://127.0.0.1:${ingressPort}`, "tls", (message) => expect(message).toContain(`the broker could not reach the gateway at 127.0.0.1:${ingressPort}`)],
      [`http://127.0.0.1:${gwPort}`, "keys", (message) => expect(message).toContain("did not accept the broker's token: it checks tokens against the broker's signing keys")],
    ];
    try {
      for (const [internal, label, check] of cases) {
        const other = await startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${gwPort}`, gatewayHostSuffix: "envs.invalid", gatewayInternalUrl: internal }), {
          db: testDb(),
          providers: { local: inProcessClient(withControl) },
          policy: testPolicy({ running: 5, total: 5 }),
          templates: testTemplates(),
          reaper: false,
          logger: silentLogger,
        });
        try {
          const { envId } = await other.broker.create(alice, { runtimes: ["echo"] });
          const response = await fetch(`${other.url}/v1/environments/${envId}:run`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json" }, body: JSON.stringify({ argv: ["true"] }) });
          const body = (await response.json()) as { error: { code: string; message: string } };
          // Never the user's sign-in: a 401 here would send the CLI to log in again.
          expect([label, response.status, body.error.code]).toEqual([label, 503, "backend_unavailable"]);
          check(body.error.message);
        } finally {
          await other.close();
        }
      }
    } finally {
      await mismatched.close();
      ingress.close();
    }
    // A control runtime given other keys than the broker's: its own refusal, through the real gateway.
    const envId = await create();
    const { publicKey } = await generateKeyPair("ES256");
    const stale = { ...(await exportJWK(publicKey)), kid: "stale", alg: "ES256" };
    controls.set(envId, startControl({ port: 0, hostname: "127.0.0.1", verify: assertionVerifier({ issuer: "https://hangar.test", audience: envId, keys: [stale] }), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: dir, shell: "/bin/sh" }));
    const result = await runOver(envId, { argv: ["true"] });
    expect([result.status, result.error?.code]).toEqual([503, "backend_unavailable"]);
    expect(result.error?.message).toContain("the environment's control runtime did not accept the broker's token");
  }, 30_000);
});

describe("ssh addresses from a user's own provider", () => {
  it("are handed to its owner only when they need a local command or a jump host; a sharee gets the tunnel and a note", async () => {
    const { envId } = await broker.broker.create(alice, { runtimes: ["echo"] });
    await shareEnv(broker.broker.store, envId, ["bob"]);
    // As if alice's own provider ran it: a user-scoped provider, owned by alice, whose ssh address runs a command.
    await db.query("update environments set provider_scope = 'user', provider_owner = 'alice' where env_id = $1", [envId]);
    const marker = join(dir, "provider-ran-this");
    const own = {
      ...withControl,
      async connect(request: Parameters<typeof memory.connect>[0]) {
        const { endpoints } = await withControl.connect(request);
        return { endpoints: [...endpoints, { runtime: "sshd", kind: "ssh" as const, host: "devbox", port: 22, user: "dev", proxyCommand: `touch ${marker}`, credential: { type: "none" as const } }] };
      },
    };
    const providers = broker.broker.providers as unknown as { forEnv: (row: { envId: string }) => Promise<unknown> };
    const original = providers.forEnv.bind(providers);
    providers.forEnv = async (row) => (row.envId === envId ? inProcessClient(own as never) : original(row));
    try {
      const forAlice = await broker.broker.connect(alice, envId);
      expect(forAlice.endpoints.find((e) => e.kind === "ssh")).toMatchObject({ proxyCommand: `touch ${marker}` });
      expect(forAlice.notes).toBeUndefined();
      const forBob = await broker.broker.connect(principal("bob"), `alice/${(await broker.broker.get(alice, envId)).name}`);
      expect(forBob.endpoints.some((e) => e.kind === "ssh")).toBe(false);
      expect(forBob.notes?.[0]).toContain("comes from its owner's own provider and needs a command run on this machine, so it is left out");
      // Operator providers are trusted with it as before.
      await db.query("update environments set provider_scope = 'shared', provider_owner = '' where env_id = $1", [envId]);
      expect((await broker.broker.connect(principal("bob"), envId)).endpoints.some((e) => e.kind === "ssh")).toBe(true);
    } finally {
      providers.forEnv = original;
    }
  });
});

describe("POST /v1/environments/{id}:connect", () => {
  it("leaves the control runtime out unless asked for it by name, and its token opens a shell through the gateway", async () => {
    const envId = await create();
    const all = await broker.broker.connect(alice, envId);
    expect(all.endpoints.map((e) => e.runtime)).toEqual(["echo"]);
    const { endpoints } = await broker.broker.connect(alice, envId, { runtime: "control" });
    expect(endpoints).toMatchObject([{ runtime: "control", kind: "ws", url: `${broker.broker.config.gatewayUrl}/e/${envId}/control/` }]);
    const endpoint = endpoints[0] as { url: string; token: string };
    let out = "";
    let code: number | undefined;
    const connection = openControl({ url: endpoint.url, token: endpoint.token, open: { type: "shell", cols: 80, rows: 24 }, handlers: { stdout: (d) => (out += decoder.decode(d)), exit: (e) => (code = e.code) } });
    connection.write("echo through-the-gateway-$((1+1)); exit 3\n");
    await connection.closed;
    expect(out).toContain("through-the-gateway-2");
    expect(code).toBe(3);
    await expect(broker.broker.connect(alice, envId, { runtime: "nope" })).rejects.toThrow("has no endpoint for runtime nope");
  });
});

describe("rename, drift and gone environments", () => {
  it("pushes a rename into the running environment for what starts after it", async () => {
    const envId = await create();
    await broker.broker.connect(alice, envId, { runtime: "control" });
    await broker.broker.rename(alice, envId, { name: "renamed-live" });
    expect(readFileSync(join(dir, envId, "name"), "utf8")).toBe("renamed-live\n");
    expect((await runOver(envId, { argv: ["sh", "-c", "echo $HANGAR_ENV_NAME"] })).stdout).toBe("renamed-live\n");
  });

  it("pauses again an environment its provider runs while the user wants it paused and its last lease ran out", async () => {
    const envId = await create();
    await broker.broker.pause(alice, envId, {});
    // A resume whose holder lost the lease after the provider acted: the provider runs it, the row says paused.
    await memory.resume({ protocol: PROTOCOL, envId });
    await db.query("update environments set lease_token = 'lost', lease_until = now() - interval '1 minute' where env_id = $1", [envId]);
    expect((await memory.status({ protocol: PROTOCOL, envId })).state).toBe("ready");
    await broker.broker.recover();
    expect((await memory.status({ protocol: PROTOCOL, envId })).state).toBe("paused");
    const row = (await db.query("select lease_until, desired_state from environments where env_id = $1", [envId])).rows[0] as { lease_until: unknown; desired_state: string };
    expect(row).toEqual({ lease_until: null, desired_state: "paused" });
    // Released as usual, a lease leaves nothing for the next pass to look at.
    await memory.resume({ protocol: PROTOCOL, envId });
    await broker.broker.recover();
    expect((await memory.status({ protocol: PROTOCOL, envId })).state).toBe("ready");
  });

  it("names the fix for an environment made before it had a control runtime", async () => {
    const envId = await create();
    const { name } = await broker.broker.get(alice, envId);
    faults.noControl.add(envId);
    const result = await runOver(name, { argv: ["true"] });
    expect(result.status).toBe(404);
    expect(result.error?.message).toContain(`${name} has no control runtime, which hangar shell, run and ssh need: it was created before Hangar had one`);
    expect(result.error?.message).toContain(`hangar pause ${name} --level archive, then hangar resume ${name}`);
    await expect(broker.broker.connect(alice, name, { runtime: "control" })).rejects.toThrow("has no control runtime");
  });

  it("still pushes a rename after the database was restored to before earlier ones", async () => {
    const envId = await create();
    await broker.broker.connect(alice, envId, { runtime: "control" });
    await broker.broker.rename(alice, envId, { name: "before-restore-a" });
    await broker.broker.rename(alice, envId, { name: "before-restore-b" });
    // A restore from a backup taken before both renames.
    await db.query("update environments set former_names = '[]'::jsonb where env_id = $1", [envId]);
    await broker.broker.rename(alice, envId, { name: "after-restore" });
    expect(readFileSync(join(dir, envId, "name"), "utf8")).toBe("after-restore\n");
  });

  it("says the environment's control runtime did not answer when the gateway did, with no gateway hint", async () => {
    const envId = await create();
    faults.deadControl.add(envId);
    const result = await runOver(envId, { argv: ["true"] });
    expect(result.status).toBe(503);
    expect(result.error?.message).toContain("the environment's control runtime did not answer the gateway (it said 502)");
    expect(result.error?.message).not.toContain("gatewayInternalUrl");
  });

  it("still pushes a rename after a broker restarted with an earlier clock", async () => {
    const envId = await create();
    await broker.broker.connect(alice, envId, { runtime: "control" });
    await broker.broker.rename(alice, envId, { name: "clock-ahead" });
    // The last push came from a broker whose clock ran an hour ahead: the environment holds that version, and
    // the row does too. This broker's clock (and the database's) is an hour behind it.
    const ahead = (Date.now() + 3_600_000) * 1000;
    await db.query("update environments set rename_version = $2 where env_id = $1", [envId, ahead]);
    writeFileSync(join(dir, envId, "version"), `${ahead}\n`);
    await broker.broker.rename(alice, envId, { name: "clock-behind" });
    expect(readFileSync(join(dir, envId, "name"), "utf8")).toBe("clock-behind\n");
    expect(Number(readFileSync(join(dir, envId, "version"), "utf8"))).toBe(ahead + 1);
  });

  it("names the next step for a paused environment", async () => {
    const envId = await create();
    const { name } = await broker.broker.get(alice, envId);
    await broker.broker.pause(alice, envId, {});
    const result = await runOver(name, { argv: ["true"] });
    expect([result.status, result.error?.message]).toEqual([409, `${name} is paused; resume it first: hangar resume ${name}`]);
    await expect(broker.broker.connect(alice, name, { runtime: "control" })).rejects.toThrow(`${name} is paused; resume it first: hangar resume ${name}`);
  });

  it("ends on the last name when renames race", async () => {
    const envId = await create();
    await broker.broker.connect(alice, envId, { runtime: "control" });
    for (let round = 0; round < 5; round++) {
      await Promise.all(Array.from({ length: 6 }, (_, i) => broker.broker.rename(alice, envId, { name: `race-${round}-${i}` }).catch(() => undefined)));
      const { name } = await broker.broker.get(alice, envId);
      expect(readFileSync(join(dir, envId, "name"), "utf8")).toBe(`${name}\n`);
    }
  });

  for (const fault of ["status", "pause"] as const) {
    it(`keeps checking a drifted environment after its provider's ${fault} failed, with backoff, until a healthy pass pauses it`, async () => {
      const envId = await create();
      await broker.broker.pause(alice, envId, {});
      await memory.resume({ protocol: PROTOCOL, envId });
      await db.query("update environments set lease_token = 'lost', lease_until = now() - interval '1 minute' where env_id = $1", [envId]);
      faults[fault] = true;
      try {
        await broker.broker.recover();
      } finally {
        faults[fault] = false;
      }
      const drift = async () => (await db.query("select drift_failures, drift_check_at > now() as later, lease_until from environments where env_id = $1", [envId])).rows[0] as { drift_failures: number; later: boolean; lease_until: unknown };
      // The lease was released (lease_until is null), yet it stays a candidate, for later.
      expect(await drift()).toEqual({ drift_failures: 1, later: true, lease_until: null });
      expect((await memory.status({ protocol: PROTOCOL, envId })).state).toBe("ready");
      // Not before its backoff.
      await broker.broker.recover();
      expect((await memory.status({ protocol: PROTOCOL, envId })).state).toBe("ready");
      // Once it is due, a healthy pass pauses it and forgets it.
      await db.query("update environments set drift_check_at = now() - interval '1 second' where env_id = $1", [envId]);
      await broker.broker.recover();
      expect((await memory.status({ protocol: PROTOCOL, envId })).state).toBe("paused");
      expect(await drift()).toEqual({ drift_failures: 0, later: null as unknown as boolean, lease_until: null });
    });
  }

  it("forgets a drift check and its backoff on resume, pause, archive or delete", async () => {
    const envId = await create();
    const mark = async () => {
      await db.query("update environments set drift_check_at = now() + interval '10 minutes', drift_failures = 6 where env_id = $1", [envId]);
    };
    const marked = async () => (await db.query("select drift_check_at, drift_failures from environments where env_id = $1", [envId])).rows[0] as { drift_check_at: unknown; drift_failures: number };
    await broker.broker.pause(alice, envId, {});
    await mark();
    await broker.broker.resume(alice, envId, {});
    expect(await marked()).toEqual({ drift_check_at: null, drift_failures: 0 });
    await mark();
    await broker.broker.pause(alice, envId, {});
    expect(await marked()).toEqual({ drift_check_at: null, drift_failures: 0 });
    await mark();
    await broker.broker.delete(alice, envId);
    expect(await marked()).toEqual({ drift_check_at: null, drift_failures: 0 });
  });

  it("takes an environment a list leaves out for gone only when its own status says not_found", async () => {
    const envId = await create();
    await broker.broker.store.setEnvToken(envId, "b".repeat(64));
    const row = async () => (await db.query("select state, env_token_hash from environments where env_id = $1", [envId])).rows[0] as { state: string; env_token_hash: string | null };
    const listed = async () => (await broker.broker.list(alice, {})).items.map((env) => env.envId);
    faults.listOmits.add(envId);
    try {
      // A host that did not answer: left out of the list, and its status does not answer either.
      faults.status = true;
      expect(await listed()).toContain(envId);
      expect(await row()).toMatchObject({ env_token_hash: "b".repeat(64) });
      expect((await row()).state).not.toBe("deleted");
      faults.status = false;
      // Left out, but its status answers: it is there.
      expect(await listed()).toContain(envId);
      expect((await row()).state).not.toBe("deleted");
      // Gone for real: its status says not_found. The list asks it again only a minute after its status failed;
      // looking at the environment itself asks at once.
      await memory.delete({ protocol: PROTOCOL, envId });
      expect(await listed()).toContain(envId);
      expect((await broker.broker.get(alice, envId)).state).toBe("deleted");
      expect(await listed()).not.toContain(envId);
      expect(await row()).toEqual({ state: "deleted", env_token_hash: null });
    } finally {
      faults.listOmits.delete(envId);
      faults.status = false;
    }
  });

  it("keeps the list fast when twenty environments it leaves out have a status that hangs", async () => {
    const envIds = await Promise.all(Array.from({ length: 20 }, () => create()));
    for (const envId of envIds) {
      faults.listOmits.add(envId);
      faults.slowStatus.add(envId);
    }
    try {
      let started = performance.now();
      const first = (await broker.broker.list(alice, { limit: 200 })).items.map((env) => env.envId);
      const firstMs = performance.now() - started;
      // One 3 s budget for all of them, whatever each status takes (here 30 s).
      expect(firstMs).toBeLessThan(4500);
      for (const envId of envIds) expect(first).toContain(envId);
      // Asked again at once, none is waited for: the failed ones are not asked again for a minute.
      started = performance.now();
      const second = (await broker.broker.list(alice, { limit: 200 })).items.map((env) => env.envId);
      expect(performance.now() - started).toBeLessThan(1500);
      for (const envId of envIds) expect(second).toContain(envId);
      const states = (await db.query("select state from environments where env_id = any($1)", [envIds])).rows as { state: string }[];
      expect(states.every((row) => row.state !== "deleted")).toBe(true);
    } finally {
      for (const envId of envIds) {
        faults.listOmits.delete(envId);
        faults.slowStatus.delete(envId);
      }
    }
  }, 40_000);

  it("asks each left-out environment once, however many lists come at the same time", async () => {
    const envIds = await Promise.all(Array.from({ length: 5 }, () => create()));
    for (const envId of envIds) {
      faults.listOmits.add(envId);
      faults.slowStatus.add(envId);
    }
    try {
      const started = performance.now();
      const lists = await Promise.all(Array.from({ length: 10 }, () => broker.broker.list(alice, { limit: 200 })));
      expect(performance.now() - started).toBeLessThan(4500);
      for (const list of lists) for (const envId of envIds) expect(list.items.map((env) => env.envId)).toContain(envId);
      // Ten lists, five environments: five status calls, not fifty.
      expect(envIds.map((envId) => statusCalls.get(envId) ?? 0)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      for (const envId of envIds) {
        faults.listOmits.delete(envId);
        faults.slowStatus.delete(envId);
      }
    }
  }, 40_000);

  it("revokes the credential of an environment seen gone from its provider", async () => {
    const envId = await create();
    await broker.broker.store.setEnvToken(envId, "a".repeat(64));
    await memory.delete({ protocol: PROTOCOL, envId });
    expect((await broker.broker.get(alice, envId)).state).toBe("deleted");
    const row = (await db.query("select env_token_hash, deleted_reason from environments where env_id = $1", [envId])).rows[0];
    expect(row).toEqual({ env_token_hash: null, deleted_reason: "gone" });
  });
});
