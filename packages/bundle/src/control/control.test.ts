import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { CONTROL_MAX_FRAME, type ControlExit, type ControlOpenInput } from "@hangar/protocol";
import { encodeFrame, openControl, type ControlConnection } from "@hangar/core";
import { serveSnapshotRequests } from "../snapshot-requests.ts";
import { Ring } from "./ring.ts";
import { assertionVerifier, parseStat, startControl, sttyKeys, type ControlServer } from "./server.ts";
import { loginShell } from "./shell.ts";

const ISSUER = "https://hangar.test";
const ENV_ID = "env-control1";
const decoder = new TextDecoder();
const hasSetsid = spawnSync("setsid", ["--help"], { stdio: "ignore" }).status === 0;

let key: CryptoKey;
let jwk: JWK;
let server: ControlServer;
let url: string;
const dir = mkdtempSync(join(tmpdir(), "hangar-control-"));
const activityFile = join(dir, "activity-control");

const token = (claims: Record<string, unknown> = {}, sub = "alice", audience = ENV_ID) =>
  new SignJWT({ runtime: "control", upstream: "http://x", ...claims })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setSubject(sub)
    .setExpirationTime("5m")
    .sign(key);

interface Seen {
  stdout: string;
  stderr: string;
  exit?: ControlExit;
  error?: string;
  opened?: { session?: string | undefined; offset?: number | undefined; truncated?: boolean | undefined };
  closed: Promise<void>;
  connection: ControlConnection;
  bytes: number;
}

/** A session straight to the server, the assertion in the header the gateway sets. */
async function open(request: ControlOpenInput, assertion?: string, at = url): Promise<Seen> {
  const seen = { stdout: "", stderr: "", bytes: 0 } as Seen;
  const headers: Record<string, string> = assertion === "" ? {} : { "x-hangar-assertion": assertion ?? (await token()) };
  seen.connection = openControl({
    url: at,
    open: request,
    headers,
    handlers: {
      opened: (message) => (seen.opened = message),
      stdout: (data) => ((seen.bytes += data.length), (seen.stdout += decoder.decode(data))),
      stderr: (data) => (seen.stderr += decoder.decode(data)),
      exit: (exit) => (seen.exit = exit),
      error: (error) => (seen.error = error.message),
    },
  });
  seen.closed = seen.connection.closed;
  return seen;
}

async function until(what: string, check: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" };
  server = startControl({
    port: 0,
    hostname: "127.0.0.1",
    verify: assertionVerifier({ issuer: ISSUER, audience: ENV_ID, keys: [jwk] }),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, PS1: "$ ", PORT: "7022", HANGAR_ACTIVITY_FILE: activityFile, HANGAR_ENV_NAME: "before" },
    cwd: dir,
    shell: "/bin/sh",
    setsid: hasSetsid ? "setsid" : undefined,
    activityFile,
    stateDir: join(dir, "state"),
    limits: { shells: 3, perUser: { shells: 2, runs: 16, tcp: 32 }, reattachMs: 1500, ringBytes: 4096, shellInputBytes: 16 << 20 },
    activityIntervalMs: 200,
  });
  url = `ws://127.0.0.1:${server.port}/`;
});
afterAll(() => server.stop());

