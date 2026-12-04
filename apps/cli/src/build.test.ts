import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { compileCli, hostTarget, viteBin } from "./build.ts";
import { tempDir } from "./test-helpers.ts";

const linuxX64 = process.platform === "linux" && process.arch === "x64";
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const ROOT = join(import.meta.dirname, "..", "..", "..");
const FAKE_DEVPOD = join(ROOT, "providers", "devpod", "test", "fake-devpod.mjs");
const FIXTURE_BUNDLE = join(ROOT, "providers", "docker", "test", "fixture-bundle");

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
/** Two free ports in a row, for --local's API and gateway. */
async function freePair(): Promise<number> {
  for (;;) {
    const port = await freePort();
    if (port < 65000 && (await new Promise<boolean>((done) => createServer().once("error", () => done(false)).listen(port + 1, "127.0.0.1", function (this: Server) { this.close(() => done(true)); })))) return port;
  }
}

describe("this machine's CLI", () => {
  it("is copied as apps/cli/dist/hangar for the platforms Hangar builds for", () => {
    expect(hostTarget("linux", "x64")).toBe("linux-x64");
    expect(hostTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(hostTarget("win32", "x64")).toBe("windows-x64");
    expect(hostTarget("freebsd", "x64")).toBeUndefined();
  });
});

describe("the console build", () => {
  it("runs the workspace's vite, at the version bun.lock pins", () => {
    const bin = viteBin();
    expect(bin.startsWith(join(ROOT, "node_modules"))).toBe(true);
    const pinned = /"vite": \["vite@([^"]+)"/.exec(readFileSync(join(ROOT, "bun.lock"), "utf8"))![1];
    expect(JSON.parse(readFileSync(join(dirname(bin), "..", "package.json"), "utf8")).version).toBe(pinned);
  });
});

