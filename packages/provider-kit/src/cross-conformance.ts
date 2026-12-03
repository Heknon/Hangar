import { randomUUID } from "node:crypto";
import { CONTROL_RUNTIME, HangarError, type Capabilities, type ResolvedSpec, type RuntimeRequest, type WsEndpoint } from "@hangar/protocol";
import { parseSize, specHash } from "@hangar/core";
import { waitForState, type ProviderClient } from "./client.ts";
import type { ConformanceResult } from "./conformance.ts";
import type { ContractExec } from "./contract-conformance.ts";

/**
 * What two providers must do together for environment networks, move and cross-provider fork (next.md section 19):
 * each runs an environment with a control endpoint; a direct address only where the provider names a private
 * network, and only then; each keeps the labels it was given; inside (`inside`), each is the environment the spec
 * asks for, the same on both: its user, workspace path, at least its size, the contract's variables and the
 * spec's own; an envId deleted on one starts on the other (a move) as that same environment; and, given
 * `checkPair`, the pair's own check (an e2e test dials one control runtime from the other there).
 *
 * What the pair cannot show alone, because the broker and the bundle do it, is checked where they run (next.md
 * section 19 lists where): the workspace carried by a move, peers reaching published ports and not others, a
 * relayed connection surviving a gateway restart, and the identity token's claims.
 */
export interface CrossConformanceOptions {
  spec: ResolvedSpec;
  /** The control runtime is always asked for; these are extra. */
  runtimes?: RuntimeRequest[];
  timeoutMs?: number;
  log?: (line: string) => void;
  /** Extra check on the pair, once both are ready: their control endpoints and whether they share a direct network. */
  checkPair?: (pair: { a: CrossSide; b: CrossSide; shared: string[] }) => Promise<void>;
  /**
   * How to look inside an environment on each side: `insideByExec` with a way to run a command there, or a
   * provider's own view (memory has no machine). Without one, a side's inside is not checked.
   */
  inside?: { a?: InsideProbe; b?: InsideProbe };
}

/** What a program in the environment sees of the contract (next.md section 19). */
export interface InsideView {
  user: string;
  /** Where hooks and terminals start: the workspace. */
  workspace: string;
  /** The CPUs and memory it may use; undefined: no limit below the machine's. */
  cpus?: number;
  memoryBytes?: number;
  /** The contract's variables and the spec's containerEnv, as a hook sees them. */
  env: Record<string, string>;
}
export type InsideProbe = (envId: string) => Promise<InsideView>;

/** Where the cross suite's postStartCommand writes what a hook saw: world-writable, whoever the user is. */
const CROSS_REPORT = "/tmp/.hangar-cross";
const crossHook = (keys: readonly string[]) =>
  [
    `{ echo "user=$(id -un)"; echo "pwd=$(pwd)"`,
    `env | grep -E '^(${keys.map((k) => k.replace(/[^A-Za-z0-9_]/g, "")).join("|")})=' | sort; } > ${CROSS_REPORT}.tmp && mv ${CROSS_REPORT}.tmp ${CROSS_REPORT}`,
  ].join("; ");
const CONTRACT_KEYS = ["HANGAR_ENV_ID", "HANGAR_OWNER"] as const;

/** An `InsideProbe` that reads the suite's hook report and the cgroup's limits with `exec`. */
export function insideByExec(exec: ContractExec): InsideProbe {
  return async (envId) => {
    const report = await exec(envId, ["/bin/sh", "-c", `cat ${CROSS_REPORT}`]);
    if (report.code !== 0) throw new Error(`no report from the suite's postStartCommand in ${envId} (exit ${report.code}): it did not run`);
    const seen: Record<string, string> = {};
    for (const line of report.stdout.split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) seen[line.slice(0, at)] = line.slice(at + 1);
    }
    const { user = "", pwd = "", ...env } = seen;
    // cgroup v2: cpu.max is "<quota> <period>" or "max <period>", memory.max bytes or "max"; v1: cfs_quota_us is -1
    // without a limit, and memory.limit_in_bytes a page-rounded 2^63 or so.
    const limits = await exec(envId, [
      "/bin/sh",
      "-c",
      "c=/sys/fs/cgroup; if [ -f $c/cpu.max ]; then cat $c/cpu.max $c/memory.max; else echo \"$(cat $c/cpu/cpu.cfs_quota_us) $(cat $c/cpu/cpu.cfs_period_us)\"; cat $c/memory/memory.limit_in_bytes; fi",
    ]);
    if (limits.code !== 0) throw new Error(`cannot read ${envId}'s cgroup limits (exit ${limits.code})`);
    const [cpu = "max", memory = "max"] = limits.stdout.trim().split("\n");
    const [quota = "max", period = "0"] = cpu.split(" ");
    const cpus = quota === "max" || Number(quota) < 0 || !Number(period) ? undefined : Number(quota) / Number(period);
    const memoryBytes = /^\d+$/.test(memory) && Number(memory) < 2 ** 60 ? Number(memory) : undefined;
    return { user, workspace: pwd, ...(cpus === undefined ? {} : { cpus }), ...(memoryBytes === undefined ? {} : { memoryBytes }), env };
  };
}

