import { randomBytes } from "node:crypto";
import { HangarError, PROTOCOL, ZoneCredentials, type ZoneSize } from "@hangar/protocol";
import type { ProviderClient } from "./client.ts";
import type { ConformanceResult } from "./conformance.ts";

export interface ZoneConformanceOptions {
  /** The kind to build; defaults to the first the provider advertises. */
  kind?: string;
  size: ZoneSize;
  options?: Record<string, string>;
  /** How long a zone may take to become ready (VMs boot, devices flash). */
  timeoutMs?: number;
  pollMs?: number;
  /** Extra check against the credentials, e.g. ssh into the VM or `adb connect` to the device. */
  checkCredentials?: (credentials: ZoneCredentials) => Promise<void>;
  log?: (line: string) => void;
}

const expectCode = async (code: string, fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof HangarError && error.code === code) return;
    throw new Error(`expected ${code}, got ${error instanceof HangarError ? `${error.code}: ${error.message}` : String(error)}`);
  }
  throw new Error(`expected ${code}, got success`);
};

/**
 * What every zone provider must do, whatever it builds: advertise its kinds, build a zone (idempotently by
 * zoneId), report it ready, hand out credentials, refuse what it cannot build, and give the zone back, twice
 * without complaint. Runs against any transport; the zone it makes is always deleted at the end.
 */
export async function runZoneConformance(client: ProviderClient, options: ZoneConformanceOptions): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const zoneId = `z-${randomBytes(6).toString("hex")}`;
  let failed = false;
  let created = false;
  const step = async (name: string, fn: () => Promise<void>, always = false) => {
    const started = Date.now();
    if (failed && !always) return void results.push({ name, ok: false, error: "skipped after an earlier failure", ms: 0 });
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
      log(`ok   ${name} (${Date.now() - started} ms)`);
    } catch (error) {
      failed = true;
      const message = error instanceof Error ? error.message : String(error);
      results.push({ name, ok: false, error: message, ms: Date.now() - started });
      log(`FAIL ${name}: ${message}`);
    }
  };

  const capabilities = await client.call("capabilities", {});
  const kind = options.kind ?? capabilities.zoneKinds[0] ?? "";
  const request = { zoneId, envId: "env-zone-conformance", owner: "conformance", kind, target: { mode: "dynamic" as const }, size: options.size, options: options.options ?? {}, env: { local: false } };
  let handle = "";

  await step("capabilities advertise the kind, with its info", async () => {
    if (!capabilities.protocols.includes(PROTOCOL)) throw new Error(`protocols: ${capabilities.protocols.join(", ")}`);
    if (!capabilities.zoneKinds.includes(kind)) throw new Error(`zoneKinds ${capabilities.zoneKinds.join(", ") || "(none)"} lack ${kind}`);
    if (!capabilities.zoneTargets.length) throw new Error("no zoneTargets");
    const info = capabilities.zoneKindInfo[kind];
    if (!info) throw new Error(`no zoneKindInfo for ${kind}`);
    for (const unit of Object.keys(options.size.units ?? {})) if (!info.units.includes(unit)) throw new Error(`${kind} does not list unit ${unit}`);
  });
  await step("refuses a kind it does not build", () => expectCode("unsupported_field", () => client.call("zoneCreate", { ...request, zoneId: `z-${randomBytes(6).toString("hex")}`, kind: "no-such-kind" })));
  await step("status of an unknown zone is not_found or deleted", async () => {
    try {
      const status = await client.call("zoneStatus", { zoneId: `z-${randomBytes(6).toString("hex")}` });
      if (status.state !== "deleted") throw new Error(`state ${status.state}`);
    } catch (error) {
      if (!(error instanceof HangarError && error.code === "not_found")) throw error;
    }
  });
  await step("zoneCreate is accepted", async () => {
    const response = await client.call("zoneCreate", request);
    created = true;
    if (response.zoneId !== zoneId) throw new Error(`zoneId ${response.zoneId}`);
    if (!response.handle) throw new Error("no handle");
    handle = response.handle;
  });
  await step("zoneCreate is idempotent by zoneId", async () => {
    const again = await client.call("zoneCreate", request);
    if (again.handle !== handle) throw new Error(`second create returned ${again.handle}, expected ${handle}`);
  });
  await step("the zone becomes ready", async () => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = await client.call("zoneStatus", { zoneId });
      if (status.state === "ready") return;
      if (status.state === "failed" || status.state === "deleted") throw new Error(`state ${status.state}: ${status.message ?? ""}`);
      if (Date.now() > deadline) throw new Error(`still ${status.state} after ${timeoutMs} ms`);
      log(`     ${status.state}${status.message ? ` (${status.message})` : ""}`);
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 2000));
    }
  });
  await step("credentials reach it", async () => {
    const credentials = ZoneCredentials.parse(await client.call("zoneCredentials", { zoneId }));
    await options.checkCredentials?.(credentials);
  });
  await step(
    "zoneDelete gives it back, and again without complaint",
    async () => {
      if (!created) return;
      await client.call("zoneDelete", { zoneId });
      await client.call("zoneDelete", { zoneId });
      try {
        const status = await client.call("zoneStatus", { zoneId });
        if (status.state !== "deleted") throw new Error(`after delete: ${status.state}`);
      } catch (error) {
        if (!(error instanceof HangarError && error.code === "not_found")) throw error;
      }
    },
    true,
  );
  return results;
}
