import { randomUUID } from "node:crypto";
import { HangarError, PROTOCOL, type ResolvedSpec, type RuntimeRequest, type VerbResponse } from "@hangar/protocol";
import { specHash } from "@hangar/core";
import { waitForState, type ProviderClient } from "./client.ts";

export interface ConformanceOptions {
  spec: ResolvedSpec;
  runtimes?: RuntimeRequest[];
  /** Extra check against the connect result, e.g. open the WebSocket. */
  checkConnect?: (result: VerbResponse<"connect">) => Promise<void>;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export interface ConformanceResult {
  name: string;
  ok: boolean;
  error?: string;
  ms: number;
}

async function expectError(code: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof HangarError && error.code === code) return;
    throw new Error(`expected ${code}, got ${error instanceof HangarError ? error.code : String(error)}`);
  }
  throw new Error(`expected ${code}, got success`);
}

/**
 * The suite every provider must pass: create → ready → connect → stop → start → delete, idempotency,
 * and the error cases. Runs against any transport.
 */
export async function runConformance(client: ProviderClient, options: ConformanceOptions): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  let envId = "";
  let failedOnce = false;

  const step = async (name: string, fn: () => Promise<void>) => {
    const started = Date.now();
    if (failedOnce && name !== "delete removes the environment") {
      results.push({ name, ok: false, error: "skipped after an earlier failure", ms: 0 });
      return;
    }
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
      log(`ok   ${name} (${Date.now() - started} ms)`);
    } catch (error) {
      failedOnce = true;
      const message = error instanceof Error ? error.message : String(error);
      results.push({ name, ok: false, error: message, ms: Date.now() - started });
      log(`FAIL ${name}: ${message}`);
    }
  };

  const capabilities = await client.call("capabilities", {});
  const requestId = randomUUID();
  const create = {
    requestId,
    owner: "conformance",
    spec: options.spec,
    specHash: specHash(options.spec),
    labels: { "hangar.dev/conformance": "true" },
    runtimes: options.runtimes ?? [],
  };

  await step("capabilities speaks hangar/1", async () => {
    if (!capabilities.protocols.includes(PROTOCOL)) throw new Error(`protocols: ${capabilities.protocols.join(", ")}`);
  });
  await step("refuses an unknown protocol major", () =>
    expectError("unsupported_protocol", () => client.call("status", { protocol: "hangar/2", envId: "x" })),
  );
  await step("capabilities describes its pause levels", async () => {
    if (!capabilities.pause.length) throw new Error("capabilities.pause is empty: every provider has at least one pause level");
  });
  if (capabilities.estimate) {
    await step("estimate prices the spec and each pause level", async () => {
      const estimate = await client.call("estimate", { spec: options.spec, sources: capabilities.estimate!.sources });
      if (!capabilities.estimate!.sources.includes(estimate.pricingSource as "live" | "bundled")) throw new Error(`priced from ${estimate.pricingSource}, which it does not advertise`);
      if (!(estimate.costHourly > 0)) throw new Error(`costHourly ${estimate.costHourly}`);
      const missing = capabilities.pause.find((d) => !estimate.levels.some((l) => l.level === d.level));
      if (missing) throw new Error(`no price for pause level ${missing.level}`);
    });
  }
  await step("status of an unknown env is not_found", () => expectError("not_found", () => client.call("status", { envId: "env-does-not-exist" })));
  await step("refuses unsupported fields", async () => {
    const field = ["dockerComposeFile", "runArgs", "mounts", "forwardPorts"].find((f) => !capabilities.supportedFields.includes(f));
    if (!field) return;
    const spec = { ...options.spec, [field]: field === "dockerComposeFile" ? "compose.yml" : [] };
    await expectError("unsupported_field", () => client.call("create", { ...create, requestId: randomUUID(), spec, specHash: specHash(spec) }));
  });
  await step("create is accepted", async () => {
    envId = (await client.call("create", create)).envId;
    if (!envId) throw new Error("no envId");
  });
  await step("create is idempotent by requestId", async () => {
    const again = await client.call("create", create);
    if (again.envId !== envId) throw new Error(`second create returned ${again.envId}, expected ${envId}`);
  });
  await step("environment becomes ready", async () => {
    await waitForState(client, envId, ["ready"], { timeoutMs, onStatus: (s) => log(`     ${s.state}${s.phase ? ` (${s.phase})` : ""}`) });
  });
  await step("status reports specHash and owner", async () => {
    const status = await client.call("status", { envId });
    if (status.specHash !== create.specHash) throw new Error(`specHash ${status.specHash}`);
    if (status.owner !== "conformance") throw new Error(`owner ${status.owner}`);
  });
  await step("list finds it by owner and label", async () => {
    const { items } = await client.call("list", { owner: "conformance", labels: { "hangar.dev/conformance": "true" } });
    if (!items.some((item) => item.envId === envId)) throw new Error("not listed");
  });
  await step("connect returns declared endpoint kinds", async () => {
    const { endpoints } = await client.call("connect", { envId });
    for (const runtime of options.runtimes ?? []) {
      if (!endpoints.some((e) => e.runtime === runtime.name) && runtime.name !== "agents") throw new Error(`no endpoint for ${runtime.name}`);
    }
    for (const endpoint of endpoints) {
      if (!capabilities.connectKinds.includes(endpoint.kind)) throw new Error(`undeclared kind ${endpoint.kind}`);
    }
    await options.checkConnect?.({ endpoints });
  });
  await step("pause refuses a level it does not have", async () => {
    const missing = (["suspend", "stop", "park"] as const).find((level) => !capabilities.pause.some((d) => d.level === level));
    if (!missing) return;
    await expectError("unsupported_field", () => client.call("pause", { envId, level: missing }));
    const { state } = await client.call("status", { envId });
    if (state !== "ready") throw new Error(`a refused pause changed the state to ${state}`);
  });
  await step("pause releases compute", async () => {
    await client.call("pause", { envId });
    await waitForState(client, envId, ["paused"], { timeoutMs });
    await client.call("pause", { envId });
  });
  await step("resume brings it back", async () => {
    await client.call("resume", { envId });
    await waitForState(client, envId, ["ready"], { timeoutMs });
  });
  await step("delete removes the environment", async () => {
    if (!envId) return;
    const deleted = await client.call("delete", { envId });
    if (deleted.state !== "deleted") throw new Error(`state ${deleted.state}`);
    await client.call("delete", { envId });
    try {
      const status = await client.call("status", { envId });
      if (status.state !== "deleted") throw new Error(`state after delete: ${status.state}`);
    } catch (error) {
      if (!(error instanceof HangarError && error.code === "not_found")) throw error;
    }
  });
  // Resuming an archived environment creates it again under its own id.
  await step("create reuses a deleted envId it is given", async () => {
    const again = await client.call("create", { ...create, requestId: randomUUID(), envId });
    if (again.envId !== envId) throw new Error(`create with envId ${envId} returned ${again.envId}`);
    await client.call("delete", { envId });
  });
  return results;
}
