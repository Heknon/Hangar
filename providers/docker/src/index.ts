import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  envIdAdoptable,
  BootstrapReport,
  CONTROL_PORT,
  CONTROL_RUNTIME,
  HangarError,
  OPTIONAL_FIELDS,
  REQUIRED_FIELDS,
  RuntimeManifest,
  SECRET_REF,
  type Arch,
  type Capabilities,
  type Diagnostics,
  type ParsedRequest,
  type PauseDescriptor,
  type Placement,
  type Problem,
  type RuntimeRequest,
  type Spec,
  type State,
  type Status,
} from "@hangar/protocol";
import { neededComponents, parseSize, placementFor } from "@hangar/core";
import { bootstrapProblem, boundDiagnostics, defineProvider, inputsContext, inputsTelemetry, latest, pauseLevel, problem, readyStatus, refuseSharedVolume, refuseUnmet, type Provider } from "@hangar/provider-kit";
import { parseConfig, type DockerConfig, type DockerConfigInput } from "./config.ts";
import { localRunner, type RunResult, type Runner } from "./runner.ts";
import { composeZoneHandlers } from "./zones.ts";
import { createLogger, type Logger } from "@hangar/telemetry";

export * from "./config.ts";
export * from "./runner.ts";

export const LABEL = {
  envId: "dev.hangar.env-id",
  owner: "dev.hangar.owner",
  requestId: "dev.hangar.request-id",
  specHash: "dev.hangar.spec-hash",
  labels: "dev.hangar.labels",
  runtimes: "dev.hangar.runtimes",
  createdAt: "dev.hangar.created-at",
  spec: "dev.hangar.spec",
  endpoints: "dev.hangar.endpoints",
  placement: "dev.hangar.placement",
  /** The create's context (name, URL): a resume that is not given one keeps it, since /run/hangar is a tmpfs. */
  context: "dev.hangar.context",
} as const;

const DEFAULT_MANIFESTS: Record<string, { kind: "ws" | "ssh"; port: number }> = {
  [CONTROL_RUNTIME]: { kind: "ws", port: CONTROL_PORT },
  echo: { kind: "ws", port: 8080 },
  "code-server": { kind: "ws", port: 13337 },
  "t3-server": { kind: "ws", port: 3773 },
  sshd: { kind: "ssh", port: 2222 },
};

/** What init needs to set up users and own the persistent paths; sshd needs a few more. */
const BASE_CAPS = ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL"];
const SSHD_CAPS = ["SYS_CHROOT", "AUDIT_WRITE", "NET_BIND_SERVICE"];

/** devcontainer fields that only affect editor tooling; accepted and ignored. */
const IGNORED_FIELDS = ["$schema", "portsAttributes", "otherPortsAttributes", "shutdownAction", "overrideCommand", "userEnvProbe", "waitFor", "updateRemoteUserUID"];

/** The envIds it takes: its own, and the ssh provider's `env-<host>-<id>` (a move from ssh keeps one). */
const ENV_IDS = { hosted: true, maxLength: 57 } as const;
const ENV_ID = { test: (envId: string) => envIdAdoptable(ENV_IDS, envId) };

/** Docker's one pause level: the container stops, its volumes stay. */
export const DOCKER_PAUSE: PauseDescriptor[] = [
  {
    level: "stop",
    default: true,
    label: "Stop",
    billing: "none",
    survives: "disk",
    resumeSeconds: { typical: 5 },
    notes: [{ severity: "info", text: "The container stops. Its workspace and home volumes stay on the Docker host." }],
  },
];

type Published = { runtime: string; kind: "ws" | "ssh"; port: number };

export interface Inspect {
  /** The container's id; fakes may leave it out. */
  Id?: string;
  Name: string;
  Created: string;
  State: { Status: string; ExitCode: number; OOMKilled?: boolean; Error?: string; StartedAt: string; FinishedAt: string };
  Config: { Labels: Record<string, string> | null };
  HostConfig?: { Memory?: number };
  NetworkSettings: { Ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null; Networks?: Record<string, { IPAddress?: string }> | null };
}

interface Pending {
  status: Status;
  error?: string;
  cancelled?: { keepDisk: boolean };
}

export interface DockerProviderOptions {
  runner?: Runner;
  name?: string;
  /** Defaults to JSON lines on stderr as `hangar-provider-docker`. */
  logger?: Logger;
  /**
   * The envId the environment is known by outside this backend, when a provider wraps it (ssh puts the host
   * in its ids): what HANGAR_ENV_ID and inputs.json say, so the environment sees the id its gateway tokens name.
   */
  publicId?: (envId: string) => string;
  /** The clock for caching what the daemon could not say (tests). */
  now?: () => number;
  /**
   * The host is not trusted with what reaches the broker's status and logs (a server in someone's cloud project):
   * failures say which command failed and how it was classified, never the host's own output.
   */
  quietOutput?: boolean;
}

/** How long an architecture the daemon could not report stays unknown before it is asked again. */
export const ARCH_RETRY_MS = 30_000;

/** The machine names daemons report, as the contract's architectures. */
const ARCH_NAMES: Record<string, Arch> = { amd64: "amd64", x86_64: "amd64", arm64: "arm64", aarch64: "arm64" };

/**
 * How to ask the CLI for its host's architecture: `info`, whose field differs. Podman's `version` has no
 * Server.Arch, and docker's `info` reports the kernel's machine name (x86_64, aarch64).
 */
export const archQuery = (bin: string): string[] => ["info", "--format", /podman/.test(posix.basename(bin)) ? "{{.Host.Arch}}" : "{{.Architecture}}"];

export const containerName = (prefix: string, envId: string) => `${prefix}-${envId}`;
export const volumeNames = (prefix: string, envId: string) => ({ workspace: `${prefix}-${envId}-workspace`, home: `${prefix}-${envId}-home` });

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const tail = (r: RunResult, lines = 5) => (r.stderr.trim() || r.stdout.trim()).split("\n").slice(-lines).join(" | ");

