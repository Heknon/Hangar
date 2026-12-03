import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { cliClient, inProcessClient, runConformance, waitForState } from "@hangar/provider-kit";
import { devcontainerFor, devpodProvider, parseConfig } from "./index.ts";

const FAKE = join(import.meta.dirname, "..", "test", "fake-devpod.mjs");
const FEATURE = join(import.meta.dirname, "..", "test", "fake-feature");

const spec = resolveSpec({
  defaults: {
    image: "mirror.gcr.io/library/alpine:3.20",
    containerEnv: { LANG: "C.UTF-8", KEY: "${secret:llm-key}" },
    remoteEnv: { EDITOR: "vi" },
    postCreateCommand: "make setup",
    features: { "ghcr.io/devcontainers/features/node:1": { version: "22" } },
    customizations: { vscode: { extensions: ["x"] }, hangar: { secrets: ["llm-key"], lifecycle: { persistent: true } } },
  },
}).spec;

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fakeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "hangar-test-devpod-"));
  dirs.push(dir);
  const env = { FAKE_DEVPOD_STATE: join(dir, "devpod.json"), FAKE_DEVPOD_LOG: join(dir, "argv.jsonl") };
  Object.assign(process.env, env);
  const config = { binary: [process.execPath, FAKE], provider: "docker", providerOptions: { DOCKER_PATH: "docker" }, bundleFeature: "registry.internal/hangar/features/hangar-agents:0.1", stateDir: join(dir, "state") };
  const argv = () => readFileSync(env.FAKE_DEVPOD_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  const devpodState = () => JSON.parse(readFileSync(env.FAKE_DEVPOD_STATE, "utf8")) as Record<string, { run: { inputs?: { secrets: object } } }>;
  return { dir, env, config, argv, devpodState };
}

describe("devcontainer generation", () => {
  it("drops what bootstrap owns and injects the bundle Feature and /run/hangar tmpfs", () => {
    const config = parseConfig({ provider: "docker", bundleFeature: "registry.internal/hangar/features/hangar-agents:0.1" });
    expect(devcontainerFor(spec, config)).toEqual({
      image: "mirror.gcr.io/library/alpine:3.20",
      containerEnv: { LANG: "C.UTF-8" },
      remoteEnv: { EDITOR: "vi" },
      features: { "ghcr.io/devcontainers/features/node:1": { version: "22" }, "registry.internal/hangar/features/hangar-agents:0.1": {} },
      mounts: ["type=tmpfs,target=/run/hangar"],
      customizations: { vscode: { extensions: ["x"] } },
    });
    expect(devcontainerFor(spec, parseConfig({ provider: "docker", bundleFeature: "/opt/feature" })).features).toHaveProperty(["./hangar-agents"]);
    expect(() => devcontainerFor({ ...spec, image: undefined, build: { dockerfile: "Dockerfile" } }, config)).toThrow(/build context/);
  });
});

