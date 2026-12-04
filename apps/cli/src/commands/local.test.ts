import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { cli, tempDir } from "../test-helpers.ts";
import { localPolicy, lockDataDir, providerEnv, selfProviders } from "./server.ts";

const fixtures = join(import.meta.dirname, "..", "fixtures");
/** A built-in provider is this CLI itself: `hangar provider serve memory`. */
const memory = [process.execPath, join(import.meta.dirname, "..", "bin.ts"), "provider", "serve", "memory"];

describe("hangar spec --offline", () => {
  it("resolves defaults, template, repo and request layers and checks policy", async () => {
    const result = await cli(
      ["spec", "--offline", "--defaults", "defaults.jsonc", "--template-dir", "templates", "--template", "python", "--file", "repo.devcontainer.json", "--policy", "policy.yaml", "--user", "alice", "--repo", "https://git.internal/a.git", "--json"],
      { cwd: fixtures },
    );
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const { spec, specHash } = JSON.parse(result.out);
    expect(specHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(spec).toMatchObject({
      image: "registry.internal/python:3.12",
      remoteUser: "dev",
      workspaceFolder: "/workspaces/a",
      postCreateCommand: { "1-template": "pip install uv", "2-repo": "uv sync" },
      hostRequirements: { cpus: 8, memory: "32gb" },
      customizations: {
        hangar: {
          schemaVersion: 1,
          template: "python",
          network: "restricted",
          agents: ["claude-code", "opencode"],
          secrets: ["llm-key"],
          repo: { url: "https://git.internal/a.git" },
          lifecycle: { idleTimeout: "2h" },
        },
      },
    });

    const human = await cli(["spec", "--offline", "--template-dir", "templates"], { cwd: fixtures });
    expect(human.out).toMatch(/"image": "registry\.internal\/base:1"[\s\S]*\nspecHash: sha256:[0-9a-f]{64}\n$/);
    expect(human.out).toContain('"template": "default"');
    expect(human.err).toMatch(/permissive policy/);
  });

  it("reports locked fields and policy denials with their path, and offline flags need --offline", async () => {
    const locked = await cli(["spec", "--offline", "--template-dir", "templates", "--template", "python", "--file", "repo-open-network.json"], { cwd: fixtures });
    expect(locked.code).toBe(1);
    expect(locked.err).toBe("error locked_field: customizations.hangar.network is locked by template python and cannot be changed by the repo's config (at customizations.hangar.network)\n");

    const denied = await cli(["spec", "--offline", "--template-dir", "templates", "--template", "python", "--file", "repo.devcontainer.json", "--policy", "policy.yaml", "--user", "bob"], { cwd: fixtures });
    expect([denied.code, denied.err]).toEqual([4, "error policy_denied: user bob may not use secret llm-key (at customizations.hangar.secrets)\n"]);

    const dir = tempDir();
    writeFileSync(join(dir, "bad.json"), `{ "image": "docker.io/evil:1" }`);
    const image = await cli(["spec", "--offline", "--file", join(dir, "bad.json"), "--policy", join(fixtures, "policy.yaml")]);
    expect(image.err).toBe("error policy_denied: image docker.io/evil:1 is not allowed by policy (at image)\n");

    writeFileSync(join(dir, "typo.json"), `{ "image": "x", "customizations": { "hangar": { "agentz": [] } } }`);
    expect((await cli(["spec", "--offline", "--file", join(dir, "typo.json")])).err).toBe(
      `error invalid_spec: ${join(dir, "typo.json")}: unknown key customizations.hangar.agentz (at customizations.hangar.agentz)\n`,
    );
    expect(await cli(["spec", "--offline", "--template-dir", "templates", "--template", "nope"], { cwd: fixtures })).toMatchObject({ code: 3, err: expect.stringMatching(/^error not_found: template nope not found/) });
    expect(await cli(["spec", "--policy", "policy.yaml"], { cwd: fixtures })).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: --policy needs --offline\nusage: hangar spec \[options\]\n/) });
  });
});

describe("server start --local's policy", () => {
  it("allows everything and keeps snapshots, so fork and resuming a deleted environment work", () => {
    const policy = localPolicy();
    expect(policy.snapshots.enabled).toBe(true);
    expect(policy.images.allow).toEqual(["**"]);
  });
});