describe("the control runtime's front door", () => {
  it("answers its health check without a token, and nothing else", async () => {
    expect(await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).text()).toBe("ok\n");
    expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(426);
  });

  it("refuses a connection without the gateway's assertion, or one for another runtime, environment or issuer", async () => {
    const other = await new SignJWT({ runtime: "control" }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer("https://evil.test").setAudience(ENV_ID).setSubject("alice").setExpirationTime("5m").sign(key);
    const forever = await new SignJWT({ runtime: "control" }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer(ISSUER).setAudience(ENV_ID).setSubject("alice").sign(key);
    for (const assertion of ["", "not-a-jwt", await token({ runtime: "echo" }), await token({}, "alice", "env-other"), other, forever, await token({ control: "admin" }), await token({ control: "" })]) {
      const seen = await open({ type: "run", argv: ["echo", "hi"] }, assertion);
      await seen.closed;
      expect(seen.exit).toBeUndefined();
      expect(seen.stdout).toBe("");
      expect(seen.error).toBeDefined();
    }
    expect(server.sessions()).toEqual({ shells: 0, runs: 0, tcp: 0 });
    // Its refusal says it is the runtime's own, so it reads apart from an answer from something in front of it.
    const refusal = await fetch(url.replace(/^ws/, "http"), { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    expect(refusal.status).toBe(401);
    expect(refusal.headers.get("x-hangar-control")).toBe("assertion-rejected");
  });

  it("refuses a first message that opens nothing, and frames over the limit", async () => {
    const bad = await open({ type: "nope" } as unknown as ControlOpenInput);
    await bad.closed;
    expect(bad.error).toContain("must open a run, shell or tcp session");
    // One byte over (the client splits its writes, so a raw socket): the server closes rather than buffer it.
    const raw = new Uint8Array(CONTROL_MAX_FRAME + 1);
    raw[0] = 1;
    const socket = new WebSocket(url, { headers: { "x-hangar-assertion": await token() } } as unknown as string[]);
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    socket.send(JSON.stringify({ type: "run", argv: ["cat"] }));
    socket.send(raw);
    const code = await new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    expect(code).not.toBe(1000);
    await until("the run to end", () => server.sessions().runs === 0);
  });
});

describe("run", () => {
  it("streams stdout and stderr apart and ends with the exit code", async () => {
    const seen = await open({ type: "run", argv: ["sh", "-c", "echo out; echo err >&2; exit 3"] });
    await seen.closed;
    expect(seen.stdout).toBe("out\n");
    expect(seen.stderr).toBe("err\n");
    expect(seen.exit).toEqual({ code: 3 });
  });

  it("feeds stdin until it is closed, in the working directory and with the variables asked for", async () => {
    writeFileSync(join(dir, "here.txt"), "");
    const seen = await open({ type: "run", argv: ["sh", "-c", "cat; pwd; echo \"$GREETING\"; echo \"${PORT:-no port}\"; ls here.txt"], env: { GREETING: "hello" }, cwd: "." });
    seen.connection.write("from stdin\n");
    seen.connection.closeStdin();
    await seen.closed;
    expect(seen.stdout).toBe(`from stdin\n${dir}\nhello\nno port\nhere.txt\n`);
    expect(seen.exit?.code).toBe(0);
  });

  it("says when a command or directory does not exist", async () => {
    const missing = await open({ type: "run", argv: ["no-such-command-hangar"] });
    await missing.closed;
    expect(missing.exit?.code).toBe(127);
    expect(missing.stderr).toContain("no-such-command-hangar");
    const nowhere = await open({ type: "run", argv: ["true"], cwd: "/no/such/dir" });
    await nowhere.closed;
    expect(nowhere.error).toContain("/no/such/dir does not exist");
  });

  it("delivers a signal to the whole process group, and reports it as 128 + n", async () => {
    const seen = await open({ type: "run", argv: ["sh", "-c", "sleep 30; echo after"] });
    await until("opened", () => !!seen.opened);
    await Bun.sleep(200);
    seen.connection.signal("INT");
    await seen.closed;
    expect(seen.exit?.code).toBe(130);
  });

  it("stops a command at its timeout, and says so", async () => {
    const started = Date.now();
    const seen = await open({ type: "run", argv: ["sleep", "30"], timeout: 0.5 });
    await seen.closed;
    expect(seen.exit).toMatchObject({ code: 143, signal: "TERM", timedOut: true });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("stops the command when the client goes away", async () => {
    const marker = join(dir, "hung-up");
    const seen = await open({ type: "run", argv: ["sh", "-c", `trap 'echo hup > ${marker}; exit 1' HUP; sleep 30 & wait`] });
    await until("opened", () => !!seen.opened);
    await Bun.sleep(200);
    seen.connection.close();
    await until("the command to get SIGHUP", () => {
      try {
        return readFileSync(marker, "utf8") === "hup\n";
      } catch {
        return false;
      }
    });
    await until("the run to end", () => server.sessions().runs === 0);
  });

  it("passes a large output through intact", async () => {
    const seen = await open({ type: "run", argv: ["sh", "-c", "head -c 3000000 /dev/zero | tr '\\0' x"] });
    await seen.closed;
    expect(seen.bytes).toBe(3_000_000);
    expect(seen.exit?.code).toBe(0);
  });

  it("touches the activity file while a command runs", async () => {
    writeFileSync(activityFile, "");
    const before = statSync(activityFile).mtimeMs;
    await Bun.sleep(20);
    const seen = await open({ type: "run", argv: ["sleep", "0.6"] });
    await seen.closed;
    expect(statSync(activityFile).mtimeMs).toBeGreaterThan(before);
  });

  it("refuses everything but run to a token minted for run only", async () => {
    const seen = await open({ type: "shell", cols: 80, rows: 24 }, await token({ control: "run" }));
    await seen.closed;
    expect(seen.error).toContain("may only run commands");
    const ok = await open({ type: "run", argv: ["true"] }, await token({ control: "run" }));
    await ok.closed;
    expect(ok.exit?.code).toBe(0);
  });
});

describe("shell", () => {
  it("is a login shell on a terminal of the size asked for, follows a resize and ends with the shell's code", async () => {
    const seen = await open({ type: "shell", cols: 100, rows: 30 });
    await until("opened", () => !!seen.opened?.session);
    seen.connection.write("tty; stty size\n");
    await until("the size", () => /\/dev\/pts\/\d+[\s\S]*30 100/.test(seen.stdout));
    seen.connection.resize(132, 40);
    seen.connection.write("stty size\n");
    await until("the new size", () => /40 132/.test(seen.stdout));
    seen.connection.write("exit 7\n");
    await seen.closed;
    expect(seen.exit?.code).toBe(7);
  });

  it.skipIf(!hasSetsid)("has job control: Ctrl-C stops the foreground job and the shell stays", async () => {
    const seen = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!seen.opened?.session);
    seen.connection.write("ps -o tty= -p $$\n");
    await until("a controlling terminal", () => /pts\/\d+/.test(seen.stdout));
    seen.connection.write("sleep 30; echo slept\n");
    await Bun.sleep(300);
    const sent = Date.now();
    seen.connection.write("\x03");
    seen.connection.write("echo alive-$((1+1))\n");
    await until("the shell after Ctrl-C", () => /alive-2\r\n/.test(seen.stdout));
    expect(Date.now() - sent).toBeLessThan(5000);
    seen.connection.write("sleep 30 &\njobs\n");
    await until("a background job", () => /\[1\]/.test(seen.stdout));
    seen.connection.write("kill %1; exit 0\n");
    await seen.closed;
    expect(seen.stdout).not.toContain("\nslept");
    expect(seen.exit?.code).toBe(0);
  }, 20_000);

  it("keeps the shell for a reconnect, and replays what the client missed", async () => {
    const first = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!first.opened?.session);
    first.connection.write("echo pid=$$\n");
    await until("the pid", () => /pid=\d+/.test(first.stdout));
    const pid = /pid=(\d+)/.exec(first.stdout)![1];
    first.connection.write("sleep 0.5; echo missed-$((1+1))\n");
    await Bun.sleep(100);
    first.connection.close();
    await first.closed;
    const had = first.bytes;
    expect(first.stdout).not.toContain("missed-2");
    await Bun.sleep(800);
    const again = await open({ type: "shell", cols: 80, rows: 24, session: first.opened!.session!, offset: had });
    await until("the missed output", () => again.stdout.includes("missed-2"));
    expect(again.opened).toMatchObject({ session: first.opened!.session, offset: had });
    expect(again.opened?.truncated).toBeUndefined();
    again.connection.write("echo pid=$$\n");
    await until("the same shell", () => again.stdout.includes(`pid=${pid}`));
    again.connection.write("exit\n");
    await again.closed;
  });

  it("says when what was missed no longer fits the ring buffer", async () => {
    const first = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!first.opened?.session);
    first.connection.close();
    await first.closed;
    await Bun.sleep(50);
    // Output while away, more than the 4 KiB ring: printed by a shell nobody watches.
    const writer = await open({ type: "shell", cols: 80, rows: 24, session: first.opened!.session!, offset: first.bytes });
    await until("reattached", () => !!writer.opened);
    writer.connection.write("head -c 9000 /dev/zero | tr '\\0' y; echo; echo done-$((1+1))\n");
    await until("the output", () => writer.stdout.includes("done-2"));
    const seenUpTo = first.bytes;
    writer.connection.close();
    await writer.closed;
    const late = await open({ type: "shell", cols: 80, rows: 24, session: first.opened!.session!, offset: seenUpTo });
    await until("reattached", () => !!late.opened);
    expect(late.opened?.truncated).toBe(true);
    late.connection.write("exit\n");
    await late.closed;
  });

  it("is no one else's to reattach, and is gone once nobody came back in time", async () => {
    const first = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!first.opened?.session);
    const id = first.opened!.session!;
    const bob = await open({ type: "shell", cols: 80, rows: 24, session: id }, await token({}, "bob"));
    await bob.closed;
    expect(bob.error).toContain("that shell is gone");
    first.connection.close();
    await first.closed;
    await Bun.sleep(1800);
    const late = await open({ type: "shell", cols: 80, rows: 24, session: id });
    await late.closed;
    expect(late.error).toContain("that shell is gone");
  });

  it("gives a shell that ended while its client was away its exit code on reattach", async () => {
    const first = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!first.opened?.session);
    first.connection.write("sleep 0.3; exit 5\n");
    await Bun.sleep(50);
    first.connection.close();
    await first.closed;
    await Bun.sleep(600);
    const again = await open({ type: "shell", cols: 80, rows: 24, session: first.opened!.session!, offset: first.bytes });
    await again.closed;
    expect(again.exit?.code).toBe(5);
  });

  it("tells an attached client that falls behind the ring buffer what it lost", async () => {
    let dropped: { from: number; offset: number } | undefined;
    let received = 0;
    let offset = 0;
    // The ws package's client, which can stop reading, as a slow network does.
    const { WebSocket: Ws } = await import("ws");
    const socket = new Ws(url, { headers: { "x-hangar-assertion": await token() } });
    socket.on("message", (data: Buffer, binary: boolean) => {
      if (!binary) return;
      if (data[0] === 2) received += data.length - 1;
      if (data[0] === 0) {
        const body = JSON.parse(data.subarray(1).toString()) as { type: string; from: number; offset: number };
        if (body.type === "dropped") dropped = body;
        if (body.type === "opened") offset = body.offset;
      }
    });
    await new Promise((resolve) => socket.once("open", resolve));
    socket.send(JSON.stringify({ type: "shell", cols: 80, rows: 24 }));
    await Bun.sleep(300);
    socket.pause();
    // 2 MB of output while the client reads nothing; the ring holds 4 KiB.
    socket.send(encodeFrame("stdin", "head -c 2000000 /dev/zero | tr '\\0' z; echo; echo end-$((1+1))\n"));
    await Bun.sleep(2500);
    socket.resume();
    await until("the notice", () => dropped !== undefined, 15_000);
    expect(dropped!.offset).toBeGreaterThan(dropped!.from);
    // What it got plus what it was told it lost add up to the stream's position.
    socket.send(encodeFrame("stdin", "exit\n"));
    await new Promise((resolve) => socket.once("close", resolve));
    expect(received + (dropped!.offset - dropped!.from)).toBeLessThanOrEqual(2_100_000);
    expect(offset).toBe(0);
  }, 30_000);

  it("lets go of a client that sends a shell more input than it reads, holding a bounded amount", async () => {
    // One user may hold two shells: wait for the other tests' to go.
    await until("the other tests' shells to go", () => server.sessions().shells === 0);
    const seen = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!seen.opened?.session);
    // Raw input, no echo: the PTY stops taking input once its buffer is full, and Bun's terminal queues the rest.
    seen.connection.write("stty -echo -icanon; sleep 31\n");
    await Bun.sleep(300);
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    // 64 MiB at a shell running sleep: nothing reads it.
    const chunk = new Uint8Array(1 << 20).fill(120);
    let closed = false;
    void seen.closed.then(() => (closed = true));
    for (let i = 0; i < 64 && !closed; i++) {
      seen.connection.write(chunk);
      while (seen.connection.buffered > 4 << 20 && !closed) await Bun.sleep(5);
    }
    await seen.closed;
    expect(seen.error).toContain("not reading its input");
    Bun.gc(true);
    expect(process.memoryUsage().rss - before).toBeLessThan(100 << 20);
    // The shell is still there for a reattach, and after one Ctrl-C reaches the stuck sleep.
    expect(server.sessions().shells).toBeGreaterThan(0);
    const again = await open({ type: "shell", cols: 80, rows: 24, session: seen.opened!.session!, offset: seen.bytes });
    await until("reattached", () => !!again.opened);
    const sleeping = () => Bun.spawnSync(["pgrep", "-f", "^sleep 31$"]).exitCode === 0;
    expect(sleeping()).toBe(true);
    // Ctrl-C, behind 16 MiB nobody read: it skips the queue and stops the job.
    again.connection.write("\x03");
    await until("the sleep to be interrupted", () => !sleeping(), 10_000);
    expect(again.error).toBeUndefined();
    again.connection.close();
    await again.closed;
  }, 60_000);

  it("hands Ctrl-C to a raw-mode program as a byte, even behind a backlog", async () => {
    await until("the other tests' shells to go", () => server.sessions().shells === 0);
    const seen = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!seen.opened?.session);
    const file = join(dir, "raw-input");
    seen.connection.write(`stty raw -echo; cat > ${file}\n`);
    await Bun.sleep(400);
    seen.connection.write("r".repeat(100 * 1024));
    seen.connection.write("\x03");
    // cat reads the byte (raw mode turns off ISIG) and is still running.
    await until("cat to have the byte", () => {
      try {
        const got = readFileSync(file);
        return got.length === 100 * 1024 + 1 && got.at(-1) === 3;
      } catch {
        return false;
      }
    }, 10_000);
    expect(Bun.spawnSync(["pgrep", "-f", `^cat$`]).exitCode).toBe(0);
    seen.connection.close();
    await seen.closed;
  }, 30_000);

  it("ends a shell that stays over its input bound across connections, and says so", async () => {
    await until("the other tests' shells to go", () => server.sessions().shells === 0);
    const first = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!first.opened?.session);
    first.connection.write("stty -echo -icanon; sleep 34\n");
    await Bun.sleep(400);
    const chunk = new Uint8Array(1 << 20).fill(122);
    let closed = false;
    void first.closed.then(() => (closed = true));
    for (let i = 0; i < 24 && !closed; i++) {
      first.connection.write(chunk);
      while (first.connection.buffered > 4 << 20 && !closed) await Bun.sleep(5);
    }
    await first.closed;
    expect(first.error).toContain("not reading its input");
    // The bound is the shell's, not the connection's: the next client's first input past it ends the shell.
    const second = await open({ type: "shell", cols: 80, rows: 24, session: first.opened!.session!, offset: first.bytes });
    await until("reattached", () => !!second.opened);
    second.connection.write(chunk);
    await second.closed;
    expect(second.stdout).toContain("the shell did not read 16 MiB of its input, across connections, so it was ended");
    expect(second.exit?.code).toBeGreaterThan(128);
    await until("the shell to go", () => server.sessions().shells === 0);
  }, 60_000);

  it("takes a paste into a program that reads it with echo off", async () => {
    await until("the other tests' shells to go", () => server.sessions().shells === 0);
    const seen = await open({ type: "shell", cols: 80, rows: 24 });
    await until("opened", () => !!seen.opened?.session);
    const file = join(dir, "pasted");
    seen.connection.write(`stty -echo; cat > ${file}\n`);
    await Bun.sleep(400);
    // 9 MiB, more than the old bound, which cat reads while printing nothing.
    const line = `${"p".repeat(1023)}\n`;
    const chunk = new TextEncoder().encode(line.repeat(1024));
    for (let i = 0; i < 9; i++) {
      seen.connection.write(chunk);
      while (seen.connection.buffered > 2 << 20) await Bun.sleep(5);
    }
    await until("cat to have it all", () => {
      try {
        return statSync(file).size === 9 << 20;
      } catch {
        return false;
      }
    }, 20_000);
    expect(seen.error).toBeUndefined();
    seen.connection.write("\x04");
    seen.connection.write("stty echo; exit\n");
    await seen.closed;
  }, 40_000);

  it("allows only so many shells, and only so many to one user", async () => {
    await until("the other tests' shells to go", () => server.sessions().shells === 0);
    const alices = await Promise.all([0, 1].map(() => open({ type: "shell", cols: 80, rows: 24 })));
    await until("two shells", () => alices.every((seen) => !!seen.opened || !!seen.error));
    expect(alices.map((seen) => seen.error)).toEqual([undefined, undefined]);
    const third = await open({ type: "shell", cols: 80, rows: 24 });
    await third.closed;
    expect(third.error).toContain("you already have 2 shells open");
    // Someone else still gets one, up to the environment's limit.
    const bobs = await open({ type: "shell", cols: 80, rows: 24 }, await token({}, "bob"));
    await until("bob's shell", () => !!bobs.opened);
    const carol = await open({ type: "shell", cols: 80, rows: 24 }, await token({}, "carol"));
    await carol.closed;
    expect(carol.error).toContain("already has 3 shells open");
    for (const seen of [...alices, bobs]) seen.connection.write("exit\n");
    await Promise.all([...alices, bobs].map((seen) => seen.closed));
  });
});

