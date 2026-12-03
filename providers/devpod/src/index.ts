import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BootstrapReport, envIdAdoptable, HangarError, REQUIRED_FIELDS, type Capabilities, type EnvironmentContext, type EnvironmentTelemetry, type PauseDescriptor, type HangarAccess, type Problem, type ResolvedSpec, type RuntimeRequest, type State, type Status } from "@hangar/protocol";
import { sha256 } from "@hangar/core";
import { bootstrapProblem, defineProvider, inputsContext, inputsTelemetry, isolatedCommand, latest, pauseLevel, problem, readyStatus, refuseSharedVolume, refuseUnmet, type Provider } from "@hangar/provider-kit";
import { parseConfig, type DevpodConfig, type DevpodConfigInput } from "./config.ts";
import { devcontainerFor, FEATURE_DIR, isLocalFeature } from "./devcontainer.ts";
import { invocation, lastLines, READ_BOOTSTRAP, runDevpod, sshArgs } from "./devpod.ts";
import type { OpRecord, OpRequest } from "./op.ts";

export { parseConfig, loadConfig, type DevpodConfig } from "./config.ts";
export { devcontainerFor } from "./devcontainer.ts";

const VERSION = "0.1.0";
const PREFIX = "hangar-";
/**
 * The envIds it takes: its own, and the ssh provider's `env-<host>-<id>` (a move from ssh keeps one), no longer than
 * its own have been (36), so its workspace names stay as long as they have always been.
 */
const ENV_IDS = { hosted: true, maxLength: 36 } as const;
const SUPPORTED = [...REQUIRED_FIELDS, "features", "mounts", "runArgs", "forwardPorts"];
/** The worker from source; the hangar binary passes `worker` (itself, as `hangar provider worker devpod`) instead. */
const OP_SCRIPT = join(import.meta.dirname, "op-main.ts");
const PAUSE: PauseDescriptor[] = [
  {
    level: "stop",
    default: true,
    label: "Stop",
    billing: "storage",
    survives: "disk",
    resumeSeconds: { typical: 30 },
    notes: [{ severity: "info", text: "DevPod stops the workspace and keeps its disk. What its machine costs while stopped depends on the DevPod provider it runs on." }],
  },
];

/** What DevPod cannot hold for us; the sidecar never contains secrets. */
interface Sidecar {
  envId: string;
  owner: string;
  requestId: string;
  specHash: string;
  labels: Record<string, string>;
  runtimes: RuntimeRequest[];
  createdAt: string;
  remoteUser?: string;
  spec: ResolvedSpec;
}

interface Observed {
  state: State;
  phase?: string;
  message?: string;
  problem?: Problem;
  /** From bootstrap.json: when a runtime was last busy. */
  activeAt?: string;
}