/**
 * A daemon's reason with the image reference taken out (the reference, and the repository without its tag or
 * digest, as "pull access denied for <repo>" prints it): the reference is the user's, and the error travels.
 */
export function withoutRef(reason: string, ref: string): string {
  const repo = ref.replace(/@.*$/, "").replace(/:[^/:]+$/, "");
  return [ref, repo].filter(Boolean).reduce((text, value) => text.split(value).join("the image"), reason);
}
const isNoSuch = (r: RunResult) => /no such (container|object|image|volume)|no container with name/i.test(r.stderr);
const isConflict = (r: RunResult) => /already in use|name is in use|conflict/i.test(r.stderr);
const time = (value: string | undefined) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
};

/** A failed command's error; `quiet` (an untrusted host) keeps what kind of failure it was and drops the host's text. */
function runError(what: string, r: RunResult, quiet = false): HangarError {
  const detail = tail(r);
  if (/cannot connect to the docker daemon|is the docker daemon running|error during connect|connection refused/i.test(detail)) {
    return new HangarError("backend_unavailable", `${what}: ${quiet ? "the docker daemon cannot be reached" : detail}`);
  }
  return new HangarError("internal", `${what} failed (exit ${r.code})${quiet ? "" : `: ${detail}`}`);
}

export const homeOf = (spec: Spec) => (!spec.remoteUser || spec.remoteUser === "root" ? "/root" : `/home/${spec.remoteUser}`);
export const workspaceOf = (spec: Spec) => spec.workspaceFolder ?? "/workspace";

/** The bundle's components that none of the requested runtimes needs. */
export const unneededComponents = (spec: Spec, runtimes: readonly RuntimeRequest[], inBundle: readonly string[]): string[] => {
  const needed = new Set<string>(neededComponents(spec.customizations?.hangar ?? {}, runtimes.map((r) => r.name)));
  return inBundle.filter((name) => !needed.has(name));
};
const declaredSecrets = (spec: Spec) => spec.customizations?.hangar?.secrets ?? [];

function checkRunArgs(value: unknown, allow: readonly string[]): string[] {
  if (!allow.length) throw new HangarError("unsupported_field", "docker provider does not allow runArgs (see allowRunArgs)", { path: "runArgs" });
  if (!Array.isArray(value)) throw new HangarError("invalid_spec", "runArgs must be an array of strings", { path: "runArgs" });
  return value.map((arg: unknown, i) => {
    // Values must be attached with `=`: a bare positional would become the image name.
    if (typeof arg !== "string" || !arg.startsWith("-") || !allow.includes(arg.split("=")[0]!)) {
      throw new HangarError("unsupported_field", `runArgs[${i}] ${JSON.stringify(arg)} is not allowed; allowed flags: ${allow.join(", ")} (as --flag=value)`, { path: `runArgs.${i}` });
    }
    return arg;
  });
}

function checkSecrets(spec: Spec, secrets: Record<string, string>): void {
  const missing = declaredSecrets(spec).filter((name) => !Object.hasOwn(secrets, name));
  if (missing.length) throw new HangarError("invalid_spec", `secrets declared by the spec were not provided: ${missing.join(", ")}`, { path: "secrets" });
}

/** A runtime's kind from the bundle directory's manifest when it is readable here, else the defaults. */
function runtimeKind(name: string, config: DockerConfig): string | undefined {
  if (config.bundleDir) {
    try {
      return RuntimeManifest.parse(JSON.parse(readFileSync(join(config.bundleDir, "runtimes", name, "runtime.json"), "utf8"))).kind;
    } catch {
      // not on this host, or not in the bundle: fall back to the defaults
    }
  }
  return DEFAULT_MANIFESTS[name]?.kind;
}

/**
 * Docker's host network publishes no ports, so a ws runtime there has no endpoint for the gateway,
 * and fixed runtime ports would collide between environments.
 */
export function checkNetwork(spec: Spec, runtimes: readonly RuntimeRequest[], config: DockerConfig, kindOf = (name: string) => runtimeKind(name, config)): void {
  const profile = spec.customizations?.hangar?.network;
  if (profile === undefined || config.networks[profile] !== "host") return;
  // Control is in every environment, so the host network can run none: it would have no endpoint either.
  const ws = [...new Set([CONTROL_RUNTIME, ...runtimes.map((runtime) => runtime.name)])].filter((name) => kindOf(name) === "ws");
  if (ws.length) {
    throw new HangarError(
      "invalid_spec",
      `network profile ${profile} is Docker's host network, which publishes no ports, so ${ws.join(", ")} would have no endpoint (and fixed runtime ports collide between environments); map ${profile} to a bridge network (e.g. "bridge" or a named one) in the docker provider's networks`,
      { path: "customizations.hangar.network" },
    );
  }
}

