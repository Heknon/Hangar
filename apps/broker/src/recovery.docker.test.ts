import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, expect, it } from "vitest";
import type { Environment, State } from "@hangar/protocol";
import { permissivePolicy } from "@hangar/core";
import { inProcessClient } from "@hangar/provider-kit";
import { dockerProvider } from "@hangar/provider-docker";
import { startBroker, type RunningBroker } from "./server.ts";
import { principal, tempDir, testConfig, testDb, testTemplates } from "./testkit.ts";
import { silentLogger } from "@hangar/telemetry";

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const prefix = `hangar-test-recover-${randomBytes(3).toString("hex")}`;
const bundleDir = join(import.meta.dirname, "..", "..", "..", "providers", "docker", "test", "fixture-bundle");
let broker: RunningBroker | undefined;

afterAll(async () => {
  await broker?.close();
  for (const id of execFileSync("docker", ["ps", "-aq", "--filter", `name=${prefix}`], { encoding: "utf8" }).split("\n").filter(Boolean)) {
    spawnSync("docker", ["rm", "-f", id]);
  }
  for (const v of execFileSync("docker", ["volume", "ls", "-q", "--filter", `name=${prefix}`], { encoding: "utf8" }).split("\n").filter(Boolean)) {
    spawnSync("docker", ["volume", "rm", "-f", v]);
  }
});

async function until(get: () => Promise<Environment>, states: State[], timeoutMs = 30_000): Promise<Environment> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const env = await get();
    if (states.includes(env.state)) return env;
    if (Date.now() > deadline) throw new Error(`still ${env.state} (${env.message ?? ""})`);
    await sleep(200);
  }
}

it.skipIf(!dockerOk)("recovers a killed Docker environment to ready, with the recovery visible in between", { timeout: 120_000 }, async () => {
  broker = await startBroker(testConfig(tempDir()), {
    db: testDb(),
    providers: { local: inProcessClient(dockerProvider({ bundleDir, namePrefix: prefix }, { logger: silentLogger })) },
    policy: permissivePolicy(),
    templates: testTemplates(),
    reaper: false,
    logger: silentLogger,
  });
  const alice = principal("alice");
  const get = () => broker!.broker.get(alice, envId);
  const { envId } = await broker.broker.create(alice, { spec: { image: "mirror.gcr.io/library/busybox" }, runtimes: ["echo"] });
  await until(get, ["ready"]);

  execFileSync("docker", ["kill", `${prefix}-${envId}`]);
  await until(get, ["stopped", "failed"]);
  expect(await broker.broker.recover()).toEqual([envId]);
  const recovering = await get();
  expect(recovering.recovery).toMatchObject({ attempt: 1, lastProblem: { code: "environment_crashed" } });
  expect(recovering.problem?.code).toBe("environment_crashed");

  await until(get, ["ready"]);
  await broker.broker.recover();
  const healthy = await get();
  expect(healthy.recovery).toBeUndefined();
  const connect = await broker.broker.connect(alice, envId);
  expect(connect.endpoints).toHaveLength(1);
});
