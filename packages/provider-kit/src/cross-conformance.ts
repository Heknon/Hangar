import { randomUUID } from "node:crypto";
import { CONTROL_RUNTIME, HangarError, type Capabilities, type ResolvedSpec, type RuntimeRequest, type WsEndpoint } from "@hangar/protocol";
import { specHash } from "@hangar/core";
import { waitForState, type ProviderClient } from "./client.ts";
import type { ConformanceResult } from "./conformance.ts";

/**
 * What two providers must do together for environment networks, move and cross-provider fork (next.md section 19):
 * each runs an environment with a control endpoint; a direct address only where the provider names a private
 * network, and only then; an envId deleted on one starts on the other (a move); and, given `checkPair`, the
 * pair's own check (an e2e test dials one control runtime from the other there).
 */
export interface CrossConformanceOptions {
  spec: ResolvedSpec;
  /** The control runtime is always asked for; these are extra. */
  runtimes?: RuntimeRequest[];
  timeoutMs?: number;
  log?: (line: string) => void;
  /** Extra check on the pair, once both are ready: their control endpoints and whether they share a direct network. */
  checkPair?: (pair: { a: CrossSide; b: CrossSide; shared: string[] }) => Promise<void>;
}

export interface CrossSide {
  envId: string;
  capabilities: Capabilities;
  control: WsEndpoint;
}

export async function runCrossProviderConformance(a: ProviderClient, b: ProviderClient, options: CrossConformanceOptions): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const runtimes = [{ name: CONTROL_RUNTIME }, ...(options.runtimes ?? []).filter((r) => r.name !== CONTROL_RUNTIME)];
  const owned: [ProviderClient, string][] = [];
  let failedOnce = false;

  const step = async (name: string, fn: () => Promise<void>, always = false) => {
    const started = Date.now();
    if (failedOnce && !always) {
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

  const create = (client: ProviderClient, envId?: string) =>
    client.call("create", {
      requestId: randomUUID(),
      owner: "conformance",
      spec: options.spec,
      specHash: specHash(options.spec),
      labels: { "hangar.dev/conformance": "cross" },
      runtimes,
      ...(envId ? { envId } : {}),
    });
  const control = async (client: ProviderClient, envId: string): Promise<WsEndpoint> => {
    const { endpoints } = await client.call("connect", { envId });
    const found = endpoints.find((e): e is WsEndpoint => e.runtime === CONTROL_RUNTIME && e.kind === "ws");
    if (!found) throw new Error(`${envId} has no ws endpoint for the control runtime`);
    return found;
  };
  const gone = async (client: ProviderClient, envId: string) => {
    try {
      const status = await client.call("status", { envId });
      if (status.state !== "deleted") throw new Error(`${envId} is ${status.state} after delete`);
    } catch (error) {
      if (!(error instanceof HangarError && error.code === "not_found")) throw error;
    }
  };

  const capsA = await a.call("capabilities", {});
  const capsB = await b.call("capabilities", {});
  const shared = (capsA.network?.direct ?? []).filter((scope) => (capsB.network?.direct ?? []).includes(scope));
  let sideA: CrossSide | undefined;
  let sideB: CrossSide | undefined;

  await step("both speak hangar/1", async () => {
    for (const caps of [capsA, capsB]) if (!caps.protocols.includes("hangar/1")) throw new Error(`${caps.provider.name} does not speak hangar/1`);
  });
  await step("an environment on each becomes ready, with a control endpoint", async () => {
    const [onA, onB] = await Promise.all([create(a), create(b)]);
    owned.push([a, onA.envId], [b, onB.envId]);
    if (onA.envId === onB.envId) throw new Error(`both providers gave envId ${onA.envId}`);
    await Promise.all([waitForState(a, onA.envId, ["ready"], { timeoutMs }), waitForState(b, onB.envId, ["ready"], { timeoutMs })]);
    sideA = { envId: onA.envId, capabilities: capsA, control: await control(a, onA.envId) };
    sideB = { envId: onB.envId, capabilities: capsB, control: await control(b, onB.envId) };
  });
  await step("a control endpoint has direct addresses only when its provider names a private network", async () => {
    for (const side of [sideA!, sideB!]) {
      const named = side.capabilities.network?.direct ?? [];
      const direct = side.control.direct ?? [];
      if (named.length && !direct.length) throw new Error(`${side.capabilities.provider.name} names ${named.join(", ")} but gives ${side.envId} no direct address`);
      if (!named.length && direct.length) throw new Error(`${side.capabilities.provider.name} names no private network but gives ${side.envId} a direct address`);
      for (const url of direct) if (!/^wss?:\/\//.test(url)) throw new Error(`direct address ${url} is not a ws URL`);
    }
  });
  if (options.checkPair) await step("the pair passes its own check", () => options.checkPair!({ a: sideA!, b: sideB!, shared }));
  // A move: the source is deleted once the target is ready, and the target keeps the envId.
  await step("an envId deleted on one provider starts on the other (a move)", async () => {
    const envId = sideA!.envId;
    const moved = await create(b, envId);
    owned.push([b, envId]);
    if (moved.envId !== envId) throw new Error(`create with envId ${envId} on ${capsB.provider.name} returned ${moved.envId}`);
    await waitForState(b, envId, ["ready"], { timeoutMs });
    await a.call("delete", { envId });
    await gone(a, envId);
    const status = await b.call("status", { envId });
    if (status.state !== "ready") throw new Error(`the moved environment is ${status.state} after its source was deleted`);
    await control(b, envId);
  });
  await step("and moves back", async () => {
    const envId = sideA!.envId;
    await a.call("create", { requestId: randomUUID(), owner: "conformance", spec: options.spec, specHash: specHash(options.spec), labels: {}, runtimes, envId });
    owned.push([a, envId]);
    await waitForState(a, envId, ["ready"], { timeoutMs });
    await b.call("delete", { envId });
    await gone(b, envId);
    if ((await a.call("status", { envId })).state !== "ready") throw new Error("not ready after moving back");
  });
  await step(
    "deleting both leaves neither",
    async () => {
      for (const [client, envId] of owned) await client.call("delete", { envId }).catch(() => undefined);
      for (const [client, envId] of owned) await gone(client, envId);
    },
    true,
  );
  return results;
}
