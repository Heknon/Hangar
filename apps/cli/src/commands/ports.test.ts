import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { assertionVerifier, startControl, type ControlServer } from "../../../../packages/bundle/src/control/server.ts";
import { GatewayFileConfig } from "../../../broker/src/config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../../../broker/src/server.ts";
import { GATEWAY_SECRET, principal, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../../../broker/src/testkit.ts";

/**
 * hangar port as a person runs it: the CLI as its own process against a real broker and gateway (previews at a
 * path), and the bundle's control server for the environment; a TCP server on this machine stands for an app
 * listening inside it.
 */

const BIN = join(import.meta.dirname, "..", "bin.ts");
const dir = mkdtempSync(join(tmpdir(), "hangar-ports-"));
const controls = new Map<string, ControlServer>();
let broker: RunningBroker;
let gateway: RunningGateway;
let app: NetServer;
let appPort = 0;
let closedPort = 0;
let envName = "";
const memory = memoryProvider({ readyAfterMs: 0 });
const provider = {
  ...memory,
  async connect(request: Parameters<typeof memory.connect>[0]) {
    const { endpoints } = await memory.connect(request);
    let control = controls.get(request.envId);
    if (!control) {
      control = startControl({
        port: 0,
        hostname: "127.0.0.1",
        verify: assertionVerifier({ issuer: "https://hangar.test", audience: request.envId, keys: broker.broker.signer.jwks.keys }),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
        cwd: dir,
        shell: "/bin/sh",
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

/**
 * A port nothing listens on, for the "nothing listens" case. A port freed after listen(0) can be handed straight to
 * the next listen(0), and in a full parallel run the control runtime (started later, on port 0) took it. So the port
 * is picked below the kernel's ephemeral range, which no listen(0) hands out, and must refuse a connection.
 */
async function findClosedPort() {
  let low = 32768; // Linux's default; macOS's range starts at 49152.
  try {
    low = Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]) || low;
  } catch {}
  const refused = (port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
    });
  for (let tries = 0; tries < 50; tries++) {
    const port = 20000 + Math.floor(Math.random() * Math.max(1, low - 20000));
    if (await refused(port)) return port;
  }
  throw new Error(`no closed port found below the ephemeral range (from ${low})`);
}

beforeAll(async () => {
  // The app: upper-cases what it is sent, and answers `bye` to a half-close.
  app = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => socket.write(chunk.toString("latin1").toUpperCase(), "latin1"));
    socket.on("end", () => socket.end("bye"));
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  appPort = (app.address() as AddressInfo).port;
  closedPort = await findClosedPort();
  const gatewayPort = await freePort();
  broker = await startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${gatewayPort}` }), {
    db: testDb(),
    providers: { local: inProcessClient(provider) },
    policy: testPolicy({ running: 10, total: 10 }),
    templates: new Map([...testTemplates(), ["web", { name: "web", spec: { image: "registry.internal/base:1", forwardPorts: [5173] } }]]),
    reaper: false,
    logger: silentLogger,
  });
  gateway = await startGateway(GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url } }), { logger: silentLogger });
  envName = (await broker.broker.create(principal("alice"), { name: "ports-env" })).name;
});

afterAll(async () => {
  for (const control of controls.values()) await control.stop();
  await gateway.close();
  await broker.close();
  app.close();
});

const cliEnv = () => ({ ...process.env, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, HOME: dir, HANGAR_CONFIG: join(dir, "config.json") });

function hangar(args: string[]) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: cliEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** hangar port forward, left running; `stop` sends Ctrl-C. */
function forwarding(args: string[]) {
  const child: ChildProcess = spawn(process.execPath, [BIN, "port", "forward", ...args], { env: cliEnv(), stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr!.on("data", (chunk) => (err += chunk));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    err: () => err,
    async until(pattern: RegExp, what: string) {
      const deadline = Date.now() + 15_000;
      while (!pattern.test(err)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(err)}`);
        await Bun.sleep(25);
      }
    },
    async stop() {
      child.kill("SIGINT");
      return exited;
    },
    exited,
  };
}

/** Send `data` to localhost:port, half-close, and read everything until the other side closes. */
function exchange(port: number, data: string | Buffer) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let got = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => (got += chunk));
    socket.on("error", reject);
    socket.on("close", () => resolve(got));
    socket.end(data);
  });
}