describe("tcp", () => {
  let echo: NetServer;
  let echoPort = 0;
  beforeAll(async () => {
    echo = createServer((socket) => socket.on("data", (chunk) => socket.write(Buffer.from(chunk.toString("utf8").toUpperCase()))));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    echoPort = (echo.address() as { port: number }).port;
  });
  afterAll(() => echo.close());

  it("moves bytes both ways to a port inside the environment", async () => {
    const seen = await open({ type: "tcp", port: echoPort });
    await until("opened", () => !!seen.opened);
    seen.connection.write("hello, port\n");
    await until("the echo", () => seen.stdout === "HELLO, PORT\n");
    const big = "z".repeat(2_000_000);
    seen.connection.write(big);
    await until("two million bytes back", () => seen.bytes === 12 + 2_000_000, 20_000);
    seen.connection.closeStdin();
    seen.connection.close();
    await seen.closed;
  });

  it("says when nothing listens on the port, and never tunnels to itself", async () => {
    const closedPort = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    const seen = await open({ type: "tcp", port: closedPort });
    await seen.closed;
    expect(seen.error).toBe(`nothing listens on port ${closedPort} inside the environment`);
    const self = await open({ type: "tcp", port: server.port });
    await self.closed;
    expect(self.error).toContain("own port");
  });

  it("lets a preview's token reach its own port and nothing else", async () => {
    const preview = await token({ runtime: `p${echoPort}`, control: "port" }, "link:abc");
    const seen = await open({ type: "tcp", port: echoPort }, preview);
    await until("opened", () => !!seen.opened);
    seen.connection.write("via preview\n");
    await until("the echo", () => seen.stdout === "VIA PREVIEW\n");
    seen.connection.close();
    await seen.closed;
    // Another port, a run, a shell: refused, each with nothing started.
    for (const request of [{ type: "tcp", port: echoPort + 1 }, { type: "run", argv: ["id"] }, { type: "shell", cols: 80, rows: 24 }] as ControlOpenInput[]) {
      const refused = await open(request, preview);
      await refused.closed;
      expect(refused.error).toBe("this token may only reach its preview's port");
      expect(refused.stdout).toBe("");
    }
    // A preview runtime without the port scope, and the scope without a preview runtime: not tokens this runtime takes.
    for (const assertion of [await token({ runtime: `p${echoPort}` }), await token({ control: "port" }), await token({ runtime: `p${echoPort}`, control: "run" })]) {
      const refused = await open({ type: "tcp", port: echoPort }, assertion);
      await refused.closed;
      expect(refused.opened).toBeUndefined();
      expect(refused.stdout).toBe("");
    }
    expect(server.sessions().tcp).toBe(0);
  });

  it("gives every share link's visitors one small pool of channels together, so they cannot lock the people who may connect out", async () => {
    const asLink = (id: string) => token({ runtime: `p${echoPort}`, control: "port" }, `link:${id}`);
    const held: Seen[] = [];
    // Two links, each under the per-user limit (32), fill the links' pool of 16 between them.
    for (const [id, n] of [["one", 10], ["two", 6]] as const) {
      for (let i = 0; i < n; i++) held.push(await open({ type: "tcp", port: echoPort }, await asLink(id)));
    }
    await until("sixteen opened", () => held.every((seen) => !!seen.opened));
    const third = await open({ type: "tcp", port: echoPort }, await asLink("three"));
    await third.closed;
    expect(third.error).toContain("share links");
    // Someone who may connect still gets a channel.
    const owner = await open({ type: "tcp", port: echoPort });
    await until("the owner's channel", () => !!owner.opened || !!owner.error);
    expect(owner.error).toBeUndefined();
    for (const seen of [...held, owner]) seen.connection.close();
    await until("all closed", () => server.sessions().tcp === 0);
  }, 20_000);

  it("keeps share links' visitors to half of the connections still opening, so the people who may connect always get one", async () => {
    const asLink = (id: string) => token({ runtime: `p${echoPort}`, control: "port" }, `link:${id}`);
    /** A connection that says nothing yet (one of the pending ones), or how it was refused. */
    const silent = (assertion: string) =>
      new Promise<{ socket: WebSocket; opened: boolean }>((resolve) => {
        const socket = new WebSocket(url, { headers: { "x-hangar-assertion": assertion } } as unknown as string[]);
        socket.onopen = () => resolve({ socket, opened: true });
        socket.onerror = () => resolve({ socket, opened: false });
      });
    const links = [];
    for (let i = 0; i < 16; i++) links.push(await silent(await asLink(`flood${i % 3}`)));
    expect(links.every((link) => link.opened)).toBe(true);
    expect((await silent(await asLink("one-more"))).opened).toBe(false);
    // Another half stays for everyone else.
    const others = [];
    for (let i = 0; i < 16; i++) others.push(await silent(await token()));
    expect(others.every((other) => other.opened)).toBe(true);
    for (const each of [...links, ...others]) each.socket.close();
  }, 20_000);
});

