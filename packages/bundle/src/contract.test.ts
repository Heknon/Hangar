import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, insideByExec, runContractConformance, runCrossProviderConformance } from "@hangar/provider-kit";
import { dockerProvider } from "@hangar/provider-docker";
import { silentLogger } from "@hangar/telemetry";
import { buildBundle } from "./build.ts";

/**
 * The environment contract (next.md section 19) on a real Docker daemon with the real bundle: a plain Debian
 * image, a non-root remoteUser, and every check run from inside the container.
 */
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerOk) console.warn("skipping the docker contract test: `docker info` failed");

const bundleOut = mkdtempSync(join(tmpdir(), "hangar-test-contract-bundle-"));
const prefix = `hangar-test-contract-${process.pid}`;

describe.skipIf(!dockerOk)("docker provider and the environment contract, from inside", () => {
  beforeAll(async () => {
    await buildBundle({ agents: [], t3: false, python: false, forgeClis: false, outDir: bundleOut });
  }, 300_000);
  afterAll(() => {
    const ids = spawnSync("docker", ["ps", "-aq", "--filter", `name=${prefix}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (ids.length) spawnSync("docker", ["rm", "-fv", ...ids], { stdio: "ignore" });
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${prefix}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (volumes.length) spawnSync("docker", ["volume", "rm", "-f", ...volumes], { stdio: "ignore" });
    rmSync(bundleOut, { recursive: true, force: true });
  });

  it("meets every item of the contract", async () => {
    const provider = dockerProvider({ bundleDir: join(bundleOut, "opt", "hangar"), namePrefix: prefix, region: "eu-de" }, { logger: silentLogger });
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", remoteUser: "dev" } });
    const exec = async (envId: string, argv: string[]) => {
      const r = spawnSync("docker", ["exec", `${prefix}-${envId}`, ...argv], { encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout };
    };
    const results = await runContractConformance(inProcessClient(provider), { spec, exec, timeoutMs: 120_000, log: (line) => process.stdout.write(`  ${line}\n`) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("inside, the user, paths and variables are the contract's, in hooks, login shells and runtimes");
  }, 300_000);

  it("is the same environment on two providers, and after a move from one to the other (review S10)", async () => {
    const provider = (side: string) => dockerProvider({ bundleDir: join(bundleOut, "opt", "hangar"), namePrefix: `${prefix}-${side}` }, { logger: silentLogger });
    const { spec } = resolveSpec({
      defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", remoteUser: "dev", containerEnv: { APP_MODE: "test" }, hostRequirements: { cpus: 1, memory: "512mb" } },
    });
    const exec = (side: string) => async (envId: string, argv: string[]) => {
      const r = spawnSync("docker", ["exec", `${prefix}-${side}-${envId}`, ...argv], { encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout };
    };
    const results = await runCrossProviderConformance(inProcessClient(provider("a")), inProcessClient(provider("b")), {
      spec,
      inside: { a: insideByExec(exec("a")), b: insideByExec(exec("b")) },
      timeoutMs: 120_000,
      log: (line) => process.stdout.write(`  ${line}\n`),
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("inside, each is the environment the spec asks for: user, workspace, size and variables, the same on both");
  }, 400_000);
});