export function devpodProvider(options: { config: DevpodConfigInput | DevpodConfig; worker?: string[] }): Provider {
  const config = parseConfig(options.config);
  const inv = invocation(config);
  const ctx = config.context ? { context: config.context } : {};
  const devpod = (args: string[], stdin?: string) => runDevpod(inv, args, { timeoutMs: config.timeoutMs, ...ctx, ...(stdin === undefined ? {} : { stdin }) });

  const envDir = (envId: string) => join(config.stateDir, envId);
  const workspaceOf = (envId: string) => `${PREFIX}${envId}`;
  const readJson = <T>(path: string): T | undefined => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      return undefined;
    }
  };
  const sidecarOf = (envId: string) => (envIdAdoptable(ENV_IDS, envId) ? readJson<Sidecar>(join(envDir(envId), "hangar.json")) : undefined);
  const mustSidecar = (envId: string) => {
    const sidecar = sidecarOf(envId);
    if (!sidecar) throw new HangarError("not_found", `environment ${envId} not found`);
    return sidecar;
  };
  const opOf = (envId: string) => readJson<OpRecord>(join(envDir(envId), "op.json"));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const running = (op: OpRecord | undefined) => !!op && !op.finishedAt && alive(op.pid);

  /** Run `devpod up` and the inputs delivery in a detached worker, so create and start return at once. */
  const launchUp = (sidecar: Sidecar, upArgs: string[], secrets: Record<string, string>, hangar: HangarAccess | undefined, telemetry: EnvironmentTelemetry | undefined, context: EnvironmentContext | undefined) => {
    const trace = inputsTelemetry(telemetry);
    // DevPod's own provider decides where the machine runs, so there is no region to tell the environment.
    const about = inputsContext(context, undefined);
    const opFile = join(envDir(sidecar.envId), "op.json");
    const inputs = JSON.stringify({ envId: sidecar.envId, owner: sidecar.owner, spec: sidecar.spec, runtimes: sidecar.runtimes, secrets, ...(hangar ? { hangar } : {}), ...(trace ? { telemetry: trace } : {}), ...(about ? { context: about } : {}) });
    const request: OpRequest = { invocation: inv, ...ctx, upArgs, workspace: workspaceOf(sidecar.envId), user: config.adminUser, inputs, opFile, timeoutMs: 30 * 60_000 };
    const [runtime, ...script] = isolatedCommand(options.worker ?? [process.execPath, OP_SCRIPT]);
    const child = spawn(runtime!, script, { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    writeFileSync(opFile, JSON.stringify({ kind: "up", pid: child.pid!, startedAt: new Date().toISOString() } satisfies OpRecord));
    // A worker that has already read its request may be gone before the pipe closes; its op.json says how it went.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
    child.unref();
  };

  const readBootstrap = async (envId: string): Promise<BootstrapReport | undefined> => {
    const result = await devpod(sshArgs(workspaceOf(envId), config.adminUser, READ_BOOTSTRAP));
    if (result.code !== 0) throw new HangarError("backend_unavailable", `devpod ssh failed: ${lastLines(result.stderr)}`);
    const text = result.stdout.trim();
    if (!text) return undefined;
    try {
      const parsed = BootstrapReport.safeParse(JSON.parse(text));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  };

  const observe = async (envId: string): Promise<Observed> => {
    const op = opOf(envId);
    if (running(op)) return { state: "provisioning", phase: "devpod up" };
    if (op && !op.finishedAt) return { state: "failed", message: "the devpod up worker exited without finishing", problem: problem("unknown", "devpod up exited without finishing", { phase: "provisioning" }) };
    if (op?.error) return { state: "failed", message: op.error, problem: problem("unknown", op.error, { phase: "provisioning" }) };
    const result = await devpod(["status", workspaceOf(envId), "--output", "json"]);
    if (result.code !== 0) {
      if (/doesn't exist|not found/i.test(result.stderr)) return { state: "failed", message: "the DevPod workspace is gone", problem: problem("node_lost", "The DevPod workspace is gone", { retryable: false }) };
      throw new HangarError("backend_unavailable", `devpod status failed: ${lastLines(result.stderr)}`);
    }
    const state = (JSON.parse(result.stdout) as { state?: string }).state;
    if (state === "Stopped") return { state: "paused" };
    if (state === "Busy") return { state: "provisioning", phase: "devpod" };
    if (state !== "Running") {
      return { state: "failed", message: `DevPod reports the workspace as ${state ?? "unknown"}`, problem: problem("environment_crashed", `DevPod reports the workspace as ${state ?? "unknown"}`, { detail: state }) };
    }
    const report = await readBootstrap(envId);
    if (!report) return { state: "bootstrapping", phase: "inputs" };
    if (report.state === "ready") return { ...readyStatus(report), ...(report.activeAt ? { activeAt: report.activeAt } : {}) };
    if (report.state === "failed") {
      return {
        state: "failed",
        ...(report.step ? { phase: report.step } : {}),
        message: [report.message ?? "bootstrap failed", ...report.log.slice(-5)].join("\n"),
        problem: bootstrapProblem(report),
      };
    }
    return { state: "bootstrapping", phase: report.step ?? "init", ...(report.message ? { message: report.message } : {}) };
  };

  const status = async (envId: string): Promise<Status> => {
    const sidecar = mustSidecar(envId);
    const { activeAt, ...observed } = await observe(envId);
    return {
      envId,
      owner: sidecar.owner,
      specHash: sidecar.specHash,
      labels: sidecar.labels,
      runtimes: sidecar.runtimes,
      createdAt: sidecar.createdAt,
      lastActiveAt: latest(opOf(envId)?.finishedAt, activeAt) ?? sidecar.createdAt,
      ...observed,
    };
  };

  // Where and on what a workspace runs is the DevPod provider's to decide, so devpod promises no region or architecture.
  const capabilities = (): Capabilities => ({
    provider: { name: "devpod", version: VERSION },
    protocols: ["hangar/1"],
    supportedFields: SUPPORTED,
    connectKinds: ["ssh"],
    maxResources: {},
    persistentDisk: true,
    adoptsEnvId: true,
    envIds: ENV_IDS,
    pause: PAUSE,
    placement: { regions: [], arch: [], capacity: ["on-demand"] },
    zoneKinds: [],
    zoneTargets: [],
    zoneKindInfo: {},
  });

  return defineProvider("devpod", {
    capabilities,

    async create({ requestId, envId: reuse, owner, spec, specHash, labels, runtimes, secrets, hangar, telemetry, context }) {
      const resolved = spec as ResolvedSpec;
      if (!resolved.customizations?.hangar) throw new HangarError("invalid_spec", "create needs a resolved spec with customizations.hangar");
      refuseUnmet(resolved, capabilities());
      refuseSharedVolume(resolved, "devpod");
      const devcontainer = devcontainerFor(resolved, config);
      if (reuse !== undefined && !envIdAdoptable(ENV_IDS, reuse)) throw new HangarError("invalid_spec", `envId ${reuse} is not one this provider gives`, { path: "envId" });
      const envId = reuse ?? `env-${sha256(`${owner}\n${requestId}`).slice(0, 12)}`;
      const existing = sidecarOf(envId);
      if (existing) {
        if (existing.requestId !== requestId) throw new HangarError("conflict", `${envId} belongs to another request`);
        return { envId, state: (await observe(envId)).state };
      }
      const dir = envDir(envId);
      const dotDir = join(dir, "workspace", ".devcontainer");
      mkdirSync(dotDir, { recursive: true });
      writeFileSync(join(dotDir, "devcontainer.json"), `${JSON.stringify(devcontainer, null, 2)}\n`);
      if (isLocalFeature(config.bundleFeature)) cpSync(resolve(config.bundleFeature), join(dotDir, FEATURE_DIR), { recursive: true });
      const sidecar: Sidecar = {
        envId,
        owner,
        requestId,
        specHash,
        labels,
        runtimes,
        createdAt: new Date().toISOString(),
        ...(resolved.remoteUser ? { remoteUser: resolved.remoteUser } : {}),
        spec: resolved,
      };
      writeFileSync(join(dir, "hangar.json"), JSON.stringify(sidecar, null, 2));
      const providerOptions = Object.entries(config.providerOptions).flatMap(([k, v]) => ["--provider-option", `${k}=${v}`]);
      launchUp(sidecar, ["up", join(dir, "workspace"), "--id", workspaceOf(envId), "--ide", "none", "--provider", config.provider, "--configure-ssh=false", ...providerOptions], secrets, hangar, telemetry, context);
      return { envId, state: "pending" };
    },

    async resume({ envId, secrets, hangar, telemetry, context }) {
      const sidecar = mustSidecar(envId);
      const current = await observe(envId);
      if (current.state === "ready" || current.state === "bootstrapping" || current.state === "provisioning") return { state: current.state };
      // DevPod keeps no copy of the secrets; a start without them delivers none.
      launchUp(sidecar, ["up", workspaceOf(envId), "--ide", "none", "--configure-ssh=false"], secrets ?? {}, hangar, telemetry, context);
      return { state: "provisioning" };
    },

    async pause({ envId, level }) {
      pauseLevel(level, PAUSE, "devpod");
      mustSidecar(envId);
      const op = opOf(envId);
      if (running(op)) throw new HangarError("conflict", `environment ${envId} is still starting`);
      rmSync(join(envDir(envId), "op.json"), { force: true });
      const result = await devpod(["stop", workspaceOf(envId)]);
      if (result.code !== 0) throw new HangarError("backend_unavailable", `devpod stop failed: ${lastLines(result.stderr)}`);
      return { state: (await observe(envId)).state };
    },

    async delete({ envId }) {
      if (!sidecarOf(envId)) return { state: "deleted" as const };
      const op = opOf(envId);
      if (op && running(op)) process.kill(op.pid);
      const result = await devpod(["delete", workspaceOf(envId), "--force"]);
      if (result.code !== 0 && !/doesn't exist|not found/i.test(result.stderr)) {
        throw new HangarError("backend_unavailable", `devpod delete failed: ${lastLines(result.stderr)}`);
      }
      rmSync(envDir(envId), { recursive: true, force: true });
      return { state: "deleted" as const };
    },

    status: ({ envId }) => status(envId),

    async connect({ envId }) {
      const sidecar = mustSidecar(envId);
      const { state } = await observe(envId);
      if (state !== "ready") throw new HangarError("conflict", `environment ${envId} is ${state}, not ready`);
      const workspace = workspaceOf(envId);
      const user = sidecar.remoteUser ?? "root";
      // DevPod authenticates the tunnel itself; clients reach the host through `devpod ssh --stdio` as ProxyCommand.
      const proxy = ["devpod", "ssh", "--stdio", ...(config.context ? ["--context", config.context] : []), "--user", user, workspace].join(" ");
      return {
        endpoints: sidecar.runtimes
          .filter((runtime) => runtime.name !== "agents")
          .map((runtime) => ({ runtime: runtime.name, kind: "ssh" as const, host: `${workspace}.devpod`, port: 22, user, proxyCommand: proxy, credential: { type: "none" as const } })),
      };
    },

    async list({ owner, labels }) {
      const result = await devpod(["list", "--output", "json"]);
      if (result.code !== 0) throw new HangarError("backend_unavailable", `devpod list failed: ${lastLines(result.stderr)}`);
      const fromDevpod = (JSON.parse(result.stdout || "[]") as { id: string }[]).map((w) => w.id).filter((id) => id.startsWith(`${PREFIX}env-`)).map((id) => id.slice(PREFIX.length));
      // Creates whose `devpod up` has not registered the workspace yet exist only as sidecars.
      const pending = existsSync(config.stateDir) ? readdirSync(config.stateDir).sort().filter((envId) => running(opOf(envId))) : [];
      const items = await Promise.all([...new Set([...fromDevpod, ...pending])].filter((envId) => sidecarOf(envId)).map(status));
      return {
        items: items.filter((item) => !owner || item.owner === owner).filter((item) => Object.entries(labels ?? {}).every(([k, v]) => item.labels[k] === v)),
      };
    },
  });
}