describe("hangar port preview, list and close", () => {
  it("exposes a port and prints its preview URL and the next step, as text and as JSON", async () => {
    const result = await hangar(["port", "preview", envName, String(appPort)]);
    expect(result.code).toBe(0);
    const url = new RegExp(`/e/env-[a-z0-9-]+/p${appPort}/`);
    expect(result.out).toMatch(new RegExp(`^Preview of port ${appPort} of ${envName}, for people who may connect to it:\\nhttp://127\\.0\\.0\\.1:\\d+${url.source}\\nnext: open the URL in a browser, or share it with --link 1h\\n$`));
    const json = await hangar(["port", "preview", envName, String(appPort), "--json"]);
    expect(JSON.parse(json.out)).toMatchObject({ port: appPort, visibility: "private", protocol: "http", source: "user", links: [] });
  });

  it("says why a share link cannot be made where previews have no hostnames of their own", async () => {
    const result = await hangar(["port", "preview", envName, String(appPort), "--link", "1h"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("share links need previews on their own hostnames");
    expect((await hangar(["port", "preview", envName, String(appPort), "--link", "soon"])).code).toBe(2);
  });

  it("makes a port private with --private, and takes --link or --private, not both", async () => {
    const result = await hangar(["port", "preview", envName, String(appPort), "--private", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ port: appPort, visibility: "private" });
    const both = await hangar(["port", "preview", envName, String(appPort), "--private", "--link", "1h"]);
    expect(both.code).toBe(2);
    expect(both.err).toContain("--link and --private");
  });

  it("lists the exposed ports, and says what to do when there are none", async () => {
    const listed = await hangar(["port", "list", envName]);
    expect(listed.code).toBe(0);
    expect(listed.out).toMatch(new RegExp(`^PORT\\s+OPEN TO\\s+URL\\n${appPort}\\s+private\\s+http://\\S+\\nnext: hangar port forward ${envName} <port> to reach one from this machine\\n$`));
    expect(JSON.parse((await hangar(["port", "list", envName, "--json"])).out).items).toHaveLength(1);
    const other = (await broker.broker.create(principal("alice"), { name: "bare-env" })).name;
    expect((await hangar(["port", "list", other])).out).toBe(`${other} exposes no ports.\nnext: hangar port preview ${other} <port>\n`);
  });

  it("closes a port, and says so when it was not exposed", async () => {
    await hangar(["port", "preview", envName, "4321"]);
    const closed = await hangar(["port", "close", envName, "4321"]);
    expect(closed).toMatchObject({ code: 0, out: `Closed port 4321 of ${envName}: its preview no longer answers, and its share links are revoked.\nnext: hangar port list ${envName}\n` });
    await hangar(["port", "preview", envName, "4322"]);
    expect(JSON.parse((await hangar(["port", "close", envName, "4322", "--json"])).out)).toEqual({ port: 4322, closed: true });
    const again = await hangar(["port", "close", envName, "4321"]);
    expect(again.code).toBe(3);
    expect(again.err).toBe(`error not_found: port 4321 of ${envName} is not exposed; preview it first: hangar port preview ${envName} 4321\n`);
  });

  it("refuses a port that is not a number, or none at all, with the usage", async () => {
    for (const args of [["port", "preview", envName, "web"], ["port", "preview", envName, "70000"], ["port", "close"]]) {
      const result = await hangar(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.err).toMatch(/^error usage: /);
    }
    expect((await hangar(["port", "preview", envName, "7022"])).err).toContain("the control runtime's own");
  });
});

describe("hangar new", () => {
  it("names the preview of each port the template forwards", async () => {
    const result = await hangar(["new", "vite-env", "--template", "web"]);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toMatch(/^vite-env is ready on local\npreview: port 5173 at http:\/\/127\.0\.0\.1:\d+\/e\/env-[a-z0-9-]+\/p5173\/\nnext: hangar shell vite-env\n$/);
  });
});

describe("hangar port forward", () => {
  it("carries bytes both ways, for several connections at once, until Ctrl-C", async () => {
    const local = await freePort();
    const f = forwarding([envName, String(appPort), "--local-port", String(local)]);
    await f.until(/Forwarding localhost:\d+ to port \d+ in ports-env\. Nothing is public\. Ctrl-C stops\.\n/, "the listener");
    expect(f.err()).toBe(`Forwarding localhost:${local} to port ${appPort} in ${envName}. Nothing is public. Ctrl-C stops.\n`);
    const big = "x".repeat(1_500_000);
    const [small, large, third] = await Promise.all([exchange(local, "hello"), exchange(local, big), exchange(local, "third")]);
    expect(small).toBe("HELLObye");
    expect(large).toBe(`${"X".repeat(1_500_000)}bye`);
    expect(third).toBe("THIRDbye");
    // A connection still open at Ctrl-C ends quietly.
    const held = connect(local, "127.0.0.1");
    held.on("error", () => undefined);
    await new Promise((resolve) => held.once("connect", resolve));
    await Bun.sleep(300);
    expect(await f.stop()).toBe(0);
    held.destroy();
    expect(f.err()).not.toContain("connection 4");
    expect(f.err()).toEndWith("Stopped forwarding.\n");
  }, 30_000);

  it("says, per connection, that nothing listens on the port, and keeps forwarding", async () => {
    const local = await freePort();
    const f = forwarding([envName, String(closedPort), "--local-port", String(local)]);
    await f.until(/Forwarding/, "the listener");
    expect(await exchange(local, "anyone?")).toBe("");
    await f.until(/connection 1:/, "the refusal");
    expect(f.err()).toContain(`connection 1: nothing listens on port ${closedPort} inside the environment; start it in the environment (hangar shell ${envName}) and connect again\n`);
    expect(await exchange(local, "still?")).toBe("");
    await f.until(/connection 2:/, "the second refusal");
    expect(await f.stop()).toBe(0);
  }, 30_000);

  it("says when the local port is taken, and refuses --json", async () => {
    const taken = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => taken.once("listening", resolve));
    const port = (taken.address() as AddressInfo).port;
    const f = forwarding([envName, String(appPort), "--local-port", String(port)]);
    expect(await f.exited).toBe(1);
    expect(f.err()).toBe(`error conflict: localhost:${port} is already in use on this machine; pick another with --local-port\n`);
    taken.close();
    expect((await hangar(["port", "forward", envName, String(appPort), "--json"])).code).toBe(2);
  });

  it("fails before listening when the environment cannot be reached", async () => {
    const result = await hangar(["port", "forward", "no-such-env", "5432"]);
    expect(result.code).toBe(3);
    expect(result.err).toContain("no-such-env");
  });
});