/** Everything that can be refused without touching Docker. */
export function checkSpec(spec: Spec, config: DockerConfig): void {
  const known = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS, ...IGNORED_FIELDS]);
  for (const [field, value] of Object.entries(spec)) {
    if (value === undefined) continue;
    if (!known.has(field)) throw new HangarError("unsupported_field", `docker provider does not support ${field}`, { path: field });
  }
  for (const field of ["mounts", "dockerComposeFile"] as const) {
    if (spec[field] !== undefined) throw new HangarError("unsupported_field", `docker provider does not support ${field}`, { path: field });
  }
  if (spec.runArgs !== undefined) checkRunArgs(spec.runArgs, config.allowRunArgs);
  if (spec.features && Object.keys(spec.features).length) {
    throw new HangarError("unsupported_field", "docker provider does not install devcontainer features; bake them into the image", { path: "features" });
  }
  if (spec.hostRequirements?.gpu === true) throw new HangarError("unsupported_field", "docker provider does not provide GPUs", { path: "hostRequirements.gpu" });
  if (spec.build) {
    if (!config.buildRoot) {
      throw new HangarError("unsupported_field", "docker provider cannot build images without a build root on the docker host; use image", { path: "build" });
    }
    buildPaths(spec.build, config.buildRoot);
  } else if (!spec.image) {
    throw new HangarError("invalid_spec", "spec needs image or build", { path: "image" });
  }
  const profile = spec.customizations?.hangar?.network;
  // With no profiles configured, every environment uses the default network; there is no egress control to honor.
  if (profile !== undefined && Object.keys(config.networks).length > 0 && !Object.hasOwn(config.networks, profile)) {
    throw new HangarError("unsupported_field", `network profile ${profile} is not configured on this docker provider`, { path: "customizations.hangar.network" });
  }
  if (!config.bundleDir && !config.bundleImage) {
    throw new HangarError("internal", "docker provider has no bundle: set HANGAR_DOCKER_BUNDLE_DIR or HANGAR_DOCKER_BUNDLE_IMAGE");
  }
}

function buildPaths(build: NonNullable<Spec["build"]>, root: string) {
  const base = posix.resolve(root);
  const inside = (path: string) => path === base || path.startsWith(`${base}/`);
  const context = posix.resolve(base, build.context ?? ".");
  const dockerfile = posix.resolve(base, build.dockerfile);
  if (!inside(context)) throw new HangarError("invalid_spec", "build.context escapes the build root", { path: "build.context" });
  if (!inside(dockerfile)) throw new HangarError("invalid_spec", "build.dockerfile escapes the build root", { path: "build.dockerfile" });
  return { context, dockerfile };
}

/** The `docker create` argv; pure so it can be tested without Docker. */
export function createArgs(input: {
  envId: string;
  owner: string;
  requestId: string;
  spec: Spec;
  specHash: string;
  labels: Record<string, string>;
  runtimes: RuntimeRequest[];
  createdAt: string;
  placement?: Placement | undefined;
  /** The create's context, kept for resumes that are not given one. */
  context?: { name?: string | undefined; url?: string | undefined } | undefined;
  image: string;
  bundle: string[];
  /** Component directories the bundle has, from `ensureBundle`. */
  bundleComponents: string[];
  network: string | undefined;
  published: Published[];
  /** HANGAR_ENV_ID; defaults to envId. */
  publicId?: string | undefined;
  config: DockerConfig;
}): string[] {
  const { envId, spec, config } = input;
  const { workspace, home } = volumeNames(config.namePrefix, envId);
  const labels: Record<string, string> = {
    [LABEL.envId]: envId,
    [LABEL.owner]: input.owner,
    [LABEL.requestId]: input.requestId,
    [LABEL.specHash]: input.specHash,
    [LABEL.labels]: JSON.stringify(input.labels),
    [LABEL.runtimes]: JSON.stringify(input.runtimes),
    [LABEL.createdAt]: input.createdAt,
    [LABEL.spec]: JSON.stringify(spec),
    [LABEL.endpoints]: JSON.stringify(input.published.filter((p) => p.kind === "ws").map(({ runtime, port }) => ({ runtime, port }))),
    [LABEL.placement]: JSON.stringify(input.placement ?? {}),
    ...(input.context ? { [LABEL.context]: JSON.stringify(input.context) } : {}),
  };
  const caps = [...BASE_CAPS, ...(input.runtimes.some((r) => r.name === "sshd") ? SSHD_CAPS : [])];
  const env = Object.entries(spec.containerEnv ?? {}).filter(
    (entry): entry is [string, string] => entry[1] !== null && !new RegExp(SECRET_REF.source).test(entry[1]),
  );
  // forwardPorts are Hangar's (previews through the gateway): the broker never passes them, and nothing is published for them.
  const ports = input.published.map((p) => p.port);
  const host = config.publishHost.includes(":") ? `[${config.publishHost}]` : config.publishHost;
  return [
    "create",
    "--name", containerName(config.namePrefix, envId),
    "--hostname", envId,
    ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
    "--entrypoint", "/opt/hangar/bin/hangar",
    "--user", "0:0",
    "--security-opt", "no-new-privileges",
    "--cap-drop", "ALL",
    ...caps.flatMap((cap) => ["--cap-add", cap]),
    "--tmpfs", "/run/hangar:rw,nosuid,nodev,mode=0755,size=64m",
    ...input.bundle,
    // Components no requested runtime needs stay out of the container: an empty mount hides each.
    ...unneededComponents(spec, input.runtimes, input.bundleComponents).flatMap((name) => ["--mount", `type=tmpfs,dst=/opt/hangar/components/${name},tmpfs-size=4096`]),
    "-v", `${config.volumeRoot ? `${config.volumeRoot}/${envId}/workspace` : workspace}:${workspaceOf(spec)}`,
    ...(homeOf(spec) === workspaceOf(spec) ? [] : ["-v", `${config.volumeRoot ? `${config.volumeRoot}/${envId}/home` : home}:${homeOf(spec)}`]),
    "-e", "HANGAR_HOME=/opt/hangar",
    "-e", `HANGAR_ENV_ID=${input.publicId ?? envId}`,
    ...env.flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...(spec.hostRequirements?.cpus ? ["--cpus", String(spec.hostRequirements.cpus)] : []),
    ...(spec.hostRequirements?.memory ? ["--memory", String(Math.floor(parseSize(spec.hostRequirements.memory)))] : []),
    ...(input.network ? ["--network", input.network] : []),
    ...[...new Set(ports)].flatMap((port) => ["-p", `${host}::${port}`]),
    ...(spec.runArgs === undefined ? [] : checkRunArgs(spec.runArgs, config.allowRunArgs)),
    input.image,
    // The entrypoint is the bundle's hangar; its first arguments name what it runs.
    "environment", "boot",
  ];
}

