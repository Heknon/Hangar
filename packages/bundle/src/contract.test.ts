import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveSpec } from "@hangar/core";
import { inProcessClient, runContractConformance } from "@hangar/provider-kit";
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
    if (ids.length) spawnSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `name=${prefix}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (volumes.length) spawnSync("docker", ["volume", "rm", "-f", ...volumes], { stdio: "ignore" });
    rmSync(bundleOut, { recursive: true, force: true });
  });

  it("meets every item of the contract", { timeout: 300_000 }, async () => {
    const provider = dockerProvider({ bundleDir: join(bundleOut, "opt", "hangar"), namePrefix: prefix, region: "eu-de" }, { logger: silentLogger });
    const { spec } = resolveSpec({ defaults: { image: "mirror.gcr.io/library/debian:bookworm-slim", remoteUser: "dev" } });
    const exec = async (envId: string, argv: string[]) => {
      const r = spawnSync("docker", ["exec", `${prefix}-${envId}`, ...argv], { encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout };
    };
    const results = await runContractConformance(inProcessClient(provider), { spec, exec, timeoutMs: 120_000, log: (line) => process.stdout.write(`  ${line}\n`) });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.name)).toContain("inside, the user, paths and variables are the contract's, in hooks, login shells and runtimes");
  });
});