describe.skipIf(!linuxX64)("the compiled linux-x64 CLI", () => {
  const out = tempDir();
  const binary = compileCli("linux-x64", out);
  const slim = compileCli("linux-x64", out, "environment");
  const run = (program: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(program, args, { encoding: "utf8", cwd: tempDir(), env: { PATH: process.env.PATH ?? "", HOME: tempDir(), HANGAR_CONFIG: join(tempDir(), "config.json"), ...env } });

  it("runs on its own, and Bun's own options never reach its arguments", () => {
    for (const env of [{}, { BUN_OPTIONS: "--smol" }] as Record<string, string>[]) {
      const version = run(binary, ["version"], env);
      expect([version.status, version.stderr, version.stdout]).toEqual([0, "", "hangar 0.1.0\n"]);
    }
    expect(run(binary, ["help"]).stdout).toMatch(/^Administration\n {2}provider <verb>/m);
  });

  it("is its own provider: the conformance suite passes against hangar provider serve memory", () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json") };
    const tested = run(binary, ["provider", "test", "--runtime", "echo", "--timeout", "30", "--", binary, "provider", "serve", "memory"], env);
    expect([tested.status, tested.stdout.trim().split("\n").at(-1)]).toEqual([0, "16 of 16 passed"]);
  });

  it("runs devpod's detached worker as itself: conformance passes against hangar provider serve devpod", () => {
    const dir = tempDir();
    const config = join(dir, "devpod.json");
    writeFileSync(config, JSON.stringify({ binary: [process.execPath, FAKE_DEVPOD], provider: "docker", providerOptions: { DOCKER_PATH: "docker" }, bundleFeature: "registry.internal/hangar/features/hangar-agents:0.1", stateDir: join(dir, "state") }));
    const env = { FAKE_DEVPOD_STATE: join(dir, "devpod.json.state"), FAKE_DEVPOD_LOG: join(dir, "argv.jsonl") };
    const tested = run(binary, ["provider", "test", "--image", "mirror.gcr.io/library/alpine:3.20", "--runtime", "t3-server", "--timeout", "30", "--", binary, "provider", "serve", "devpod", "--config", config], env);
    expect([tested.status, tested.stdout.trim().split("\n").at(-1)], tested.stdout + tested.stderr).toEqual([0, "16 of 16 passed"]);
  });

  it("builds the slim environment program without the server, gateway, provider and airgap", () => {
    const version = run(slim, ["version"]);
    expect([version.status, version.stdout]).toEqual([0, "hangar 0.1.0 (environment build)\n"]);
    expect(run(slim, ["server", "start"]).status).toBe(2);
    expect(run(slim, ["help"], { HANGAR_ENV_ID: "env-x" }).stdout).toMatch(/^Inside an environment\n {2}zone <verb>/m);
    // The broker, PGlite, the providers and the console stay out of it.
    const { size: full } = Bun.file(binary);
    const { size: small } = Bun.file(slim);
    expect(full - small).toBeGreaterThan(15_000_000);
  });

  describe.skipIf(!dockerOk)("server start --local", () => {
    const children: ChildProcess[] = [];
    afterAll(() => {
      for (const child of children) child.kill("SIGKILL");
    });
    /** Starts --local and resolves with its stderr once it is serving, or with its exit when it stops first. */
    const start = (args: string[], config: string) =>
      new Promise<{ child: ChildProcess; err: string; code: number | null }>((done) => {
        const child = spawn(binary, ["server", "start", "--local", ...args], { env: { PATH: process.env.PATH ?? "", HOME: tempDir(), USER: "builder", HANGAR_CONFIG: config }, stdio: ["ignore", "ignore", "pipe"] });
        children.push(child);
        let err = "";
        child.stderr!.on("data", (chunk: Buffer) => {
          err += chunk;
          if (err.includes("next: hangar new")) done({ child, err, code: null });
        });
        child.once("exit", (code) => done({ child, err, code }));
      });
    const stop = (child: ChildProcess) => new Promise<number | null>((done) => (child.once("exit", (code) => done(code)), child.kill("SIGTERM")));

    it("serves the console from the binary, keeps its data private, and has one server per data directory", async () => {
      const data = join(tempDir(), "data");
      const config = join(tempDir(), "config.json");
      const port = await freePair();
      const first = await start(["--port", String(port), "--data", data, "--bundle", FIXTURE_BUNDLE], config);
      expect(first.code, first.err).toBeNull();
      expect(first.err).toContain(`API and console  http://127.0.0.1:${port}`);
      expect(first.err).toContain(`bundle           ${FIXTURE_BUNDLE} (--bundle)`);
      expect(first.err).toContain(`This CLI now uses it (instance local-${port}).`);
      const page = await fetch(`http://127.0.0.1:${port}/`);
      expect([page.status, page.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
      expect(await page.text()).toMatch(/<div id="root">/);
      // The data directory and everything in it (Postgres's own files included) are the owner's alone.
      expect(statSync(data).mode & 0o777).toBe(0o700);
      const open: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if ((statSync(path).mode & 0o077) !== 0) open.push(path);
          if (entry.isDirectory()) walk(path);
        }
      };
      walk(data);
      expect(open).toEqual([]);

      const again = await start(["--port", String(await freePair()), "--data", data, "--bundle", FIXTURE_BUNDLE], config);
      expect([again.code, again.err]).toEqual([1, expect.stringMatching(/^error conflict: .* is in use by another hangar server start --local \(pid \d+\); stop it, or pass --data <dir> for a second one\n/)]);
      expect(await stop(first.child)).toBe(0);
    }, 120_000);

    it("refuses a port that is taken before it starts anything, and a bundle it cannot get", async () => {
      const port = await freePair();
      const taken = createServer().listen(port + 1, "127.0.0.1");
      await new Promise((done) => taken.once("listening", done));
      try {
        const busy = await start(["--port", String(port), "--data", join(tempDir(), "d"), "--bundle", FIXTURE_BUNDLE], join(tempDir(), "c.json"));
        expect([busy.code, busy.err]).toEqual([1, `error conflict: port ${port + 1} (the gateway) is in use; --local uses --port and the port after it, so pass --port <n> with two free ports\n`]);
        // Nothing listens on the API port it would have used.
        expect(await fetch(`http://127.0.0.1:${port}/healthz`).then(() => "answered", () => "nothing")).toBe("nothing");
      } finally {
        taken.close();
      }
      const missing = await start(["--port", String(await freePair()), "--data", join(tempDir(), "d"), "--bundle", "registry.invalid/hangar/no-such-bundle:0"], join(tempDir(), "c.json"));
      expect(missing.code).toBe(5);
      expect(missing.err).toMatch(/error backend_unavailable: the bundle image registry\.invalid\/hangar\/no-such-bundle:0 \(--bundle\) is not on this machine and cannot be pulled \(.*\); pass --bundle <dir\|image>, or build one with bun packages\/bundle\/src\/build\.ts/);
    }, 120_000);
  });
});