describe("server start's providers", () => {
  it("gives --local's provider only what docker needs of the shell's environment", () => {
    const kept = {
      PATH: "/bin",
      HOME: "/home/a",
      DOCKER_HOST: "unix:///x.sock",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel",
      HANGAR_LOG_LEVEL: "debug",
      HANGAR_DOCKER_BIN: "podman",
      HANGAR_DOCKER_PUBLISH_HOST: "0.0.0.0",
      HANGAR_DOCKER_ALLOW_RUN_ARGS: "--shm-size",
      HANGAR_DOCKER_PULL_POLICY: "always",
      HTTPS_PROXY: "http://proxy:3128",
      http_proxy: "http://proxy:3128",
      NO_PROXY: "localhost",
      no_proxy: "localhost",
      SSL_CERT_FILE: "/etc/ssl/ca.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/ca.pem",
    };
    const dropped = { HANGAR_TOKEN: "hgt_x", HANGAR_DOCKER_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "k", GITHUB_TOKEN: "g", HANGAR_DOCKER_BUNDLE_IMAGE: "x:1", HANGAR_DOCKER_NAME_PREFIX: "p", HANGAR_DOCKER_NETWORKS: "{}", NO_PROXY_LIST: "x" };
    expect(providerEnv({ ...kept, ...dropped })).toEqual(kept);
  });

  it("holds one data directory per local server: exclusive, taken over from a dead or reused pid", async () => {
    const dir = tempDir();
    const release = lockDataDir(dir);
    release();
    expect(existsSync(join(dir, "local.pid"))).toBe(false);
    // A pid that is gone, and a live pid that is not a local server (a reused one), are both stale.
    writeFileSync(join(dir, "local.pid"), "999999999\n");
    lockDataDir(dir)();
    writeFileSync(join(dir, "local.pid"), `${process.ppid}\n`);
    lockDataDir(dir)();
    // Six servers starting at once on one directory, free or with a stale pid file: exactly one takes it.
    const racer = join(tempDir(), "race.ts");
    writeFileSync(racer, `import { lockDataDir } from ${JSON.stringify(join(import.meta.dirname, "server.ts"))};\ntry { lockDataDir(process.env.DIR!); console.log("won"); await new Promise((r) => setTimeout(r, 2000)); } catch { console.log("lost"); }\n`);
    const race = () =>
      Promise.all(
        Array.from({ length: 6 }, () => new Promise<string>((done) => {
          const child = spawn(process.execPath, [racer, "server", "start", "--local"], { env: { ...process.env, DIR: dir }, stdio: ["ignore", "pipe", "ignore"] });
          let out = "";
          child.stdout!.on("data", (chunk: Buffer) => (out += chunk));
          child.once("exit", () => done(out.trim()));
        })),
      );
    rmSync(join(dir, "local.pid"), { force: true });
    expect((await race()).filter((r) => r === "won")).toHaveLength(1);
    writeFileSync(join(dir, "local.pid"), "999999999\n");
    expect((await race()).filter((r) => r === "won")).toHaveLength(1);
    expect(existsSync(join(dir, "local.pid.takeover"))).toBe(false);
    // A live `hangar server start --local` holds it.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "server", "start", "--local"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(dir, "local.pid"), `${holder.pid}\n`);
      expect(() => lockDataDir(dir)).toThrow(`is in use by another hangar server start --local (pid ${holder.pid})`);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("runs a provider whose cli is hangar as this same binary", () => {
    const providers = selfProviders({ docker: { cli: ["hangar", "provider", "serve", "docker"], env: {} }, other: { cli: ["/opt/p"], env: {} }, remote: { http: "https://p.example" } });
    expect(providers.docker.cli).toEqual([process.execPath, join(import.meta.dirname, "..", "bin.ts"), "provider", "serve", "docker"]);
    expect(providers.other.cli).toEqual(["/opt/p"]);
    expect(providers.remote).toEqual({ http: "https://p.example" });
  });
});

describe("hangar provider test", () => {
  it("passes the memory provider, run as hangar provider serve memory, and prints a table", async () => {
    const env = { HANGAR_MEMORY_STATE: join(tempDir(), "state.json") };
    const result = await cli(["provider", "test", "--runtime", "echo", "--timeout", "30", "--", ...memory], { env });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^RESULT\s+STEP\s+MS\s+ERROR\npass\s+capabilities speaks hangar\/1/);
    expect(result.out).toMatch(/\n16 of 16 passed\n$/);
    expect(result.err).toMatch(/ok {3}environment becomes ready/);
  });

  it("exits 1 when a step fails", async () => {
    const dir = tempDir();
    const wrapper = join(dir, "broken.mjs");
    // a provider whose status never reports the right owner
    writeFileSync(
      wrapper,
      `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
const result = spawnSync(${JSON.stringify(memory[0])}, [...${JSON.stringify(memory.slice(1))}, process.argv[2]], { input, env: process.env, encoding: "utf8" });
let out = result.stdout;
if (process.argv[2] === "status") out = out.replace('"owner":"conformance"', '"owner":"someone-else"');
process.stdout.write(out);
`,
    );
    const env = { HANGAR_MEMORY_STATE: join(dir, "state.json") };
    const result = await cli(["provider", "test", "--json", "--", process.execPath, wrapper], { env });
    expect(result.code).toBe(1);
    const report = JSON.parse(result.out);
    expect(report.ok).toBe(false);
    expect(report.results.find((r: { name: string }) => r.name === "status reports specHash and owner")).toMatchObject({ ok: false, error: "owner someone-else" });
    expect(await cli(["provider", "test"])).toMatchObject({ code: 2, err: expect.stringMatching(/missing the provider command after --/) });
  });

  it("serves only the kinds it has", async () => {
    expect(await cli(["provider", "serve", "nomad"])).toMatchObject({ code: 2, err: expect.stringMatching(/^error usage: no provider kind nomad; the kinds are docker, kubernetes, ssh, devpod, aws, hetzner, memory/) });
  });
});
