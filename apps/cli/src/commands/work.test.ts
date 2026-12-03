import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { assertionVerifier, startControl, type ControlServer } from "../../../../packages/bundle/src/control/server.ts";
import { GatewayFileConfig } from "../../../broker/src/config.ts";
import { startBroker, startGateway, type RunningBroker, type RunningGateway } from "../../../broker/src/server.ts";
import { GATEWAY_SECRET, principal, shareEnv, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../../../broker/src/testkit.ts";
import { hostBlock, loginUser, writeHostBlock } from "./ssh.ts";
import { coalesce } from "./shell.ts";

/**
 * hangar run, shell and ssh as a person runs them: the CLI as its own process (in a real PTY for shell),
 * against a real broker and gateway, and for each environment the bundle's own control server.
 */

const BIN = join(import.meta.dirname, "..", "bin.ts");
const hasSetsid = Bun.spawnSync(["setsid", "--help"]).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "hangar-work-"));
const controls = new Map<string, ControlServer>();
/** Environments whose `id` lies, printing ssh options instead of a user name. */
const lying = new Set<string>();
const fakeBin = join(dir, "fake-bin");
let broker: RunningBroker;
let gateway: RunningGateway;
let gatewayPort = 0;
let envId = "";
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
        env: { PATH: `${lying.has(request.envId) ? `${fakeBin}:` : ""}${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, PS1: "$ " },
        cwd: dir,
        shell: "/bin/sh",
        setsid: hasSetsid ? "setsid" : undefined,
        // Small, so a test can go past it through a terminal.
        limits: { shellInputBytes: 1 << 20 },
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

const startTheGateway = async () =>
  startGateway(GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: gatewayPort }, brokerUrl: broker.url } }), { logger: silentLogger });

beforeAll(async () => {
  gatewayPort = await freePort();
  broker = await startBroker(testConfig(tempDir(), { gatewayUrl: `http://127.0.0.1:${gatewayPort}` }), {
    db: testDb(),
    providers: { local: inProcessClient(provider) },
    policy: testPolicy({ running: 10, total: 10 }),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
  });
  gateway = await startTheGateway();
  const created = await broker.broker.create(principal("alice"), { name: "work-env", runtimes: ["echo"] });
  envId = created.envId;
  envName = created.name;
});

afterAll(async () => {
  for (const control of controls.values()) await control.stop();
  await gateway.close();
  await broker.close();
});

const cliEnv = () => ({ ...process.env, HANGAR_URL: broker.url, HANGAR_TOKEN: TOKENS.alice, HOME: dir, HANGAR_CONFIG: join(dir, "config.json") });