describe("context", () => {
  it("lets only the broker's context token write the environment's new name, which later runs see", async () => {
    const user = await open({ type: "context", name: "after" });
    await user.closed;
    expect(user.error).toContain("only the broker");
    const broker = await open({ type: "context", name: "after" }, await token({ control: "context" }));
    await broker.closed;
    expect(broker.exit?.code).toBe(0);
    const seen = await open({ type: "run", argv: ["sh", "-c", "echo $HANGAR_ENV_NAME"] });
    await seen.closed;
    expect(seen.stdout).toBe("after\n");
  });

  it("keeps the newest name when pushes arrive out of order", async () => {
    const push = async (name: string, version: number) => (await open({ type: "context", name, version }, await token({ control: "context" }))).closed;
    await push("fifth", 5);
    await push("third", 3);
    expect(readFileSync(join(dir, "state", "name"), "utf8")).toBe("fifth\n");
    await push("sixth", 6);
    expect(readFileSync(join(dir, "state", "name"), "utf8")).toBe("sixth\n");
  });
});

describe("snapshot", () => {
  it("hands the broker's request to init and answers with the snapshot's id; a user's token cannot ask", async () => {
    const user = await open({ type: "snapshot" });
    await user.closed;
    expect(user.error).toContain("only the broker");
    const runToken = await open({ type: "snapshot" }, await token({ control: "run" }));
    await runToken.closed;
    expect(runToken.error).toContain("only run commands");
    const snapshotToken = await open({ type: "run", argv: ["true"] }, await token({ control: "snapshot" }));
    await snapshotToken.closed;
    expect(snapshotToken.error).toContain("only ask for a snapshot");

    let taken = 0;
    const stop = serveSnapshotRequests(join(dir, "state", "snapshots"), async () => ({ id: `snap-taken${++taken}` }), { intervalMs: 20 });
    try {
      const broker = await open({ type: "snapshot" }, await token({ control: "snapshot" }));
      await broker.closed;
      expect(broker.exit?.code).toBe(0);
      expect(JSON.parse(broker.stdout)).toEqual({ id: "snap-taken1" });
    } finally {
      stop();
    }
    const failing = serveSnapshotRequests(join(dir, "state", "snapshots"), async () => {
      throw new Error("the snapshot is larger than 256mb");
    }, { intervalMs: 20 });
    try {
      const broker = await open({ type: "snapshot" }, await token({ control: "snapshot" }));
      await broker.closed;
      expect(broker.exit?.code).toBe(1);
      expect(broker.stderr).toBe("the snapshot is larger than 256mb\n");
    } finally {
      failing();
    }
    // Nothing is left in the hand-over directory.
    expect(readdirSync(join(dir, "state", "snapshots"))).toEqual([]);
  });
});