/** Docker's own account of a failure, from `docker inspect`, as diagnostic events. */
export function inspectEvents(info: Inspect): Diagnostics["events"] {
  const object = `Container/${info.Name.replace(/^\//, "")}`;
  const at = time(info.State.FinishedAt);
  const seen = at ? { lastSeen: at } : {};
  return [
    ...(info.State.OOMKilled ? [{ type: "Warning" as const, reason: "OOMKilled", message: "the container ran out of memory (raise hostRequirements.memory)", object, ...seen }] : []),
    ...(info.State.Error ? [{ type: "Warning" as const, reason: "Error", message: info.State.Error, object, ...seen }] : []),
  ];
}

const DISK_FULL = /no space left on device|disk quota exceeded/i;

/** What took a stopped or failed container down, in provider-neutral terms. */
export function containerProblem(info: Inspect, logTail: string | undefined): Problem {
  const s = info.State;
  const since = time(s.FinishedAt) ?? time(s.StartedAt);
  const text = `${s.Error ?? ""}\n${logTail ?? ""}`;
  if (s.OOMKilled) {
    const limit = info.HostConfig?.Memory ? ` (limit ${Math.round(info.HostConfig.Memory / 1e6)} MB)` : "";
    return problem("out_of_memory", `Ran out of memory${limit}`, { phase: "running", since, detail: "OOMKilled" });
  }
  if (DISK_FULL.test(text)) return problem("out_of_disk", "The disk is full", { phase: "running", since, detail: text.split("\n").find((l) => DISK_FULL.test(l))?.trim() });
  if (s.Status === "created") return problem("environment_crashed", `The container could not start: ${s.Error ?? "unknown error"}`, { phase: "container", since, detail: s.Error });
  return problem("environment_crashed", `The container exited with code ${s.ExitCode}`, { phase: "running", since, detail: s.Error || `exit ${s.ExitCode}` });
}