describe("devpod provider with a fake devpod CLI", () => {
  it("passes conformance in-process and drives devpod as documented", async () => {
    const fake = fakeEnv();
    const client = inProcessClient(devpodProvider({ config: fake.config }));
    const results = await runConformance(client, { spec, runtimes: [{ name: "t3-server" }], timeoutMs: 15_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);

    const calls = fake.argv();
    const up = calls.find((a) => a[0] === "up" && a.includes("--provider"))!;
    expect(up).toEqual([
      "up",
      expect.stringMatching(/state\/env-[0-9a-f]{12}\/workspace$/),
      "--id",
      expect.stringMatching(/^hangar-env-[0-9a-f]{12}$/),
      "--ide",
      "none",
      "--provider",
      "docker",
      "--configure-ssh=false",
      "--provider-option",
      "DOCKER_PATH=docker",
    ]);
    expect(calls).toContainEqual(["up", up[3]!, "--ide", "none", "--configure-ssh=false"]);
    expect(calls).toContainEqual(["stop", up[3]!]);
    expect(calls).toContainEqual(["delete", up[3]!, "--force"]);
    expect(calls).toContainEqual(["status", up[3]!, "--output", "json"]);
    expect(calls).toContainEqual(["list", "--output", "json"]);
    expect(calls.filter((a) => a[0] === "ssh").every((a) => a.slice(2, 6).join(" ") === "--user root --start-services=false --agent-forwarding=false")).toBe(true);
    expect(readdirSync(fake.config.stateDir)).toEqual([]);
  });

  it("takes an envId another provider gave, the ssh provider's env-<host>-<id> too, and finds it again (review round 2)", async () => {
    const fake = fakeEnv();
    const client = inProcessClient(devpodProvider({ config: fake.config }));
    expect((await client.call("capabilities", {})).envIds).toEqual({ hosted: true, maxLength: 36 });
    const request = { requestId: "moved", owner: "alice", spec, specHash: "h", labels: {}, runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "k" } };
    for (const envId of ["env-h0-abc1", "env-moved0zz"]) {
      expect((await client.call("create", { ...request, requestId: `moved-${envId}`, envId })).envId).toBe(envId);
      expect((await waitForState(client, envId, ["ready"], { timeoutMs: 15_000 })).envId).toBe(envId);
      await client.call("delete", { envId });
    }
    await expect(client.call("create", { ...request, requestId: "too-long", envId: `env-${"h".repeat(20)}-${"a".repeat(12)}` })).rejects.toMatchObject({ code: "invalid_spec" });
  });

  it("delivers secrets over ssh only, connects through devpod ssh, and reports up failures", async () => {
    const fake = fakeEnv();
    const client = inProcessClient(devpodProvider({ config: fake.config }));
    const { envId } = await client.call("create", { requestId: "r1", owner: "alice", spec, specHash: "h", runtimes: [{ name: "t3-server" }], secrets: { "llm-key": "s3cret" } });
    await waitForState(client, envId, ["ready"], { timeoutMs: 10_000 });
    expect(fake.devpodState()[`hangar-${envId}`]!.run.inputs).toMatchObject({ envId, owner: "alice", secrets: { "llm-key": "s3cret" } });
    const sidecar = readFileSync(join(fake.config.stateDir, envId, "hangar.json"), "utf8");
    expect(sidecar).not.toContain("s3cret");
    expect(JSON.parse(readFileSync(join(fake.config.stateDir, envId, "workspace", ".devcontainer", "devcontainer.json"), "utf8")).customizations).toEqual({ vscode: { extensions: ["x"] } });

    expect((await client.call("connect", { envId })).endpoints).toEqual([
      {
        runtime: "t3-server",
        kind: "ssh",
        host: `hangar-${envId}.devpod`,
        port: 22,
        user: "root",
        proxyCommand: `devpod ssh --stdio --user root hangar-${envId}`,
        credential: { type: "none" },
      },
    ]);

    await client.call("pause", { envId });
    await client.call("resume", { envId, secrets: { "llm-key": "rotated" } });
    await waitForState(client, envId, ["ready"], { timeoutMs: 10_000 });
    expect(fake.devpodState()[`hangar-${envId}`]!.run.inputs).toMatchObject({ secrets: { "llm-key": "rotated" } });

    process.env.FAKE_DEVPOD_FAIL_UP = "1";
    try {
      const failed = await client.call("create", { requestId: "r2", owner: "alice", spec, specHash: "h", runtimes: [] });
      const status = await waitForState(client, failed.envId, ["failed"], { timeoutMs: 10_000 });
      expect(status.message).toMatch(/devpod up exited 1: fatal simulated up failure/);
    } finally {
      delete process.env.FAKE_DEVPOD_FAIL_UP;
    }
  });

  it("passes conformance over the CLI transport", async () => {
    const fake = fakeEnv();
    const configFile = join(fake.dir, "devpod-provider.json");
    writeFileSync(configFile, JSON.stringify(fake.config));
    const client = cliClient([process.execPath, join(import.meta.dirname, "..", "..", "..", "apps", "cli", "src", "bin.ts"), "provider", "serve", "devpod", "--config", configFile], { env: { ...process.env, ...fake.env } });
    const results = await runConformance(client, { spec, runtimes: [{ name: "t3-server" }], timeoutMs: 15_000 });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });
});

/** HANGAR_DEVPOD_E2E_BINARY=/path/to/devpod (with its docker provider added) runs conformance for real. */
const realBinary = process.env.HANGAR_DEVPOD_E2E_BINARY;
describe.skipIf(!realBinary || !existsSync(realBinary))("devpod provider with the real devpod CLI", () => {
  it("passes conformance on the docker provider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-test-devpod-e2e-"));
    dirs.push(dir);
    const config = {
      binary: realBinary!,
      ...(process.env.HANGAR_DEVPOD_E2E_HOME ? { devpodHome: process.env.HANGAR_DEVPOD_E2E_HOME } : {}),
      provider: "docker",
      bundleFeature: FEATURE,
      stateDir: join(dir, "state"),
      timeoutMs: 120_000,
    };
    const e2eSpec = resolveSpec({ defaults: { image: "mirror.gcr.io/library/alpine:3.20", customizations: { hangar: { lifecycle: { persistent: true } } } } }).spec;
    const results = await runConformance(inProcessClient(devpodProvider({ config })), { spec: e2eSpec, runtimes: [{ name: "t3-server" }], timeoutMs: 300_000, log: console.log });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  }, 600_000);
});