/** How `view` differs from what the spec asks of the environment `envId` (an empty list: it is that environment). */
function unlike(spec: ResolvedSpec, envId: string, view: InsideView): string[] {
  const wrong: string[] = [];
  if (spec.remoteUser && view.user !== spec.remoteUser) wrong.push(`runs as ${view.user || "nobody"}, not ${spec.remoteUser}`);
  const workspace = spec.workspaceFolder ?? "/workspace";
  if (view.workspace !== workspace) wrong.push(`its workspace is ${view.workspace || "nowhere"}, not ${workspace}`);
  const cpus = spec.hostRequirements?.cpus;
  if (cpus !== undefined && view.cpus !== undefined && view.cpus + 1e-9 < cpus) wrong.push(`has ${view.cpus} CPUs, asked for ${cpus}`);
  const memory = spec.hostRequirements?.memory ? parseSize(spec.hostRequirements.memory) : undefined;
  // Allow a provider's rounding to MiB.
  if (memory !== undefined && view.memoryBytes !== undefined && view.memoryBytes + 2 ** 20 < memory) wrong.push(`has ${view.memoryBytes} bytes of memory, asked for ${memory}`);
  const expected: Record<string, string> = { ...(spec.containerEnv ?? {}), HANGAR_ENV_ID: envId, HANGAR_OWNER: "conformance" };
  for (const [key, value] of Object.entries(expected)) if (view.env[key] !== value) wrong.push(`${key} is ${view.env[key] === undefined ? "unset" : JSON.stringify(view.env[key])}, not ${JSON.stringify(value)}`);
  return wrong;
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

  const probes = options.inside ?? {};
  // With a way to look inside, a hook reports what it sees (the spec's own postStartCommand is the pair's to keep).
  const spec: ResolvedSpec =
    probes.a || probes.b ? { ...options.spec, postStartCommand: crossHook([...CONTRACT_KEYS, ...Object.keys(options.spec.containerEnv ?? {})]) } : options.spec;
  const labels = { "hangar.dev/conformance": "cross" };
  const create = (client: ProviderClient, envId?: string) =>
    client.call("create", {
      requestId: randomUUID(),
      owner: "conformance",
      spec,
      specHash: specHash(spec),
      labels,
      runtimes,
      ...(envId ? { envId } : {}),
    });
  /** The provider lists it by the labels it was created with, and its status carries them. */
  const keepsLabels = async (client: ProviderClient, envId: string, name: string) => {
    const status = await client.call("status", { envId });
    const missing = Object.entries(labels).filter(([key, value]) => status.labels?.[key] !== value);
    if (missing.length) throw new Error(`${name} lost ${envId}'s labels ${missing.map(([key, value]) => `${key}=${value}`).join(", ")}`);
    const { items } = await client.call("list", { owner: "conformance", labels });
    if (!items.some((item) => item.envId === envId)) throw new Error(`${name} does not list ${envId} by its labels`);
  };
  const isTheSpecs = async (probe: InsideProbe, envId: string, name: string): Promise<InsideView> => {
    const view = await probe(envId);
    const wrong = unlike(options.spec, envId, view);
    if (wrong.length) throw new Error(`inside ${envId} on ${name}: ${wrong.join("; ")}`);
    return view;
  };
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
  await step("each keeps the labels it was created with", async () => {
    await keepsLabels(a, sideA!.envId, capsA.provider.name);
    await keepsLabels(b, sideB!.envId, capsB.provider.name);
  });
  let viewA: InsideView | undefined;
  if (probes.a || probes.b) {
    await step("inside, each is the environment the spec asks for: user, workspace, size and variables, the same on both", async () => {
      // A hook runs once the environment is ready; give a slow platform a moment to write its report.
      const settled = async (probe: InsideProbe, envId: string, name: string) => {
        const until = Date.now() + Math.min(timeoutMs, 60_000);
        for (;;) {
          try {
            return await isTheSpecs(probe, envId, name);
          } catch (error) {
            if (Date.now() > until || !(error instanceof Error && error.message.includes("did not run"))) throw error;
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
      };
      viewA = probes.a ? await settled(probes.a, sideA!.envId, capsA.provider.name) : undefined;
      const viewB = probes.b ? await settled(probes.b, sideB!.envId, capsB.provider.name) : undefined;
      if (viewA && viewB && (viewA.user !== viewB.user || viewA.workspace !== viewB.workspace)) {
        throw new Error(`the two differ: ${viewA.user} in ${viewA.workspace} on ${capsA.provider.name}, ${viewB.user} in ${viewB.workspace} on ${capsB.provider.name}`);
      }
    });
  }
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
    // The same environment: its labels, and inside, the same user, workspace, size and variables (its envId too).
    await keepsLabels(b, envId, capsB.provider.name);
    if (probes.b) {
      const until = Date.now() + Math.min(timeoutMs, 60_000);
      for (;;) {
        try {
          await isTheSpecs(probes.b, envId, capsB.provider.name);
          break;
        } catch (error) {
          if (Date.now() > until || !(error instanceof Error && error.message.includes("did not run"))) throw error;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
  });
  await step("and moves back", async () => {
    const envId = sideA!.envId;
    await create(a, envId);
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
