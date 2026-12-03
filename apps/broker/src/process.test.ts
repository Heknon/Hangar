import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { join } from "node:path";

/**
 * The broker and the gateway as a process of their own, as `hangar server start` runs them: no request a stranger
 * can send ends the process, or reaches its last-resort error handler.
 */

let child: ChildProcess;
let output = "";
let exited: string | undefined;
let brokerUrl = "";
let gatewayUrl = "";

beforeAll(async () => {
  child = spawn(process.execPath, [join(import.meta.dirname, "process-fixture.ts")], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (data) => (output += data));
  child.stderr!.on("data", (data) => (output += data));
  child.on("exit", (code, signal) => (exited = `code ${code}, signal ${signal}`));
  const deadline = Date.now() + 30_000;
  while (!/GATEWAY (\S+)/.test(output)) {
    if (exited || Date.now() > deadline) throw new Error(`the fixture did not start (${exited ?? "timed out"}):\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  brokerUrl = /BROKER (\S+)/.exec(output)![1]!;
  gatewayUrl = /GATEWAY (\S+)/.exec(output)![1]!;
});

afterAll(() => {
  child?.kill();
});

const MiB = 1024 * 1024;

/**
 * A chunked POST (no content-length) of `size` bytes, written a MiB at a time. With `abortAfter` the client goes
 * away after that many bytes. Resolves with the status, or the client's error once the server cuts it off.
 */
function chunkedPost(url: string, size: number, options: { host?: string; abortAfter?: number } = {}): Promise<number | string> {
  return new Promise((resolve) => {
    const req = request(url, { method: "POST", headers: { "content-type": "application/json", ...(options.host ? { host: options.host } : {}) } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", (error) => resolve(error.message));
    let sent = 0;
    const write = () => {
      while (sent < size) {
        if (options.abortAfter !== undefined && sent >= options.abortAfter) {
          req.destroy();
          resolve("aborted");
          return;
        }
        sent += MiB;
        if (!req.write("p".repeat(MiB))) return void req.once("drain", write);
      }
      req.end();
    };
    write();
  });
}

const alive = async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(exited).toBeUndefined();
  expect((await fetch(`${brokerUrl}/healthz`)).status).toBe(200);
  expect((await fetch(`${gatewayUrl}/healthz`)).status).toBe(200);
  // Nothing got as far as the process's own handler: each request's failure was handled where it happened.
  expect(output).not.toMatch(/TypeError|Uncaught|uncaught/);
};

describe("a broker and gateway process (round 4)", () => {
  it("survives a chunked body over the JSON limit to every unauthenticated route that reads one", async () => {
    for (const path of ["/v1/auth/login", "/v1/auth/session", "/v1/auth/invites:accept"]) {
      const status = await chunkedPost(`${brokerUrl}${path}`, 4 * MiB);
      // The broker answers 413, or cuts the upload off after answering: either way it is still serving.
      expect(status === 413 || typeof status === "string").toBe(true);
      await alive();
    }
  });

  it("survives a client that goes away partway through a chunked body", async () => {
    expect(await chunkedPost(`${brokerUrl}/v1/auth/login`, 4 * MiB, { abortAfter: MiB / 2 })).toBe("aborted");
    expect(await chunkedPost(`${brokerUrl}/v1/auth/login`, 4 * MiB, { abortAfter: 2 * MiB })).toBe("aborted");
    await alive();
  });

  it("the gateway survives chunked bodies, finished or cut off, to a route and to no route", async () => {
    for (const host of ["e-0123456789abcdef--web.gw.test", "nothing.gw.test"]) {
      await chunkedPost(`${gatewayUrl}/`, 4 * MiB, { host });
      expect(await chunkedPost(`${gatewayUrl}/`, 4 * MiB, { host, abortAfter: MiB })).toBe("aborted");
    }
    await chunkedPost(`${gatewayUrl}/e/e-0123456789abcdef/web/`, 4 * MiB);
    await alive();
  });

  it("a failure nothing caught is logged, and the process goes on (the server's last resort)", () => {
    const run = spawnSync(process.execPath, [join(import.meta.dirname, "process-fixture.ts"), "throw"], { encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("ALIVE");
    expect(run.stdout + run.stderr).toContain("Uncaught exception; the server keeps serving");
    expect(run.stdout + run.stderr).toContain("Uncaught rejection; the server keeps serving");
  });
});