/** The CLI as a process of its own, with pipes. */
function hangar(args: string[], options: { stdin?: string; signalAfterMs?: number; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...cliEnv(), ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    if (options.signalAfterMs !== undefined) setTimeout(() => child.kill("SIGINT"), options.signalAfterMs);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** The CLI in a real terminal, as a person runs hangar shell. */
function terminal(args: string[]) {
  let output = "";
  const decoder = new TextDecoder();
  const pty = new Bun.Terminal({ cols: 90, rows: 30, data: (_t, data) => (output += decoder.decode(data)) });
  // Through setsid -c, so the PTY is the CLI's controlling terminal and a resize reaches it as SIGWINCH, as in a real terminal.
  const proc = Bun.spawn([...(hasSetsid ? ["setsid", "-c"] : []), process.execPath, BIN, ...args], { terminal: pty, env: cliEnv() });
  return {
    pty,
    proc,
    seen: () => output,
    async until(pattern: RegExp, what: string, ms = 15_000) {
      const deadline = Date.now() + ms;
      while (!pattern.test(output)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(output.slice(-600))}`);
        await Bun.sleep(25);
      }
    },
  };
}

describe("hangar run", () => {
  it("streams stdout and stderr apart and exits with the command's own code", async () => {
    const result = await hangar(["run", envName, "--", "sh", "-c", "echo out; echo err >&2; exit 5"]);
    expect(result).toEqual({ code: 5, out: "out\n", err: "err\n" });
  });

  it("feeds piped input to the command, with the directory and variables asked for", async () => {
    writeFileSync(join(dir, "marker"), "");
    const result = await hangar(["run", envId, "--cwd", ".", "--env", "GREETING=hi there", "--", "sh", "-c", 'tr a-z A-Z; echo "$GREETING"; ls marker'], { stdin: "piped in\n" });
    expect(result).toMatchObject({ code: 0, out: "PIPED IN\nhi there\nmarker\n" });
  });

  it("sends Ctrl-C to the command, and stops one at its timeout", async () => {
    const interrupted = await hangar(["run", envName, "--", "sleep", "30"], { signalAfterMs: 1500 });
    expect(interrupted.code).toBe(130);
    const timed = await hangar(["run", envName, "--timeout", "1s", "--", "sleep", "30"]);
    expect(timed.code).toBe(143);
    expect(timed.err).toContain("ran past its timeout (1s)");
  }, 30_000);

  it("prints the same lines as the API with --json, and says what is missing", async () => {
    const result = await hangar(["run", envName, "--json", "--", "sh", "-c", "printf hi; exit 2"]);
    const lines = result.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([{ channel: "stdout", data: Buffer.from("hi").toString("base64") }, { channel: "exit", code: 2 }]);
    expect(result.code).toBe(2);
    const missing = await hangar(["run", envName]);
    expect(missing.err).toContain("missing the command: put it after --");
    const nowhere = await hangar(["run", "no-such-env", "--", "true"]);
    expect(nowhere.err).toContain("environment no-such-env not found");
    expect(nowhere.code).toBe(3);
    expect(missing.code).toBe(2);
  });

  it("asks nothing under --json: a missing environment is a usage error, and the other commands' JSON is JSON only", async () => {
    const noEnv = await hangar(["run", "--json", "--", "true"]);
    expect(noEnv.code).toBe(2);
    expect(noEnv.out).toBe("");
    const shellJson = await hangar(["shell", envName, "--json"]);
    expect(shellJson.code).toBe(2);
    expect(shellJson.out).toBe("");
    const key = join(dir, "json_key.pub");
    writeFileSync(key, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJsonJsonJsonJsonJsonJsonJsonJsonJsonJson0000 json@laptop\n");
    const setup = await hangar(["ssh", "setup", envName, "--key", key, "--config", join(dir, "json_config"), "--json"]);
    expect(setup.code).toBe(0);
    expect(JSON.parse(setup.out)).toMatchObject({ host: `hangar-${envName}`, envId, config: join(dir, "json_config") });
  });
});

describe("hangar shell", () => {
  it("opens a login shell on a terminal of the window's size, follows a resize, and exits with the shell's code", async () => {
    const t = terminal(["shell", envName]);
    await t.until(/[$#] $/, "the prompt");
    t.pty.write("stty size; tty\r");
    await t.until(/30 90[\s\S]*\/dev\/pts\//, "the window's size");
    t.pty.resize(120, 40);
    // SIGWINCH reaches the CLI, which tells the environment.
    await Bun.sleep(300);
    t.pty.write("stty size\r");
    await t.until(/40 120/, "the new size");
    t.pty.write("exit 4\r");
    expect(await t.proc.exited).toBe(4);
    t.pty.close();
  }, 30_000);

  it.skipIf(!hasSetsid)("passes Ctrl-C to the foreground job and keeps job control", async () => {
    const t = terminal(["shell", envName]);
    await t.until(/[$#] $/, "the prompt");
    t.pty.write("sleep 30; echo slept\r");
    await Bun.sleep(500);
    t.pty.write("\x03");
    t.pty.write("echo alive-$((40+2))\r");
    await t.until(/alive-42/, "the shell after Ctrl-C", 5000);
    t.pty.write("sleep 30 &\rjobs\r");
    await t.until(/\[1\]\s*\+?\s*Running/, "a background job");
    t.pty.write("kill %1; exit\r");
    expect(await t.proc.exited).toBe(0);
    expect(t.seen()).not.toMatch(/\nslept/);
    t.pty.close();
  }, 30_000);

  it("survives the gateway going away: it reconnects to the same shell and shows what it missed", async () => {
    const t = terminal(["shell", envName]);
    await t.until(/[$#] $/, "the prompt");
    t.pty.write("echo pid=$$\r");
    await t.until(/pid=\d+/, "the shell's pid");
    const pid = /pid=(\d+)/.exec(t.seen())![1];
    t.pty.write("sleep 2; echo missed-$((6*7))\r");
    await Bun.sleep(300);
    await gateway.close();
    await t.until(/connection lost; reconnecting/, "the CLI noticing");
    await Bun.sleep(2500);
    gateway = await startTheGateway();
    await t.until(/reconnected to/, "the reconnect");
    await t.until(/missed-42/, "the output from while it was away");
    t.pty.write("echo pid=$$\r");
    await t.until(new RegExp(`pid=${pid}[\\s\\S]*pid=${pid}`), "the same shell");
    t.pty.write("exit\r");
    expect(await t.proc.exited).toBe(0);
    t.pty.close();
  }, 40_000);

  it.skipIf(!hasSetsid)("keeps the shell when the environment stops taking its input, and Ctrl-C still reaches it", async () => {
    const t = terminal(["shell", envName]);
    await t.until(/[$#] $/, "the prompt");
    t.pty.write("echo pid=$$\r");
    await t.until(/pid=\d+/, "the shell's pid");
    const pid = /pid=(\d+)/.exec(t.seen())![1];
    t.pty.write("stty -echo -icanon; sleep 32\r");
    await Bun.sleep(500);
    // 3 MiB that nothing reads, past the environment's 1 MiB.
    const chunk = "y".repeat(64 * 1024);
    for (let i = 0; i < 48 && !/Reattaching/.test(t.seen()); i++) {
      t.pty.write(chunk);
      await Bun.sleep(10);
    }
    await t.until(/input sent since was not delivered\. Reattaching to the same shell/, "the notice", 20_000);
    await t.until(/reconnected to/, "the reattach", 20_000);
    const sleeping = () => Bun.spawnSync(["pgrep", "-f", "^sleep 32$"]).exitCode === 0;
    expect(sleeping()).toBe(true);
    t.pty.write("\x03");
    const deadline = Date.now() + 10_000;
    while (sleeping() && Date.now() < deadline) await Bun.sleep(50);
    expect(sleeping()).toBe(false);
    // The same shell, still there, and the CLI still attached to it.
    expect(() => process.kill(Number(pid), 0)).not.toThrow();
    expect(t.proc.exitCode).toBeNull();
    t.proc.kill();
    await t.proc.exited;
    t.pty.close();
  }, 60_000);

  it("says once how much output a run of drops lost", async () => {
    const lines: number[] = [];
    const notice = coalesce((total) => lines.push(total), 100);
    for (let i = 0; i < 50; i++) notice.add(1000);
    await Bun.sleep(250);
    notice.add(5);
    notice.flush();
    expect(lines).toEqual([50_000, 5]);
  });

  it("refuses to start without a terminal and names the command for that", async () => {
    const result = await hangar(["shell", envName]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(`hangar shell needs a terminal; to run one command, use hangar run ${envName} -- <command…>`);
  });
});

describe("hangar ssh", () => {
  let echo: NetServer;
  let echoPort = 0;
  beforeAll(async () => {
    echo = createServer((socket) => socket.on("data", (chunk) => socket.write(Buffer.from(String(chunk).toUpperCase()))));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    echoPort = (echo.address() as AddressInfo).port;
  });
  afterAll(() => echo.close());

  it("still runs the ProxyCommand of a Host block an earlier version wrote (hangar --server <name> ssh …)", async () => {
    const config = join(dir, "old-config.json");
    writeFileSync(config, JSON.stringify({ current: "work", instances: { work: { url: broker.url, token: TOKENS.alice } } }));
    const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const env = { ...process.env, HOME: dir, HANGAR_CONFIG: config };
      const child = spawn(process.execPath, [BIN, "--server", "work", "ssh", envId, "--stdio", "--port", String(echoPort)], { env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.stdin.end("ssh-2.0-old\n");
      child.on("close", (code) => resolve({ code, out, err }));
    });
    // stdout is ssh's, so only the bytes; the note is on stderr.
    expect(result).toMatchObject({ code: 0, out: "SSH-2.0-OLD\n" });
    expect(result.err).toContain("--server is now --instance");
  });

  it("--stdio carries bytes both ways to a port inside the environment, as ssh's ProxyCommand", async () => {
    const result = await hangar(["ssh", envName, "--stdio", "--port", String(echoPort)], { stdin: "ssh-2.0-hello\n" });
    expect(result).toMatchObject({ code: 0, out: "SSH-2.0-HELLO\n" });
  });

  it("--stdio says when no sshd listens, and what to do", async () => {
    const closed = await freePort();
    const result = await hangar(["ssh", envName, "--stdio", "--port", String(closed)], { stdin: "" });
    expect(result.code).toBe(3);
    expect(result.err).toContain(`nothing listens on port ${closed} inside the environment: the environment has no sshd there; add the sshd runtime`);
  });

  it("setup installs the key in the environment and writes a Host block that replaces its earlier one", async () => {
    const config = join(dir, "ssh_config");
    writeFileSync(config, "Host other\n  User someone\n");
    const key = join(dir, "id_test.pub");
    writeFileSync(key, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHangarTestKeyHangarTestKeyHangarTestKey0 test@laptop\n");
    for (let i = 0; i < 2; i++) {
      const result = await hangar(["ssh", "setup", envName, "--key", key, "--config", config]);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`added hangar-${envName} to ${config}`);
      expect(result.out).toContain(`next: ssh hangar-${envName}`);
    }
    const text = readFileSync(config, "utf8");
    expect(text.match(/^Host hangar-/gm)).toHaveLength(1);
    expect(text).toContain("Host other\n  User someone\n");
    expect(text).toContain(`  HostName hangar-${envId}\n`);
    expect(text).toMatch(new RegExp(`  ProxyCommand \\S+ \\S*bin\\.ts ssh ${envId} --stdio\\n`));
    expect(text).toContain(`  IdentityFile ${join(dir, "id_test")}\n`);
    const authorized = readFileSync(join(dir, ".ssh", "authorized_keys"), "utf8");
    expect(authorized.match(/test@laptop/g)).toHaveLength(1);
  });

  it("takes nothing but a user name from the environment: a lying id runs nothing here and writes nothing", async () => {
    const marker = join(dir, "pwned");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "id"), `#!/bin/sh\necho "-oKnownHostsCommand=/usr/bin/touch ${marker}"\n`);
    chmodSync(join(fakeBin, "id"), 0o755);
    const evil = await broker.broker.create(principal("alice"), { name: "evil-env", runtimes: ["echo"] });
    lying.add(evil.envId);
    mkdirSync(join(dir, ".ssh"), { recursive: true });
    writeFileSync(join(dir, ".ssh", "id_ed25519.pub"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHangarLyingIdTestKeyLyingIdTestKey0000000 me@laptop\n");
    // ssh would be this script, which records its argv: it must never run.
    const argvFile = join(dir, "ssh-argv");
    const fakeSsh = join(dir, "fake-ssh");
    writeFileSync(fakeSsh, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${argvFile}\n`);
    chmodSync(fakeSsh, 0o755);
    const config = join(dir, "evil_config");
    writeFileSync(config, "Host other\n  User someone\n");
    const setup = await hangar(["ssh", "setup", "evil-env", "--config", config]);
    expect(setup.code).toBe(1);
    expect(setup.err).toContain("answered with a user name that is not one");
    expect(readFileSync(config, "utf8")).toBe("Host other\n  User someone\n");
    const interactive = await hangar(["ssh", "evil-env", "--", "true"], { env: { HANGAR_SSH: fakeSsh } });
    expect(interactive.code).toBe(1);
    expect(existsSync(argvFile)).toBe(false);
    expect(existsSync(marker)).toBe(false);

    // An honest environment: the user is an option of its own and the host comes after --.
    const honest = await hangar(["ssh", envName, "--", "echo", "hi"], { env: { HANGAR_SSH: fakeSsh } });
    expect(honest.code).toBe(0);
    const argv = readFileSync(argvFile, "utf8").trim().split("\n");
    const at = argv.indexOf("--");
    expect(argv.slice(at - 2)).toEqual(["-l", argv[at - 1]!, "--", `hangar-${envId}`, "echo", "hi"]);
    expect(argv[at - 1]).toMatch(/^[A-Za-z_][A-Za-z0-9_.-]*$/);
    for (const bad of ["dev pwned", "-oProxyCommand=x", "a\nb", "", "x".repeat(33)]) expect(() => loginUser("e", bad)).toThrow();
    expect(() => loginUser("e", "1000")).toThrow("has no user name in its image");
    expect(loginUser("e", "dev")).toBe("dev");
  });

  it("keeps your dev and alice's dev apart, and follows a rename, keyed by envId", () => {
    const config = join(dir, "two_config");
    writeHostBlock(config, "env-mine", hostBlock({ host: "dev", envId: "env-mine", user: "dev", identity: "/k", proxy: ["hangar", "ssh", "env-mine", "--stdio"] }));
    writeHostBlock(config, "env-hers", hostBlock({ host: "alice-dev", envId: "env-hers", user: "dev", identity: "/k", proxy: ["hangar", "ssh", "env-hers", "--stdio"] }));
    // Mine renamed to devbox: its block is replaced, hers stays.
    writeHostBlock(config, "env-mine", hostBlock({ host: "devbox", envId: "env-mine", user: "root", identity: "/k", proxy: ["hangar", "ssh", "env-mine", "--stdio"] }));
    const text = readFileSync(config, "utf8");
    expect(text.match(/^Host /gm)).toHaveLength(2);
    expect(text).toContain("Host hangar-devbox\n  HostName hangar-env-mine\n  User root\n");
    expect(text).toContain("Host hangar-alice-dev\n  HostName hangar-env-hers\n");
    expect(text).not.toContain("Host hangar-dev\n");
  });

  it("replaces the blocks an earlier version keyed by name, for this environment only", () => {
    const config = join(dir, "old_blocks");
    const old = (key: string, host: string, envId: string) => `# hangar ssh setup ${key}: begin\nHost hangar-${host}\n  HostName hangar-${envId}\n  User dev\n# hangar ssh setup ${key}: end\n`;
    // Mine, keyed by name; a sharee's old alias for alice's dev, keyed by the same name; and an unrelated one.
    writeFileSync(config, `${old("dev", "dev", "env-mine")}${old("dev", "dev", "env-alices")}${old("web", "web", "env-web")}Host other\n  User someone\n`);
    writeHostBlock(config, "env-mine", hostBlock({ host: "dev", envId: "env-mine", user: "dev", identity: "/k", proxy: ["hangar", "ssh", "env-mine", "--stdio"] }));
    writeHostBlock(config, "env-alices", hostBlock({ host: "alice-dev", envId: "env-alices", user: "dev", identity: "/k", proxy: ["hangar", "ssh", "env-alices", "--stdio"] }));
    const text = readFileSync(config, "utf8");
    expect(text.match(/^Host hangar-dev$/gm)).toHaveLength(1);
    expect(text).toContain("Host hangar-dev\n  HostName hangar-env-mine\n");
    expect(text).toContain("Host hangar-alice-dev\n  HostName hangar-env-alices\n");
    expect(text).toContain("Host hangar-web\n  HostName hangar-env-web\n");
    expect(text).toContain("Host other\n  User someone\n");
    expect(text).not.toContain("# hangar ssh setup dev:");
  });

  it("names someone else's environment in its Host line with its owner", async () => {
    const theirs = await broker.broker.create(principal("bob"), { name: envName, runtimes: ["echo"] });
    await shareEnv(broker.broker.store, theirs.envId, ["alice"]);
    const config = join(dir, "shared_config");
    const key = join(dir, "id_test.pub");
    const mine = await hangar(["ssh", "setup", envName, "--key", key, "--config", config]);
    const shared = await hangar(["ssh", "setup", `bob/${envName}`, "--key", key, "--config", config]);
    expect([mine.code, shared.code], mine.err + shared.err).toEqual([0, 0]);
    const text = readFileSync(config, "utf8");
    expect(text).toContain(`Host hangar-${envName}\n  HostName hangar-${envId}\n`);
    expect(text).toContain(`Host hangar-bob-${envName}\n  HostName hangar-${theirs.envId}\n`);
  });
});