/** Map an inspected container (plus bootstrap.json when running) to a protocol state. */
export function mapState(info: Inspect, report: unknown, logTail: string | undefined): { state: State; phase?: string; message?: string; problem?: Problem } & Pick<Status, "running" | "skipped"> {
  const s = info.State;
  switch (s.Status) {
    case "running": {
      const parsed = BootstrapReport.safeParse(report);
      if (!parsed.success) return { state: "bootstrapping", phase: "init" };
      const r = parsed.data;
      if (r.state === "ready") return readyStatus(r);
      if (r.state === "failed") {
        const message = [`${r.step ?? "bootstrap"}: ${r.message ?? "failed"}`, ...r.log.slice(-10)].join("\n");
        return { state: "failed", ...(r.step ? { phase: r.step } : {}), message, problem: bootstrapProblem(r) };
      }
      return { state: "bootstrapping", ...(r.step ? { phase: r.step } : {}) };
    }
    case "created":
      return s.Error ? { state: "failed", message: s.Error, problem: containerProblem(info, logTail) } : { state: "provisioning", phase: "container" };
    case "restarting":
      return { state: "bootstrapping", phase: "init" };
    case "paused":
      return { state: "paused", message: "container is paused" };
    case "removing":
      return { state: "pausing" };
    case "exited":
      // hangar environment boot exits 0 on SIGTERM; 143/137 are SIGTERM/SIGKILL from `docker stop`.
      if (!s.OOMKilled && [0, 137, 143].includes(s.ExitCode)) return { state: "paused" };
      return {
        state: "failed",
        message: `container exited with code ${s.ExitCode}${s.OOMKilled ? " (out of memory)" : ""}${s.Error ? `: ${s.Error}` : ""}${logTail ? `\n${logTail}` : ""}`,
        problem: containerProblem(info, logTail),
      };
    default:
      return { state: "failed", message: `container is ${s.Status}${s.Error ? `: ${s.Error}` : ""}`, problem: containerProblem(info, logTail) };
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The docker/podman provider. All state lives in Docker (labels, volumes, bootstrap.json); the
 * runner is the only thing that touches the docker host, so the ssh provider reuses this whole backend.
 */
export function dockerProvider(configInput: DockerConfigInput = {}, options: DockerProviderOptions = {}): Provider {
  const config = parseConfig(configInput);
  const runner = options.runner ?? localRunner(config.bin);
  const logger = options.logger ?? createLogger({ service: `hangar-provider-${options.name ?? "docker"}` });
  const pending = new Map<string, Pending>();
  const quiet = options.quietOutput === true;
  /** What a failed command printed, for a message: nothing from a quiet host. */
  const said = (r: RunResult, lines?: number) => (quiet ? `exit ${r.code}` : tail(r, lines));

  const run = (argv: string[], opts: { stdin?: string; timeoutMs?: number } = {}) => runner(argv, opts);
  const must = async (what: string, argv: string[], opts: { stdin?: string; timeoutMs?: number } = {}) => {
    const r = await run(argv, opts);
    if (r.code !== 0) throw runError(what, r, quiet);
    return r.stdout;
  };

  const inspect = async (names: string[]): Promise<Inspect[]> => {
    if (!names.length) return [];
    const r = await run(["inspect", "--type", "container", ...names]);
    if (r.code !== 0 && !isNoSuch(r)) throw runError("docker inspect", r, quiet);
    const parsed = parseJson(r.stdout);
    return Array.isArray(parsed) ? (parsed as Inspect[]) : [];
  };

  const find = async (envId: string): Promise<Inspect | undefined> => {
    if (!ENV_ID.test(envId)) return undefined;
    const [info] = await inspect([containerName(config.namePrefix, envId)]);
    return info?.Config.Labels?.[LABEL.envId] === envId ? info : undefined;
  };

  const get = async (envId: string): Promise<Inspect> => {
    const info = await find(envId);
    if (!info) throw new HangarError("not_found", `environment ${envId} not found`);
    return info;
  };

  const toStatus = async (info: Inspect): Promise<Status> => {
    const labels = info.Config.Labels ?? {};
    const name = info.Name.replace(/^\//, "");
    let report: unknown;
    let logs: string[] | undefined;
    const containerLogs = async () => {
      const r = await run(["logs", "--tail", "100", name]);
      return `${r.stdout}${r.stderr}`.trimEnd().split("\n").filter(Boolean);
    };
    if (info.State.Status === "running") {
      const r = await run(["exec", name, "cat", "/run/hangar/bootstrap.json"], { timeoutMs: 15_000 });
      if (r.code === 0) report = parseJson(r.stdout);
    } else if (info.State.Status === "exited") {
      logs = await containerLogs();
    }
    const mapped = mapState(info, report, logs?.slice(-20).join("\n") || undefined);
    const unhealthy = mapped.state === "failed" || mapped.phase === "degraded";
    if (unhealthy && logs === undefined) logs = await containerLogs();
    const diagnostics = unhealthy ? boundDiagnostics({ events: inspectEvents(info), logs: logs?.length ? [{ source: `${name}/boot`, lines: logs }] : [] }) : undefined;
    const createdAt = time(labels[LABEL.createdAt]) ?? time(info.Created) ?? new Date(0).toISOString();
    const activeAt = BootstrapReport.safeParse(report).data?.activeAt;
    const active = info.State.Status === "running" ? latest(info.State.StartedAt, activeAt) : info.State.FinishedAt;
    return {
      envId: labels[LABEL.envId] ?? "",
      owner: labels[LABEL.owner] ?? "",
      ...mapped,
      ...(diagnostics && (diagnostics.events.length || diagnostics.logs.length) ? { diagnostics } : {}),
      createdAt,
      lastActiveAt: time(active) ?? time(info.State.StartedAt) ?? createdAt,
      specHash: labels[LABEL.specHash] ?? "",
      labels: (parseJson(labels[LABEL.labels] ?? "{}") ?? {}) as Record<string, string>,
      runtimes: (parseJson(labels[LABEL.runtimes] ?? "[]") ?? []) as RuntimeRequest[],
      ...(labels[LABEL.placement] ? { placement: (parseJson(labels[LABEL.placement] ?? "{}") ?? {}) as Placement } : {}),
    };
  };

  const pendingStatus = (entry: Pending): Status =>
    entry.error ? { ...entry.status, state: "failed", message: entry.error } : entry.status;

  const imageExists = async (ref: string) => (await run(["image", "inspect", "--format", "{{.Id}}", ref])).code === 0;

  const ensureImage = async (ref: string, path: string) => {
    if (config.pullPolicy !== "always" && (await imageExists(ref))) return;
    if (config.pullPolicy === "never") throw new HangarError("invalid_spec", "the image is not on the docker host, and pullPolicy is never", { path });
    // The image comes from the user's spec: telemetry carries a keyed hash of it, never the reference.
    logger.info("Pulling the environment's image", { image_hash: ref });
    const r = await run(["pull", ref], { timeoutMs: config.pullTimeoutMs });
    if (r.code === 0) return;
    // The bundle image is the operator's, not the user's spec: whatever stops it is the provider being unusable.
    if (path === "bundleImage") throw new HangarError("backend_unavailable", `the provider's bundle image ${ref} cannot be pulled (${said(r)}); point the provider at a bundle that exists (bundleDir or bundleImage)`);
    if (/not found|manifest unknown|denied|invalid reference|repository does not exist/i.test(tail(r))) {
      throw new HangarError("invalid_spec", `cannot pull the image: ${quiet ? "the registry refused it or it does not exist" : withoutRef(tail(r), ref)}`, { path });
    }
    throw new HangarError("backend_unavailable", `pulling the image failed: ${withoutRef(said(r), ref)}`);
  };

  const resolveImage = async (spec: Spec, specHash: string): Promise<string> => {
    if (!spec.build) {
      await ensureImage(spec.image!, "image");
      return spec.image!;
    }
    const tag = `${config.namePrefix}-build:${specHash.replace(/^sha256:/, "").slice(0, 16)}`;
    if (config.pullPolicy !== "always" && (await imageExists(tag))) return tag;
    const { context, dockerfile } = buildPaths(spec.build, config.buildRoot!);
    logger.info("Building the environment's image", { image_hash: tag });
    const args = Object.entries(spec.build.args ?? {}).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
    const r = await run(["build", "-t", tag, "-f", dockerfile, ...args, context], { timeoutMs: config.pullTimeoutMs });
    if (r.code !== 0) throw new HangarError("invalid_spec", `docker build failed: ${said(r, 10)}`, { path: "build" });
    return tag;
  };

  /** Mount flags that put the bundle at /opt/hangar, and the components it has (none in an older bundle). */
  const ensureBundle = async (): Promise<{ mount: string[]; components: string[] }> => {
    if (config.bundleDir) {
      let components: string[] = [];
      try {
        components = readdirSync(join(config.bundleDir, "components")).sort();
      } catch {
        // an older bundle without components
      }
      return { mount: ["--mount", `type=bind,src=${config.bundleDir},dst=/opt/hangar,readonly`], components };
    }
    const image = config.bundleImage!;
    await ensureImage(image, "bundleImage");
    const id = (await must("docker image inspect", ["image", "inspect", "--format", "{{.Id}}", image])).trim();
    const volume = `${config.namePrefix}-bundle-${id.replace(/^sha256:/, "").slice(0, 12)}`;
    const listed = await must("populating the bundle volume", [
      "run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "/bin/sh", "-v", `${volume}:/dst`, image,
      "-c", "test -f /dst/.hangar-complete || { cp -a /opt/hangar/. /dst/ && touch /dst/.hangar-complete; }; ls /dst/components 2>/dev/null || true",
    ], { timeoutMs: 5 * 60_000 });
    return { mount: ["-v", `${volume}:/opt/hangar:ro`], components: listed.split("\n").map((line) => line.trim()).filter(Boolean) };
  };

  /** Ports to publish: each requested runtime's manifest from the bundle, else the defaults. */
  const runtimePorts = async (image: string, bundle: string[], runtimes: RuntimeRequest[]): Promise<Published[]> => {
    // Control is in every environment, asked for or not (a provider called directly may not name it).
    const names = [...new Set([CONTROL_RUNTIME, ...runtimes.map((r) => r.name)])];
    const script = 'for n do echo "--- $n"; cat "/opt/hangar/runtimes/$n/runtime.json" 2>/dev/null; echo; done';
    const r = await run(["run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "/bin/sh", ...bundle, image, "-c", script, "sh", ...names]);
    if (r.code !== 0) logger.warn("Could not read the bundle's runtime manifests, so the default ports are used", { error: said(r) });
    const sections = new Map<string, string>();
    for (const part of r.code === 0 ? r.stdout.split(/^--- /m).slice(1) : []) {
      const newline = part.indexOf("\n");
      sections.set(part.slice(0, newline), part.slice(newline + 1));
    }
    return names.flatMap((name): Published[] => {
      const manifest = RuntimeManifest.safeParse(parseJson(sections.get(name) ?? ""));
      if (manifest.success) {
        const { kind, port } = manifest.data;
        return kind !== "none" && port ? [{ runtime: name, kind, port }] : [];
      }
      const fallback = DEFAULT_MANIFESTS[name];
      return fallback ? [{ runtime: name, ...fallback }] : [];
    });
  };

  const ensureNetwork = async (profile: string | undefined): Promise<string | undefined> => {
    const network = profile === undefined ? undefined : config.networks[profile];
    if (network === undefined) return undefined;
    if (["none", "bridge", "host"].includes(network)) return network;
    if ((await run(["network", "inspect", network])).code === 0) return network;
    const r = await run(["network", "create", "--label", "dev.hangar.managed=true", network]);
    if (r.code !== 0 && !/already exists/i.test(r.stderr)) throw runError(`docker network create ${network}`, r, quiet);
    return network;
  };

  const writeInputs = async (
    envId: string,
    info: { owner: string; spec: Spec; runtimes: RuntimeRequest[]; placement?: Placement | undefined },
    secrets: Record<string, string>,
    assertion: ParsedRequest<"resume">["assertion"],
    git: ParsedRequest<"resume">["git"],
    hangar: ParsedRequest<"resume">["hangar"],
    telemetry: ParsedRequest<"resume">["telemetry"],
    context: ParsedRequest<"resume">["context"],
    /** The container to write into: its id when the caller holds one, else by name. */
    target = containerName(config.namePrefix, envId),
  ) => {
    const trace = inputsTelemetry(telemetry);
    const about = inputsContext(context, info.placement);
    const inputs = {
      envId: options.publicId?.(envId) ?? envId,
      owner: info.owner,
      spec: { ...info.spec, workspaceFolder: workspaceOf(info.spec) },
      runtimes: info.runtimes,
      secrets,
      ...(assertion ? { assertion } : {}),
      ...(git ? { git } : {}),
      ...(hangar ? { hangar } : {}),
      ...(trace ? { telemetry: trace } : {}),
      ...(about ? { context: about } : {}),
    };
    await must("writing inputs.json", [
      "exec", "-i", target, "sh", "-c",
      "umask 077; cat > /run/hangar/.inputs.json.tmp && mv /run/hangar/.inputs.json.tmp /run/hangar/inputs.json",
    ], { stdin: JSON.stringify(inputs), timeoutMs: 30_000 });
  };

  const removeAll = async (envId: string, keepDisk: boolean) => {
    const r = await run(["rm", "-f", containerName(config.namePrefix, envId)]);
    if (r.code !== 0 && !isNoSuch(r)) throw runError("docker rm", r, quiet);
    // A disk under volumeRoot is the caller's: it removes it (or keeps it) itself.
    if (keepDisk || config.volumeRoot) return;
    const { workspace, home } = volumeNames(config.namePrefix, envId);
    const v = await run(["volume", "rm", "-f", workspace, home]);
    if (v.code !== 0 && !isNoSuch(v)) throw runError("docker volume rm", v, quiet);
  };

  /**
   * Make the container, start it and give it its inputs. Returns the id of the container it made (none
   * when one of the name already existed), and works on that id after `docker create`: a create cancelled
   * meanwhile, whose envId a new create took, must not start or fill the new one's container.
   */
  const provision = async (request: ParsedRequest<"create">, envId: string, createdAt: string, placement: Placement, phase: (p: string) => void): Promise<string | undefined> => {
    const { spec } = request;
    phase("image");
    const image = await resolveImage(spec, request.specHash);
    phase("bundle");
    const { mount: bundle, components: bundleComponents } = await ensureBundle();
    const published = await runtimePorts(image, bundle, request.runtimes);
    // The bundle's own manifests decide when the create-time check could only guess (a bundle image).
    checkNetwork(spec, request.runtimes, config, (name) => published.find((entry) => entry.runtime === name)?.kind);
    const network = await ensureNetwork(spec.customizations?.hangar?.network);
    phase("container");
    const argv = createArgs({ ...request, envId, publicId: options.publicId?.(envId), createdAt, placement, image, bundle, bundleComponents, network, published, config });
    const created = await run(argv);
    if (created.code !== 0) {
      if (isConflict(created)) return undefined;
      throw runError("docker create", created, quiet);
    }
    const id = created.stdout.trim().split("\n").at(-1) || containerName(config.namePrefix, envId);
    await must("docker start", ["start", id]);
    phase("inputs");
    await writeInputs(envId, { ...request, placement }, request.secrets, request.assertion, request.git, request.hangar, request.telemetry, request.context, id);
    return id;
  };

  /**
   * After a cancelled background create: remove the container it made, by id, and its volumes only while no
   * container holds the envId's name (a create that reused the envId meanwhile owns them now).
   */
  const removeCancelled = async (envId: string, id: string | undefined, keepDisk: boolean) => {
    if (id) {
      const r = await run(["rm", "-f", id]);
      if (r.code !== 0 && !isNoSuch(r)) throw runError("docker rm", r, quiet);
    }
    if (keepDisk || config.volumeRoot || (await find(envId))) return;
    const { workspace, home } = volumeNames(config.namePrefix, envId);
    const v = await run(["volume", "rm", "-f", workspace, home]);
    if (v.code !== 0 && !isNoSuch(v)) throw runError("docker volume rm", v, quiet);
  };

  /**
   * The daemon's architecture, asked once. When it cannot say (down, an answer that is no architecture),
   * it is unknown for ARCH_RETRY_MS and then asked again, so a capabilities call does not wait on it each time.
   */
  const clock = options.now ?? Date.now;
  let hostArch: { value: Promise<Arch | undefined>; until: number } | undefined;
  const archOf = (): Promise<Arch | undefined> => {
    if (config.arch) return Promise.resolve(config.arch);
    if (hostArch && clock() < hostArch.until) return hostArch.value;
    const asked: { value: Promise<Arch | undefined>; until: number } = { value: Promise.resolve(undefined), until: Infinity };
    asked.value = run(archQuery(config.bin), { timeoutMs: 15_000 })
      .catch(() => ({ code: 1, stdout: "", stderr: "" }))
      .then((r) => {
        const arch = r.code === 0 ? ARCH_NAMES[r.stdout.trim().toLowerCase()] : undefined;
        if (!arch) asked.until = clock() + ARCH_RETRY_MS;
        return arch;
      });
    hostArch = asked;
    return asked.value;
  };

  const supportedFields = [
    ...REQUIRED_FIELDS,
    ...(config.buildRoot ? ["build"] : []),
    // Met by Hangar on every provider, as previews; listed so the field reads as supported here too.
    "forwardPorts",
    ...(config.allowRunArgs.length ? ["runArgs"] : []),
  ];

  const capabilities = async (): Promise<Capabilities> => {
    const arch = await archOf();
    return {
      provider: { name: options.name ?? "docker", version: "0.1.0" },
      protocols: ["hangar/1"],
      supportedFields,
      connectKinds: ["ws"],
      maxResources: { gpu: false },
      persistentDisk: true,
      adoptsEnvId: true,
      envIds: ENV_IDS,
      // init starts as root and runs everything but root-only runtimes as remoteUser.
      root: true,
      pause: DOCKER_PAUSE,
      // One host: its region, its architecture, and nothing to buy but what it has.
      placement: { regions: config.region ? [config.region] : [], arch: arch ? [arch] : [], capacity: ["on-demand"] },
      ...(config.directNetwork ? { network: { direct: [config.directNetwork] } } : {}),
      zoneKinds: [],
      zoneTargets: [],
      zoneKindInfo: {},
      ...(config.zones ? { zoneKinds: ["compose"], zoneTargets: ["dynamic" as const], zoneKindInfo: { compose: { description: "A Docker network with compose projects on it", apps: true, format: "a compose file (YAML)", units: [], options: {} } } } : {}),
    };
  };

  return defineProvider(options.name ?? "docker", {
    capabilities,

    ...(config.zones ? composeZoneHandlers({ run, prefix: config.namePrefix, containerName: (envId) => containerName(config.namePrefix, envId), now: Date.now }) : {}),

    create: async (request) => {
      const { requestId, owner, spec } = request;
      refuseSharedVolume(spec, "docker");
      if (request.envId !== undefined && !ENV_ID.test(request.envId)) throw new HangarError("invalid_spec", `envId ${request.envId} is not one this provider gives`, { path: "envId" });
      const envId = request.envId ?? `env-${sha256(`${owner}\0${requestId}`).slice(0, 12)}`;
      const inFlight = pending.get(envId);
      if (inFlight && !inFlight.cancelled) return { envId, state: pendingStatus(inFlight).state };
      const names = (
        await must("docker ps", ["ps", "-a", "--filter", `label=${LABEL.requestId}=${requestId}`, "--filter", `label=${LABEL.owner}=${owner}`, "--format", "{{.Names}}"])
      ).split("\n").filter((name) => name.startsWith(`${config.namePrefix}-env-`));
      const [existing] = await inspect(names);
      if (existing) return { envId: existing.Config.Labels?.[LABEL.envId] ?? envId, state: (await toStatus(existing)).state };
      if (request.envId !== undefined && (await find(envId))) throw new HangarError("conflict", `environment ${envId} still exists`);

      checkSpec(spec, config);
      const offered = await capabilities();
      refuseUnmet(spec, offered);
      checkNetwork(spec, request.runtimes, config);
      checkSecrets(spec, request.secrets);
      const createdAt = new Date().toISOString();
      const placement = placementFor(spec, offered);
      if (!config.background) {
        await provision(request, envId, createdAt, placement, () => {});
        return { envId, state: (await toStatus(await get(envId))).state };
      }
      const entry: Pending = {
        status: { envId, owner, state: "provisioning", phase: "image", createdAt, lastActiveAt: createdAt, specHash: request.specHash, labels: request.labels, runtimes: request.runtimes },
      };
      pending.set(envId, entry);
      // Only this create's own entry goes: a create that reused the envId after a cancel has its own.
      const done = () => pending.get(envId) === entry && pending.delete(envId);
      provision(request, envId, createdAt, placement, (phase) => (entry.status.phase = phase)).then(
        async (id) => {
          if (entry.cancelled) await removeCancelled(envId, id, entry.cancelled.keepDisk).catch((error: unknown) => logger.warn("Cleaning up a cancelled environment failed; delete it again to retry", { env_id: envId, error }));
          done();
        },
        (error: unknown) => {
          logger.warn("Provisioning an environment failed; its status shows why", { env_id: envId, error });
          if (entry.cancelled) done();
          else entry.error = error instanceof Error ? error.message : String(error);
        },
      );
      return { envId, state: "provisioning" as const };
    },

    resume: async ({ envId, secrets, assertion, git, hangar, telemetry, context }) => {
      if (pending.has(envId)) throw new HangarError("conflict", `environment ${envId} is still provisioning`);
      const info = await get(envId);
      if (info.State.Status === "running") return { state: (await toStatus(info)).state };
      const labels = info.Config.Labels ?? {};
      const spec = (parseJson(labels[LABEL.spec] ?? "") ?? {}) as Spec;
      if (secrets === undefined && declaredSecrets(spec).length) {
        throw new HangarError("invalid_spec", `start needs secrets: the spec declares ${declaredSecrets(spec).join(", ")} and the provider does not store them`, { path: "secrets" });
      }
      checkSecrets(spec, secrets ?? {});
      await must("docker start", ["start", containerName(config.namePrefix, envId)]);
      const placement = (parseJson(labels[LABEL.placement] ?? "{}") ?? {}) as Placement;
      // Each field the resume does not give keeps the create's (a rename changes the name; a CLI may send none).
      const previous = (parseJson(labels[LABEL.context] ?? "{}") ?? {}) as NonNullable<typeof context>;
      const merged = { ...previous, ...Object.fromEntries(Object.entries(context ?? {}).filter(([, value]) => value !== undefined)) };
      await writeInputs(envId, { owner: labels[LABEL.owner] ?? "", spec, runtimes: (parseJson(labels[LABEL.runtimes] ?? "[]") ?? []) as RuntimeRequest[], placement }, secrets ?? {}, assertion, git, hangar, telemetry, Object.keys(merged).length ? merged : undefined);
      return { state: "bootstrapping" as const };
    },

    pause: async ({ envId, level }) => {
      pauseLevel(level, DOCKER_PAUSE, options.name ?? "docker");
      if (pending.has(envId)) throw new HangarError("conflict", `environment ${envId} is still provisioning`);
      const inspect = await get(envId);
      // With snapshots, stopping runs one before init exits: give it the time.
      const spec = (parseJson(inspect.Config.Labels?.[LABEL.spec] ?? "") ?? {}) as Spec;
      const timeout = spec.customizations?.hangar?.snapshots ? Math.max(config.stopTimeoutSec, 40) : config.stopTimeoutSec;
      await must("docker stop", ["stop", "-t", String(timeout), containerName(config.namePrefix, envId)], { timeoutMs: (timeout + 30) * 1000 });
      return { state: "paused" as const };
    },

    delete: async ({ envId, keepDisk }) => {
      if (!ENV_ID.test(envId)) return { state: "deleted" as const };
      const inFlight = pending.get(envId);
      if (inFlight) {
        inFlight.cancelled = { keepDisk: keepDisk ?? false };
        if (inFlight.error) pending.delete(envId);
      }
      await removeAll(envId, keepDisk ?? false);
      return { state: "deleted" as const };
    },

    status: async ({ envId }) => {
      const inFlight = pending.get(envId);
      if (inFlight && !inFlight.cancelled) return pendingStatus(inFlight);
      return toStatus(await get(envId));
    },

    connect: async ({ envId }) => {
      const info = await get(envId);
      const status = await toStatus(info);
      if (status.state !== "ready") throw new HangarError("conflict", `environment ${envId} is ${status.state}, not ready`);
      const published = (parseJson(info.Config.Labels?.[LABEL.endpoints] ?? "[]") ?? []) as { runtime: string; port: number }[];
      const host = config.publishHost.includes(":") ? `[${config.publishHost}]` : config.publishHost;
      // Its address on the bridge the daemon's containers share: other environments there dial it directly.
      const address = config.directNetwork ? Object.values(info.NetworkSettings.Networks ?? {}).map((n) => n.IPAddress).find(Boolean) : undefined;
      return {
        endpoints: published.flatMap(({ runtime, port }) => {
          const hostPort = info.NetworkSettings.Ports?.[`${port}/tcp`]?.[0]?.HostPort;
          const direct = runtime === CONTROL_RUNTIME && address ? { direct: [`ws://${address.includes(":") ? `[${address}]` : address}:${port}/`] } : {};
          return hostPort ? [{ runtime, kind: "ws" as const, url: `http://${host}:${hostPort}`, ...direct }] : [];
        }),
      };
    },

    list: async ({ owner, labels }) => {
      const filters = ["--filter", `label=${LABEL.envId}`, ...(owner ? ["--filter", `label=${LABEL.owner}=${owner}`] : [])];
      const names = (await must("docker ps", ["ps", "-a", ...filters, "--format", "{{.Names}}"])).split("\n").filter(Boolean);
      const ours = names.filter((name) => name.startsWith(`${config.namePrefix}-env-`));
      const statuses = await Promise.all((await inspect(ours)).map(toStatus));
      const seen = new Set(statuses.map((s) => s.envId));
      const inFlight = [...pending.values()].filter((p) => !p.cancelled && !seen.has(p.status.envId)).map(pendingStatus);
      return {
        items: [...statuses, ...inFlight]
          .filter((s) => !owner || s.owner === owner)
          .filter((s) => Object.entries(labels ?? {}).every(([k, v]) => s.labels[k] === v)),
      };
    },
  });
}
