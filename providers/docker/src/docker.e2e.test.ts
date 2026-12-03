import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { cliClient, inProcessClient, runConformance, runCrossProviderConformance, waitForState, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "../../memory/src/index.ts";
import type { VerbResponse } from "@hangar/protocol";
import { dockerProvider } from "./index.ts";
import { silentLogger } from "@hangar/telemetry";

const dockerAvailable = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" }).status === 0;
if (!dockerAvailable) console.warn("skipping docker provider e2e tests: `docker info` failed (no docker daemon)");

const IMAGE = "mirror.gcr.io/library/busybox";
const bundleDir = join(import.meta.dirname, "..", "test", "fixture-bundle");
const prefix = `hangar-test-docker-${randomBytes(3).toString("hex")}`;
const { spec } = resolveSpec({ defaults: { image: IMAGE } });
const runtimes = [{ name: "echo" }];
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const logger = silentLogger;

async function checkConnect({ endpoints }: VerbResponse<"connect">) {
  const echo = endpoints.find((e) => e.runtime === "echo");
  if (!echo || echo.kind !== "ws") throw new Error("no echo endpoint");
  const response = await fetch(echo.url);
  if (response.status !== 200 || (await response.text()).trim() !== "ok") throw new Error(`GET ${echo.url} → ${response.status}`);
}

async function expectConformant(client: ProviderClient) {
  const results = await runConformance(client, { spec, runtimes, checkConnect, timeoutMs: 60_000 });
  expect(results.filter((r) => !r.ok)).toEqual([]);
}

let n = 0;
const request = (patch: object = {}) => ({ requestId: `${prefix}-${n++}`, owner: "e2e", spec, specHash: "sha256:e2e", runtimes, ...patch });

// Every test here drives real containers.
setDefaultTimeout(180_000);

describe.skipIf(!dockerAvailable)("docker provider against real Docker", () => {
  afterAll(() => {
    for (const id of docker("ps", "-aq", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) docker("rm", "-fv", id);
    for (const v of docker("volume", "ls", "-q", "--filter", `name=${prefix}`).split("\n").filter(Boolean)) docker("volume", "rm", "-f", v);
    for (const i of docker("images", "-q", `${prefix}*`).split("\n").filter(Boolean)) spawnSync("docker", ["rmi", "-f", i]);
  });

  it("passes conformance over the CLI transport", async () => {
    const bin = join(import.meta.dirname, "..", "..", "..", "apps", "cli", "src", "bin.ts");
    const env = { ...process.env, HANGAR_DOCKER_BUNDLE_DIR: bundleDir, HANGAR_DOCKER_NAME_PREFIX: prefix };
    await expectConformant(cliClient([process.execPath, bin, "provider", "serve", "docker"], { env, timeoutMs: 120_000 }));
  });

  it("passes conformance in-process with background provisioning", async () => {
    await expectConformant(inProcessClient(dockerProvider({ bundleDir, namePrefix: prefix, background: true }, { logger })));
  });

  it("keeps the workspace across stop/start and never leaks secrets into Docker metadata", async () => {
    const client = inProcessClient(dockerProvider({ bundleDir, namePrefix: prefix }, { logger }));
    const secretSpec = { ...spec, customizations: { hangar: { ...spec.customizations.hangar, secrets: ["llm-key"] } } };
    const { envId } = await client.call("create", request({ spec: secretSpec, secrets: { "llm-key": "sk-e2e-never-in-labels" } }));
    const name = `${prefix}-${envId}`;
    await waitForState(client, envId, ["ready"], { timeoutMs: 30_000 });
    expect(docker("inspect", name)).not.toContain("sk-e2e-never-in-labels");
    expect(docker("exec", name, "cat", "/run/hangar/secrets/inputs")).toContain("sk-e2e-never-in-labels");
    expect(docker("exec", name, "stat", "-c", "%a", "/run/hangar/secrets/inputs")).toBe("400");

    docker("exec", name, "sh", "-c", "echo persisted > /workspace/file.txt && echo home > /root/file.txt");
    await client.call("pause", { envId });
    expect((await client.call("status", { envId })).state).toBe("paused");
    await expect(client.call("resume", { envId })).rejects.toMatchObject({ code: "invalid_spec" });
    await client.call("resume", { envId, secrets: { "llm-key": "sk-e2e-never-in-labels" } });
    await waitForState(client, envId, ["ready"], { timeoutMs: 30_000 });
    expect(docker("exec", name, "cat", "/workspace/file.txt", "/root/file.txt")).toBe("persisted\nhome");
    expect(docker("exec", name, "ls", "/run/hangar")).not.toContain("file.txt");

    await client.call("delete", { envId, keepDisk: true });
    expect(docker("volume", "ls", "-q", "--filter", `name=${name}`)).toContain(`${name}-workspace`);
    await client.call("delete", { envId });
    expect(docker("volume", "ls", "-q", "--filter", `name=${name}`)).toBe("");
  });

  it("reports bootstrap failures and unexpected exits as failed", async () => {
    const client = inProcessClient(dockerProvider({ bundleDir, namePrefix: prefix }, { logger }));
    const failing = { ...spec, containerEnv: { HANGAR_FIXTURE_FAIL: "yes" } };
    const { envId } = await client.call("create", request({ spec: failing }));
    const failed = await waitForState(client, envId, ["failed"], { timeoutMs: 30_000 });
    expect(failed).toMatchObject({ state: "failed", phase: "clone", message: expect.stringContaining("fixture asked to fail") });
    await client.call("delete", { envId });

    const crash = await client.call("create", request());
    await waitForState(client, crash.envId, ["ready"], { timeoutMs: 30_000 });
    docker("exec", `${prefix}-${crash.envId}`, "kill", "-9", "-1");
    const crashed = await waitForState(client, crash.envId, ["failed"], { timeoutMs: 30_000 });
    expect(crashed.message).toMatch(/exited with code/);
    await client.call("delete", { envId: crash.envId });
  });

  it("passes cross-provider conformance: two docker providers on one bridge reach each other's direct address, and moves", async () => {
    // Two providers on one daemon, as two Hangar providers would be: each its own prefix, the same bridge.
    const a = inProcessClient(dockerProvider({ bundleDir, namePrefix: `${prefix}-a`, directNetwork: "e2e-bridge" }, { logger }));
    const b = inProcessClient(dockerProvider({ bundleDir, namePrefix: `${prefix}-b`, directNetwork: "e2e-bridge" }, { logger }));
    const results = await runCrossProviderConformance(a, b, {
      spec,
      runtimes,
      timeoutMs: 60_000,
      // From inside B, A's direct address (its bridge IP) answers: the echo runtime there, on the same address.
      checkPair: async ({ a: sideA, b: sideB, shared }) => {
        expect(shared).toEqual(["e2e-bridge"]);
        const address = new URL(sideA.control.direct![0]!).hostname;
        expect(docker("exec", `${prefix}-b-${sideB.envId}`, "wget", "-q", "-O", "-", `http://${address}:8080/`)).toBe("ok");
      },
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("passes cross-provider conformance against the memory provider (no shared network: relayed)", async () => {
    const results = await runCrossProviderConformance(inProcessClient(dockerProvider({ bundleDir, namePrefix: prefix }, { logger })), inProcessClient(memoryProvider({ readyAfterMs: 0 })), {
      spec,
      runtimes,
      timeoutMs: 60_000,
      checkPair: async ({ shared }) => expect(shared).toEqual([]),
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("copies a bundle image into a shared volume once", async () => {
    const bundleImage = `${prefix}-bundle:1`;
    execFileSync("docker", ["build", "-q", "-t", bundleImage, "-f", "-", bundleDir], { input: `FROM ${IMAGE}\nCOPY . /opt/hangar\n` });
    const client = inProcessClient(dockerProvider({ bundleImage, namePrefix: prefix }, { logger }));
    const { envId } = await client.call("create", request());
    await waitForState(client, envId, ["ready"], { timeoutMs: 30_000 });
    await checkConnect(await client.call("connect", { envId }));
    expect(docker("volume", "ls", "-q", "--filter", `name=${prefix}-bundle-`).split("\n")).toHaveLength(1);
    await client.call("delete", { envId });
  });
});