describe("pieces", () => {
  it("the ring keeps the newest bytes by absolute offset", () => {
    const ring = new Ring(8);
    ring.write(new TextEncoder().encode("abcdef"));
    expect(decoder.decode(ring.read(2).data)).toBe("cdef");
    ring.write(new TextEncoder().encode("ghijk"));
    expect(ring.start).toBe(3);
    expect(ring.end).toBe(11);
    const old = ring.read(0);
    expect(old.offset).toBe(3);
    expect(decoder.decode(old.data)).toBe("defghijk");
    ring.write(new TextEncoder().encode("0123456789"));
    expect(decoder.decode(ring.read(0).data)).toBe("23456789");
    expect(decoder.decode(ring.read(19, 2).data)).toBe("89");
  });

  it("reads a stat line's session and foreground group, whatever the command's name holds, and stty's keys", () => {
    expect(parseStat("4242 (sh) S 1 4242 4242 34816 4300 4194560 0 0")).toEqual({ session: 4242, tpgid: 4300 });
    // A name with spaces and parentheses: fields count from the last ')'.
    expect(parseStat("77 (a) b (c d) S 1 70 71 34817 80 0")).toEqual({ session: 71, tpgid: 80 });
    expect(sttyKeys("2102:5:4bf:8a3b:3:1c:7f:15:4:0:1:0:11:13:1a:0:12:f:17:16:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0")).toEqual({ intr: 3, susp: 26, eof: 4 });
    expect(sttyKeys("2102:5:4bf:8a3b:7:1c:7f:15:4:0:1:0:11:13:19:0")).toEqual({ intr: 7, susp: 25, eof: 4 });
    expect(sttyKeys("garbage")).toBeUndefined();
  });

  it("frames carry their channel in the first byte", () => {
    expect([...encodeFrame("exit", "{}")]).toEqual([6, 123, 125]);
  });

  it("a uid with no passwd entry gets bash or sh as its login shell", () => {
    const passwd = join(dir, "passwd");
    writeFileSync(passwd, "root:x:0:0:root:/root:/bin/bash\n");
    expect(["/bin/bash", "/usr/bin/bash", "/bin/sh"]).toContain(loginShell({}, passwd, 4242));
    writeFileSync(passwd, "dev:x:4242:4242::/home/dev:/bin/sh\n");
    expect(loginShell({}, passwd, 4242)).toBe("/bin/sh");
  });
});
