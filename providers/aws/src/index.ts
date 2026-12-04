import { createHash, createHmac } from "node:crypto";
import { type AwsClient, awsClient, type Transport, isAwsError } from "@hangar/aws";
import { parseSize, placementFor } from "@hangar/core";
import { AWS_SKUS, bundledSheet, cloudEstimate, type LivePricing, pickSku, sizeOf } from "@hangar/pricing";
import {
  type Capabilities,
  type Capacity,
  CONTROL_RUNTIME,
  envIdAdoptable,
  HangarError,
  type ParsedRequest,
  type PauseDescriptor,
  type Placement,
  type ProbeResult,
  type ProblemCode,
  PROBLEM_RETRYABLE,
  REQUIRED_FIELDS,
  type RuntimeRequest,
  type Spec,
  Status,
} from "@hangar/protocol";
import { defineProvider, pauseLevel, type Provider, refuseSharedVolume, refuseUnmet } from "@hangar/provider-kit";
import { dockerProvider } from "@hangar/provider-docker";
import { createLogger, type Logger } from "@hangar/telemetry";
import { type AwsApi, awsApi, type CredentialSource, type Instance, roleCredentials, type Volume, webIdentityCredentials } from "./api.ts";
import { type AwsConfig, type AwsConfigInput, offeredRegions, parseConfig } from "./config.ts";
import { awsLivePricing } from "./pricing.ts";
import { userData } from "./scripts.ts";
import { ssmRunner } from "./ssm-runner.ts";

export * from "./bucket.ts";
export * from "./connection.ts";
export * from "./api.ts";
export * from "./config.ts";
export * from "./permissions.ts";
export * from "./pricing.ts";
export * from "./scripts.ts";
export * from "./seal.ts";
export * from "./ssm-runner.ts";

/**
 * The AWS provider (next.md section 9, "AWS (EC2 + EBS)"): one EC2 instance per environment, running the bundle in
 * rootless Podman, driven by the docker provider over SSM (ssm-runner.ts), with the environment's disk on its own
 * encrypted gp3 volume that outlives the instance. Every instance, volume, network interface and snapshot is tagged
 * when it is made (hangar-managed, hangar-env, hangar-owner, hangar-template), so Cost Explorer splits the bill and
 * the role's permissions stop at Hangar's own resources.
 *
 * What survives where: the environment's definition (owner, labels, its volume, where it runs) is a SecureString in
 * Parameter Store under /hangar/<prefix>/env/<envId>; its spec and runtimes are also on its volume, so a replacement
 * instance recreates the container. Secrets are never stored: they reach the container on create and resume,
 * sealed, over SSM.
 */

export const TAG = {
  managed: "hangar-managed",
  env: "hangar-env",
  owner: "hangar-owner",
  template: "hangar-template",
  /** The provider's name prefix, so two providers in one account leave each other's resources alone. */
  provider: "hangar-provider",
  /** A snapshot made for a fork, deleted once the fork's volume exists. */
  temp: "hangar-temp",
  /** The broker's snapshot id, on a disk snapshot. */
  snapshot: "hangar-snapshot",
} as const;

export const AWS_PAUSE: PauseDescriptor[] = [
  {
    level: "stop",
    default: true,
    label: "Stop",
    billing: "storage",
    survives: "disk",
    resumeSeconds: { typical: 90 },
    notes: [
      { severity: "info", text: "The instance stops and its compute is no longer billed. The data volume stays, billed as storage." },
      { severity: "info", text: "A spot environment's instance is terminated instead, since a one-time spot instance cannot be stopped; resume launches a new one on the same volume." },
    ],
  },
  {
    level: "suspend",
    label: "Hibernate",
    billing: "storage",
    survives: "memory",
    resumeSeconds: { typical: 60 },
    notes: [
      { severity: "info", text: "Memory is written to the encrypted root volume and comes back on resume, with running programs as they were." },
      { severity: "warning", text: "Only for on-demand environments on instance types that support hibernation (the probe says which); others refuse it. AWS allows at most 60 days in hibernation." },
    ],
  },
];

/** The sizes Hangar picks from (pricing's table), offered on EC2. */
const TYPES = AWS_SKUS.map((sku) => sku.name);
/** Codes AWS answers when there is no capacity for a launch: a spot-with-fallback launch tries on-demand then. */
const NO_CAPACITY = ["InsufficientInstanceCapacity", "InsufficientCapacity", "SpotMaxPriceTooLow", "MaxSpotInstanceCountExceeded", "InsufficientFreeAddressesInSubnet"];
const OVER_QUOTA = ["VcpuLimitExceeded", "InstanceLimitExceeded", "MaxSpotInstanceCountExceeded"];
const ENV_IDS = { hosted: true, maxLength: 57 } as const;
const UBUNTU = (arch: "amd64" | "arm64") => `/aws/service/canonical/ubuntu/server/24.04/stable/current/${arch}/hvm/ebs-gp3/ami-id`;
/** Service Quotas codes: running on-demand standard instances' vCPUs, and standard spot requests' vCPUs. */
const QUOTAS = { "quota.on-demand": "L-1216C47A", "quota.spot": "L-34B43A08" } as const;
const GB = 1024 ** 3;

/** An error whose cause names the problem status reports (an insufficient-capacity launch, a volume that will not mount). */
const fault = (problem: ProblemCode, message: string, options: { retryable?: boolean } = {}) =>
  new HangarError(problem === "quota_exceeded" ? "quota_exceeded" : "backend_unavailable", message, { retryable: options.retryable ?? PROBLEM_RETRYABLE[problem], cause: { problem } });
const problemOf = (error: HangarError): ProblemCode =>
  (error.cause as { problem?: ProblemCode } | undefined)?.problem ?? (error.code === "quota_exceeded" ? "quota_exceeded" : error.code === "backend_unavailable" ? "backend_unavailable" : "unknown");

/** What Parameter Store keeps about an environment: no secrets, and nothing it does not need to answer status. */
export interface EnvMeta {
  v: 1;
  envId: string;
  owner: string;
  requestId: string;
  specHash: string;
  labels: Record<string, string>;
  runtimes: RuntimeRequest[];
  createdAt: string;
  placement: Placement;
  /** What the spec asked for (or the provider's default): spot-with-fallback launches spot first each time. */
  capacity: Capacity;
  arch: "amd64" | "arm64";
  /** The hangar-template tag's value (an opaque id for a user's template). */
  template: string;
  instanceType: string;
  az: string;
  sizeGb: number;
  volumeId?: string;
  hibernation: boolean;
  /** How many instances it has launched: each launch's idempotency token. */
  launches: number;
  phase: "creating" | "created" | "paused" | "deleted";
  pause?: { level: "stop" | "suspend" };
  /** Deleted with keepDisk: the volume stays, and a create with this envId takes it again. */
  kept?: boolean;
  /** Why its create failed, for status. */
  failure?: { code: ProblemCode; message: string; at: string };
}

/** The definition on the environment's own volume, for a replacement instance: also no secrets. */
interface EnvFile {
  envId: string;
  owner: string;
  requestId: string;
  spec: Spec;
  specHash: string;
  labels: Record<string, string>;
  runtimes: RuntimeRequest[];
  context?: { name?: string | undefined; url?: string | undefined } | undefined;
}

interface Pending {
  status: Status;
  error?: { code: ProblemCode; message: string };
  cancelled?: boolean;
}

export interface AwsProviderOptions {
  name?: string;
  logger?: Logger;
  /** The base credentials the role is assumed with (or used as they are when no role is set). */
  credentials?: CredentialSource;
  /**
   * Keyless instead (the broker's workload identity): a token AssumeRoleWithWebIdentity exchanges for the role's
   * credentials, with no base credentials at all. Needs the config's roleArn.
   */
  webIdentity?: () => Promise<string>;
  /** The transport for every AWS call: the broker's goes through its outbound guard. */
  transport?: Transport;
  /** Keys the opaque values of the owner and template tags; unset, a plain SHA-256 (still no name in a tag). */
  tagKey?: string | Buffer;
  /** Live prices; default the Price List API with the role's credentials. `false`: bundled prices only. */
  livePricing?: LivePricing | false;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const metaName = (prefix: string, envId: string) => `/hangar/${prefix}/env/${envId}`;

const noCredentials: CredentialSource = () => {
  throw new HangarError("invalid_spec", "the provider has no AWS credentials: give it base credentials or keyless sign-in");
};

export function awsProvider(configInput: AwsConfigInput, options: AwsProviderOptions): Provider & { reap(): Promise<number>; settled(): Promise<void>; api: AwsApi } {
  const config: AwsConfig = parseConfig(configInput);
  const name = options.name ?? "aws";
  const logger = options.logger ?? createLogger({ service: `hangar-provider-${name}` });
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const clientOptions = { ...(options.transport ? { transport: options.transport } : {}), endpoints: config.endpoints };
  const sessionName = `hangar-${config.namePrefix}`;
  const credentials = options.webIdentity
    ? webIdentityCredentials({ token: options.webIdentity, region: config.region, roleArn: config.roleArn ?? "", sessionName, client: clientOptions, now })
    : roleCredentials({ base: options.credentials ?? noCredentials, region: config.region, roleArn: config.roleArn, externalId: config.externalId, sessionName, client: clientOptions, now });
  if (options.webIdentity && !config.roleArn) throw new HangarError("invalid_spec", "keyless sign-in needs the role to assume (roleArn)", { path: "roleArn" });
  const client: AwsClient = awsClient({ ...clientOptions, region: config.region, credentials });
  const api = awsApi(client);
  const live = options.livePricing === false ? undefined : (options.livePricing ?? awsLivePricing({ credentials, ...(options.transport ? { transport: options.transport } : {}), endpoints: config.endpoints, now }));
  const pending = new Map<string, Pending>();
  const keys = new Map<string, string>();
  const amis = new Map<string, string>();
  let hibernating: Promise<Set<string>> | undefined;
  let lastReap = 0;

  const opaque = (kind: string, value: string) => `${kind}-${(options.tagKey ? createHmac("sha256", options.tagKey) : createHash("sha256")).update(`${kind}\0${value}`).digest("hex").slice(0, 20)}`;
  /** An operator's shared template keeps its name; a user's (owner/name) is a keyed hash, like the owner. */
  const templateTag = (spec: Spec) => {
    const ref = (spec.customizations?.hangar as { template?: unknown } | undefined)?.template;
    return typeof ref !== "string" || !ref ? "none" : ref.includes("/") ? opaque("t", ref) : ref.slice(0, 200);
  };
  const tagsFor = (meta: Pick<EnvMeta, "envId" | "owner" | "template">) => ({
    [TAG.managed]: "true",
    [TAG.env]: meta.envId,
    [TAG.owner]: opaque("o", meta.owner),
    [TAG.template]: meta.template,
    [TAG.provider]: config.namePrefix,
  });
  const ours = { [TAG.managed]: "true", [TAG.provider]: config.namePrefix };

  // ---- the definition in Parameter Store ----
  const getMeta = async (envId: string): Promise<EnvMeta | undefined> => {
    const value = await api.getParameter(metaName(config.namePrefix, envId));
    if (!value) return undefined;
    try {
      return JSON.parse(value) as EnvMeta;
    } catch {
      return undefined;
    }
  };
  const putMeta = (meta: EnvMeta) => api.putParameter(metaName(config.namePrefix, meta.envId), JSON.stringify(meta));

  // ---- waits ----
  const until = async <T>(what: string, check: () => Promise<T | undefined>, timeoutMs: number, cancelled?: () => boolean): Promise<T> => {
    const deadline = now() + timeoutMs;
    for (;;) {
      if (cancelled?.()) throw new HangarError("conflict", "cancelled by a delete");
      const value = await check();
      if (value !== undefined) return value;
      if (now() > deadline) throw new HangarError("backend_unavailable", `${what} did not happen in time`, { retryable: true });
      await sleep(config.pollMs);
    }
  };
  const liveInstances = (envId: string) => api.instances({ ...ours, [TAG.env]: envId }, ["pending", "running", "stopping", "stopped", "shutting-down"]);
  const instanceById = async (envId: string, instanceId: string) => (await api.instances({ ...ours, [TAG.env]: envId })).find((i) => i.instanceId === instanceId);

  const runnerFor = (instanceId: string) => ssmRunner({ api, instanceId, pollMs: Math.min(config.pollMs, 2000), timeoutMs: config.commandTimeoutMs, sleep, keys });
  /** The docker provider on an instance: the same code that runs environments on a Docker host. */
  const dockerOn = (instanceId: string, meta: Pick<EnvMeta, "arch" | "placement">, volumeRoot?: string) =>
    dockerProvider(
      {
        bin: "hangar-docker",
        namePrefix: config.namePrefix,
        ...(config.bundleImage ? { bundleImage: config.bundleImage } : { bundleDir: config.bundleDir }),
        publishHost: "0.0.0.0",
        arch: meta.arch,
        ...(meta.placement.region ? { region: meta.placement.region } : {}),
        ...(volumeRoot ? { volumeRoot } : {}),
        zones: false,
        background: false,
        stopTimeoutSec: 20,
      },
      { runner: runnerFor(instanceId), name, logger },
    );
  /**
   * The spec the docker provider on the instance gets: capacity is this provider's to meet (the instance is spot
   * or not), not the container's.
   */
  const containerSpec = (spec: Spec): Spec => {
    const hangar = spec.customizations?.hangar as Record<string, unknown> | undefined;
    if (!hangar || !("capacity" in hangar)) return spec;
    const { capacity: _capacity, ...rest } = hangar;
    return { ...spec, customizations: { ...spec.customizations, hangar: rest as never } };
  };

  // ---- placement ----
  const capabilities = async (): Promise<Capabilities> => ({
    provider: { name, version: "0.1.0" },
    protocols: ["hangar/1"],
    supportedFields: [...REQUIRED_FIELDS, "forwardPorts"],
    connectKinds: ["ws"],
    maxResources: { cpus: 16, memory: "64gb", storage: "16384gb", gpu: false },
    persistentDisk: true,
    adoptsEnvId: true,
    envIds: ENV_IDS,
    root: true,
    pause: AWS_PAUSE,
    placement: { regions: offeredRegions(config.region), arch: ["amd64", "arm64"], capacity: ["on-demand", "spot", "spot-with-fallback"] },
    snapshots: { disk: true },
    fork: { methods: ["volume-snapshot"] },
    estimate: { sources: live ? ["live", "bundled"] : ["bundled"] },
    ...(config.directNetwork ? { network: { direct: [config.directNetwork] } } : {}),
    zoneKinds: [],
    zoneTargets: [],
    zoneKindInfo: {},
  });

  const defaults = () => ({ cpus: 2, memory: "4gb", disk: `${config.diskGb}gb` });
  /** The instance type: the cheapest of Hangar's sizes that fits, as the estimate prices it. */
  const instanceType = (spec: Spec, arch: "amd64" | "arm64") => {
    const sheet = bundledSheet("aws", config.region) ?? bundledSheet("aws", "us-east-1")!;
    return pickSku("aws", sizeOf(spec, defaults()).size, arch, sheet).name;
  };
  const diskGbOf = (spec: Spec) => Math.max(8, Math.ceil(spec.hostRequirements?.storage ? parseSize(spec.hostRequirements.storage) / 1e9 : config.diskGb));
  const imageFor = async (arch: "amd64" | "arm64") => {
    if (config.imageId) return config.imageId;
    const held = amis.get(arch);
    if (held) return held;
    const id = await api.getParameter(UBUNTU(arch), false);
    if (!id) throw new HangarError("backend_unavailable", "the Ubuntu AMI id could not be read");
    amis.set(arch, id);
    return id;
  };
  /** The zones the type is offered in that the provider can launch into (its subnets' zones, or any). */
  const zonesFor = async (type: string): Promise<{ az: string; subnetId?: string }[]> => {
    const offered = new Set((await api.offeredTypes([type])).map((o) => o.az));
    if (config.subnetIds.length) {
      const subnets = await api.subnets(config.subnetIds);
      return subnets.filter((s) => offered.has(s.az)).map((s) => ({ az: s.az, subnetId: s.subnetId }));
    }
    const zones = await api.zones();
    return zones.filter((az) => offered.has(az)).map((az) => ({ az }));
  };
  const subnetIn = async (az: string): Promise<string | undefined> => {
    if (!config.subnetIds.length) return undefined;
    const subnet = (await api.subnets(config.subnetIds)).find((s) => s.az === az);
    if (!subnet) throw new HangarError("backend_unavailable", `the provider has no subnet in ${az}, where the environment's volume is`, { retryable: false });
    return subnet.subnetId;
  };
  const canHibernate = async (type: string) => {
    hibernating ??= api.hibernationTypes(TYPES).catch(() => {
      hibernating = undefined;
      return new Set<string>();
    });
    return (await hibernating).has(type);
  };

  /** Launches the environment's instance in its volume's zone: spot first where asked, on-demand when that has no capacity and fallback is allowed. */
  const launch = async (meta: EnvMeta): Promise<Instance> => {
    const spotFirst = meta.capacity === "spot" || meta.capacity === "spot-with-fallback";
    const memoryGb = AWS_SKUS.find((sku) => sku.name === meta.instanceType)?.memoryGb ?? 64;
    const attempt = async (spot: boolean) => {
      meta.launches += 1;
      const hibernation = !spot && (await canHibernate(meta.instanceType));
      const instance = await api.runInstance({
        imageId: await imageFor(meta.arch),
        instanceType: meta.instanceType,
        instanceProfile: config.instanceProfile,
        userData: userData(),
        az: meta.az,
        subnetId: await subnetIn(meta.az),
        securityGroupIds: config.securityGroupIds,
        publicAddress: config.address === "public",
        // Hibernation writes the instance's memory to the root volume: room for it, encrypted (AWS requires both).
        rootGb: hibernation ? Math.max(16, Math.ceil(memoryGb) + 12) : 16,
        hibernation,
        spot,
        tags: tagsFor(meta),
        clientToken: `${meta.envId}-${meta.launches}`,
      });
      meta.hibernation = hibernation;
      meta.placement = { ...meta.placement, capacity: spot ? "spot" : "on-demand" };
      return instance;
    };
    try {
      return await attempt(spotFirst);
    } catch (error) {
      if (spotFirst && meta.capacity === "spot-with-fallback" && isAwsError(error, ...NO_CAPACITY)) {
        logger.info("No spot capacity; launching on demand", { env_id: meta.envId });
        return await attempt(false);
      }
      throw launchError(error);
    }
  };
  const launchError = (error: unknown): unknown => {
    if (isAwsError(error, ...OVER_QUOTA)) return new HangarError("quota_exceeded", `AWS refused the launch: the account's vCPU quota is used up (${error.code})`);
    if (isAwsError(error, ...NO_CAPACITY)) return fault("insufficient_resources", `AWS has no capacity for this instance type in the zone (${error.code})`, { retryable: true });
    return error;
  };

  const waitRunning = (envId: string, instanceId: string, cancelled?: () => boolean) =>
    until(
      "the instance starting",
      async () => {
        const instance = await instanceById(envId, instanceId);
        if (instance?.state === "running") return instance;
        if (!instance || ["terminated", "shutting-down"].includes(instance.state)) {
          const spot = instance?.stateReason?.startsWith("Server.Spot");
          throw fault(spot ? "insufficient_resources" : "node_lost", `the instance ended while starting${instance?.stateReason ? ` (${instance.stateReason})` : ""}`, { retryable: true });
        }
        return undefined;
      },
      config.bootTimeoutMs,
      cancelled,
    );
  const waitVolume = (volumeId: string, states: readonly string[], timeoutMs: number, cancelled?: () => boolean) =>
    until(
      `the volume becoming ${states.join(" or ")}`,
      async () => {
        const volume = await api.volume(volumeId);
        if (!volume) throw new HangarError("not_found", "the environment's volume is gone");
        if (volume.state === "error") throw new HangarError("backend_unavailable", "the volume failed", { retryable: false });
        return states.includes(volume.state) ? volume : undefined;
      },
      timeoutMs,
      cancelled,
    );
  /** Waits for the instance's SSM agent and helpers (user data done), then mounts the volume; answers its root. */
  const ready = async (meta: EnvMeta, instanceId: string, phase: (p: string) => void, cancelled?: () => boolean): Promise<string> => {
    const runner = runnerFor(instanceId);
    phase("agent");
    await until(
      "the instance's SSM agent registering",
      async () => ((await api.ssmOnline(instanceId)) ? true : undefined),
      config.bootTimeoutMs,
      cancelled,
    );
    await until(
      "the instance's setup finishing",
      async () => {
        try {
          await runner.publicKey();
          return true;
        } catch (error) {
          if (error instanceof HangarError && error.code === "backend_unavailable") return undefined;
          throw error;
        }
      },
      config.bootTimeoutMs,
      cancelled,
    );
    phase("disk");
    const mounted = await runner(["hangar-disk", "attach", meta.volumeId!, meta.envId], { timeoutMs: 5 * 60_000 });
    if (mounted.code !== 0) throw fault("disk_unavailable", "the data volume could not be mounted on the instance", { retryable: true });
    return mounted.stdout.trim();
  };
  const attach = async (meta: EnvMeta, instanceId: string, cancelled?: () => boolean) => {
    await api.attachVolume(meta.volumeId!, instanceId);
    await until(
      "the volume attaching",
      async () => {
        const volume = await api.volume(meta.volumeId!);
        return volume?.state === "in-use" && volume.attachedTo === instanceId ? true : undefined;
      },
      5 * 60_000,
      cancelled,
    );
  };

  // ---- background work, tracked for status ----
  const track = (envId: string, status: Status, work: (entry: Pending) => Promise<void>, onFail?: (error: unknown) => Promise<void>) => {
    const entry: Pending = { status };
    pending.set(envId, entry);
    const done = () => pending.get(envId) === entry && pending.delete(envId);
    work(entry).then(done, async (error: unknown) => {
      if (entry.cancelled) return void done();
      const wrapped = HangarError.wrap(error);
      logger.warn("An environment's operation on AWS failed; its status shows why", { env_id: envId, error: wrapped.message });
      entry.error = { code: problemOf(wrapped), message: wrapped.message };
      await onFail?.(error).catch(() => undefined);
      done();
    });
    return entry;
  };
  const failure = (code: ProblemCode, message: string): EnvMeta["failure"] => ({ code, message: message.slice(0, 500), at: new Date(now()).toISOString() });
  /** A failed operation's reason, kept in the definition so status shows it after the operation is gone. */
  const remember = (meta: EnvMeta) => async (error: unknown) => {
    const wrapped = HangarError.wrap(error);
    meta.failure = failure(problemOf(wrapped), wrapped.message);
    await putMeta(meta);
  };

  const statusBase = (meta: EnvMeta): Status => ({
    envId: meta.envId,
    owner: meta.owner,
    state: "provisioning",
    createdAt: meta.createdAt,
    lastActiveAt: meta.createdAt,
    specHash: meta.specHash,
    labels: meta.labels,
    runtimes: meta.runtimes,
    placement: meta.placement,
  });
  const failed = (meta: EnvMeta, code: ProblemCode, message: string, retryable = PROBLEM_RETRYABLE[code]): Status => ({
    ...statusBase(meta),
    state: "failed",
    message,
    problem: { code, message, retryable, since: new Date(now()).toISOString(), phase: "running" },
  });

  /** Provision a new environment: volume, instance, disk, container. */
  const provision = async (entry: Pending, meta: EnvMeta, request: ParsedRequest<"create">, source: { snapshotId: string; temp: boolean } | undefined, kept: Volume | undefined) => {
    const phase = (p: string) => (entry.status.phase = p);
    const cancelled = () => !!entry.cancelled;
    const spec = request.spec;
    phase("volume");
    let volume = kept;
    if (!volume) {
      volume = await api.createVolume({ az: meta.az, sizeGb: meta.sizeGb, snapshotId: source?.snapshotId, tags: tagsFor(meta), clientToken: `${meta.envId}-volume-${meta.launches}` });
    }
    meta.volumeId = volume.volumeId;
    await putMeta(meta);
    await waitVolume(volume.volumeId, ["available"], 10 * 60_000, cancelled);
    if (source?.temp) await api.deleteSnapshot(source.snapshotId).catch(() => undefined);
    phase("instance");
    const instance = await launch(meta);
    await putMeta(meta);
    await waitRunning(meta.envId, instance.instanceId, cancelled);
    await attach(meta, instance.instanceId, cancelled);
    const root = await ready(meta, instance.instanceId, phase, cancelled);
    phase("container");
    await writeEnvFile(instance.instanceId, { envId: meta.envId, owner: meta.owner, requestId: meta.requestId, spec, specHash: meta.specHash, labels: meta.labels, runtimes: meta.runtimes, context: request.context });
    if (cancelled()) throw new HangarError("conflict", "cancelled by a delete");
    await dockerOn(instance.instanceId, meta, root).create({ ...request, envId: meta.envId, spec: containerSpec(spec), source: undefined });
    meta.phase = "created";
    await putMeta(meta);
  };
  const writeEnvFile = async (instanceId: string, file: EnvFile) => {
    const r = await runnerFor(instanceId)(["hangar-disk", "write-env", file.envId], { stdin: JSON.stringify(file), timeoutMs: 60_000 });
    if (r.code !== 0) throw fault("disk_unavailable", "the environment's definition could not be written to its volume", { retryable: true });
  };
  const readEnvFile = async (instanceId: string, envId: string): Promise<EnvFile> => {
    const r = await runnerFor(instanceId)(["hangar-disk", "read-env", envId], { timeoutMs: 60_000 });
    if (r.code !== 0) throw fault("disk_unavailable", "the environment's definition is not on its volume", { retryable: false });
    return JSON.parse(r.stdout) as EnvFile;
  };

  /** A new instance on the environment's volume: after a spot interruption, or a spot environment's stop. */
  const replace = async (entry: Pending, meta: EnvMeta, request: ParsedRequest<"resume">) => {
    const phase = (p: string) => (entry.status.phase = p);
    phase("volume");
    const volume = await waitVolume(meta.volumeId!, ["available", "in-use"], config.detachTimeoutMs);
    if (volume.state === "in-use") await waitVolume(meta.volumeId!, ["available"], config.detachTimeoutMs);
    meta.az = volume.az;
    phase("instance");
    const instance = await launch(meta);
    await putMeta(meta);
    await waitRunning(meta.envId, instance.instanceId);
    await attach(meta, instance.instanceId);
    const root = await ready(meta, instance.instanceId, phase);
    phase("container");
    const file = await readEnvFile(instance.instanceId, meta.envId);
    const context = { ...file.context, ...Object.fromEntries(Object.entries(request.context ?? {}).filter(([, v]) => v !== undefined)) };
    await dockerOn(instance.instanceId, meta, root).create({
      requestId: meta.requestId,
      envId: meta.envId,
      owner: meta.owner,
      spec: containerSpec(file.spec),
      specHash: meta.specHash,
      labels: meta.labels,
      runtimes: meta.runtimes,
      secrets: request.secrets ?? {},
      ...(request.assertion ? { assertion: request.assertion } : {}),
      ...(request.git ? { git: request.git } : {}),
      ...(request.hangar ? { hangar: request.hangar } : {}),
      ...(request.telemetry ? { telemetry: request.telemetry } : {}),
      ...(Object.keys(context).length ? { context } : {}),
    } as ParsedRequest<"create">);
    meta.phase = "created";
    delete meta.pause;
    await putMeta(meta);
  };

  const declared = (spec: Spec) => spec.customizations?.hangar?.secrets ?? [];

  const statusOf = async (envId: string): Promise<Status> => {
    const entry = pending.get(envId);
    if (entry && !entry.cancelled) {
      if (!entry.error) return entry.status;
      return { ...entry.status, state: "failed", message: entry.error.message, problem: { code: entry.error.code, message: entry.error.message, retryable: PROBLEM_RETRYABLE[entry.error.code], since: new Date(now()).toISOString() } };
    }
    const meta = await getMeta(envId);
    if (!meta || meta.phase === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
    if (meta.failure) return failed(meta, meta.failure.code, meta.failure.message);
    const [instance] = await liveInstances(envId);
    if (!instance) {
      if (meta.phase === "paused") return { ...statusBase(meta), state: "paused" };
      if (meta.phase === "creating") return failed(meta, "backend_unavailable", "its create was interrupted before it finished; delete it and create it again", true);
      const ended = (await api.instances({ ...ours, [TAG.env]: envId }, ["terminated"])).sort((a, b) => (b.launchTime ?? "").localeCompare(a.launchTime ?? ""))[0];
      if (ended?.stateReason === "Server.SpotInstanceTermination") return failed(meta, "evicted", "AWS reclaimed the spot instance; its data volume is kept, and a resume launches a new instance on it");
      return failed(meta, "node_lost", "the environment's instance is gone; its data volume is kept, and a resume launches a new instance on it");
    }
    switch (instance.state) {
      case "pending":
        return { ...statusBase(meta), state: "provisioning", phase: "instance" };
      case "stopping":
      case "shutting-down":
        return { ...statusBase(meta), state: "pausing" };
      case "stopped":
        return { ...statusBase(meta), state: "paused" };
    }
    try {
      const inner = Status.parse(await dockerOn(instance.instanceId, meta).status({ protocol: "hangar/1", envId }));
      return { ...inner, envId, owner: meta.owner, specHash: meta.specHash, labels: meta.labels, runtimes: meta.runtimes, placement: meta.placement, createdAt: meta.createdAt };
    } catch (error) {
      if (error instanceof HangarError && error.code === "not_found") return failed(meta, "node_lost", "the environment's container is not on its instance");
      if (error instanceof HangarError && error.code === "backend_unavailable") return { ...statusBase(meta), state: "bootstrapping", phase: "agent" };
      throw error;
    }
  };

  /** The address the broker and the gateway dial. */
  const addressOf = (instance: Instance) => (config.address === "public" ? (instance.publicIp ?? instance.privateIp) : instance.privateIp);

  /**
   * The reaper (next.md section 9: deletion never leaks): every instance, volume and fork snapshot tagged as this
   * provider's whose environment is gone (no definition, or deleted) is removed; a kept volume stays. Runs after
   * each delete and, at most every ten minutes, from list.
   */
  const reap = async (): Promise<number> => {
    lastReap = now();
    let removed = 0;
    const metas = new Map<string, EnvMeta>();
    for (const { value } of await api.parametersByPath(`/hangar/${config.namePrefix}/env/`)) {
      try {
        const meta = JSON.parse(value) as EnvMeta;
        metas.set(meta.envId, meta);
      } catch {
        // Not ours to read: left alone.
      }
    }
    const gone = (envId: string | undefined) => {
      if (!envId || pending.has(envId)) return false;
      const meta = metas.get(envId);
      return !meta || meta.phase === "deleted";
    };
    const instances = await api.instances(ours, ["pending", "running", "stopping", "stopped"]);
    const doomed = instances.filter((i) => gone(i.tags[TAG.env])).map((i) => i.instanceId);
    await api.terminateInstances(doomed);
    removed += doomed.length;
    const hourAgo = now() - 3600_000;
    for (const volume of await api.volumes(ours)) {
      if (volume.state !== "available") continue;
      const envId = volume.tags[TAG.env];
      const meta = envId ? metas.get(envId) : undefined;
      const kept = meta?.phase === "deleted" && meta.kept && meta.volumeId === volume.volumeId;
      // A live environment's other volume (an old one after a restore, one of a create that failed) once it is an hour old.
      const stray = meta && meta.phase !== "deleted" && meta.volumeId !== volume.volumeId && !pending.has(envId!) && Date.parse(meta.createdAt) < hourAgo;
      if (!kept && (gone(envId) || stray)) {
        await api.deleteVolume(volume.volumeId);
        removed++;
      }
    }
    for (const snapshot of await api.snapshots({ ...ours, [TAG.temp]: "true" })) {
      if (snapshot.state !== "pending" && !pending.has(snapshot.tags[TAG.env] ?? "")) {
        await api.deleteSnapshot(snapshot.snapshotId);
        removed++;
      }
    }
    // Definitions of deleted environments whose resources are all gone.
    const left = new Set([...(await api.volumes(ours)).map((v) => v.tags[TAG.env]), ...(await api.instances(ours, ["pending", "running", "stopping", "stopped", "shutting-down"])).map((i) => i.tags[TAG.env])]);
    for (const meta of metas.values()) {
      if (meta.phase === "deleted" && !meta.kept && !left.has(meta.envId)) await api.deleteParameter(metaName(config.namePrefix, meta.envId));
    }
    return removed;
  };
  const reapSoon = () => void reap().catch((error: unknown) => logger.warn("The reaper pass failed; the next one retries", { error: HangarError.wrap(error).message }));

  /** Resolve a fork's source to a snapshot: one the broker named, or a new one of the source environment's volume. */
  const forkSource = async (source: NonNullable<ParsedRequest<"create">["source"]>, envId: string, owner: string, spec: Spec): Promise<{ snapshotId: string; temp: boolean; az?: string }> => {
    if (source.method !== "volume-snapshot") throw new HangarError("unsupported", `the ${name} provider forks by volume-snapshot only`);
    if (source.handle) {
      const snapshot = await api.snapshot(source.handle);
      if (!snapshot || snapshot.tags[TAG.provider] !== config.namePrefix) throw new HangarError("not_found", "the snapshot to fork from is not this provider's");
      if (snapshot.state !== "completed") throw new HangarError("conflict", "the snapshot to fork from is not finished yet");
      return { snapshotId: snapshot.snapshotId, temp: false };
    }
    const from = await getMeta(source.envId!);
    if (!from?.volumeId || from.phase === "deleted") throw new HangarError("not_found", `environment ${source.envId} not found`);
    const snapshot = await api.createSnapshot(from.volumeId, { ...tagsFor({ envId, owner, template: templateTag(spec) }), [TAG.temp]: "true" });
    await until(
      "the fork's snapshot finishing",
      async () => {
        const now = await api.snapshot(snapshot.snapshotId);
        if (now?.state === "error") throw fault("disk_unavailable", "the fork's snapshot failed", { retryable: true });
        return now?.state === "completed" ? true : undefined;
      },
      60 * 60_000,
    );
    return { snapshotId: snapshot.snapshotId, temp: true };
  };

  const ownSnapshot = async (handle: string) => {
    const snapshot = await api.snapshot(handle);
    if (!snapshot || snapshot.tags[TAG.provider] !== config.namePrefix || snapshot.tags[TAG.managed] !== "true") return undefined;
    return snapshot;
  };

  const provider = defineProvider(name, {
    capabilities,

    create: async (request) => {
      const { requestId, owner, spec } = request;
      refuseSharedVolume(spec, name);
      if (request.envId !== undefined && !envIdAdoptable(ENV_IDS, request.envId)) throw new HangarError("invalid_spec", `envId ${request.envId} is not one this provider takes`, { path: "envId" });
      const envId = request.envId ?? `env-${createHash("sha256").update(`${owner}\0${requestId}`).digest("hex").slice(0, 12)}`;
      const inFlight = pending.get(envId);
      if (inFlight && !inFlight.cancelled) return { envId, state: (await statusOf(envId)).state };
      const existing = await getMeta(envId);
      if (existing && existing.phase !== "deleted") {
        if (existing.requestId === requestId && existing.owner === owner) return { envId, state: (await statusOf(envId)).state };
        throw new HangarError("conflict", `environment ${envId} still exists`);
      }
      const offered = await capabilities();
      refuseUnmet(spec, offered);
      const missing = declared(spec).filter((secret) => !Object.hasOwn(request.secrets, secret));
      if (missing.length) throw new HangarError("invalid_spec", `secrets declared by the spec were not provided: ${missing.join(", ")}`, { path: "secrets" });
      const hangar = (spec.customizations?.hangar ?? {}) as { arch?: "amd64" | "arm64"; capacity?: Capacity };
      const arch = hangar.arch ?? "amd64";
      const type = instanceType(spec, arch);
      const placement = placementFor(spec, offered);
      // A volume kept by a delete with keepDisk comes back with its envId (a move back, an archive restored).
      const keptVolume = existing?.kept && existing.volumeId && !request.source ? await api.volume(existing.volumeId) : undefined;
      const kept = keptVolume?.state === "available" ? keptVolume : undefined;
      const zones = kept ? [{ az: kept.az }] : await zonesFor(type);
      if (!zones.length) throw fault("insufficient_resources", `${type} is not offered in any zone this provider launches into`, { retryable: false });
      const source = request.source ? await forkSource(request.source, envId, owner, spec) : undefined;
      const createdAt = new Date(now()).toISOString();
      const meta: EnvMeta = {
        v: 1,
        envId,
        owner,
        requestId,
        specHash: request.specHash,
        labels: request.labels,
        runtimes: request.runtimes,
        createdAt,
        placement: { ...placement, arch },
        capacity: hangar.capacity ?? config.capacity,
        arch,
        template: templateTag(spec),
        instanceType: type,
        az: zones[0]!.az,
        sizeGb: kept?.sizeGb ?? diskGbOf(spec),
        ...(kept ? { volumeId: kept.volumeId } : {}),
        hibernation: false,
        launches: existing?.launches ?? 0,
        phase: "creating",
      };
      await putMeta(meta);
      // What it made stays until a delete (or the reaper, once deleted): status says why it failed.
      track(envId, { ...statusBase(meta), state: "provisioning", phase: "volume" }, (entry) => provision(entry, meta, request, source, kept), remember(meta));
      return { envId, state: "provisioning" as const };
    },

    resume: async (request) => {
      const { envId } = request;
      if (pending.has(envId)) throw new HangarError("conflict", `environment ${envId} is busy (provisioning, pausing or resuming)`);
      const meta = await getMeta(envId);
      if (!meta || meta.phase === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
      if (!meta.volumeId) throw new HangarError("conflict", `environment ${envId} never finished its create; delete it and create it again`);
      const [instance] = await liveInstances(envId);
      if (instance?.state === "running") {
        const docker = dockerOn(instance.instanceId, meta);
        const inner = await Promise.resolve(docker.status({ protocol: "hangar/1", envId })).catch(() => undefined);
        if (inner && inner.state !== "paused") return { state: inner.state };
        track(envId, { ...statusBase(meta), state: "bootstrapping" }, async (entry) => {
          const root = await ready(meta, instance.instanceId, (p) => (entry.status.phase = p));
          await dockerOn(instance.instanceId, meta, root).resume(request);
          meta.phase = "created";
          delete meta.pause;
          await putMeta(meta);
        }, remember(meta));
        return { state: "bootstrapping" as const };
      }
      if (instance && instance.state !== "stopped") throw new HangarError("conflict", `environment ${envId} is ${instance.state === "pending" ? "starting" : "stopping"}; try again shortly`);
      delete meta.failure;
      track(envId, { ...statusBase(meta), state: "provisioning", phase: instance ? "instance" : "volume" }, async (entry) => {
        if (!instance) return replace(entry, meta, request);
        await api.startInstance(instance.instanceId);
        await waitRunning(envId, instance.instanceId);
        const root = await ready(meta, instance.instanceId, (p) => (entry.status.phase = p));
        entry.status.phase = "container";
        await dockerOn(instance.instanceId, meta, root).resume(request);
        meta.phase = "created";
        delete meta.pause;
        await putMeta(meta);
      }, remember(meta));
      return { state: "provisioning" as const };
    },

    pause: async ({ envId, level }) => {
      const descriptor = pauseLevel(level, AWS_PAUSE, name);
      if (pending.has(envId)) throw new HangarError("conflict", `environment ${envId} is busy (provisioning, pausing or resuming)`);
      const meta = await getMeta(envId);
      if (!meta || meta.phase === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
      const [instance] = await liveInstances(envId);
      const hibernate = descriptor.level === "suspend";
      if (hibernate && instance && (instance.spot || !instance.hibernation)) {
        throw new HangarError("unsupported_field", instance.spot ? "a spot environment cannot hibernate; stop it instead" : `this environment's instance (${instance.instanceType}) was not launched with hibernation; stop it instead`, { path: "level" });
      }
      if (!instance || instance.state === "stopped") {
        // Nothing runs (a stopped instance, or none after an interruption): it is paused as it is.
        meta.phase = "paused";
        meta.pause ??= { level: "stop" };
        delete meta.failure;
        await putMeta(meta);
        return { state: "paused" as const };
      }
      if (instance.state !== "running") throw new HangarError("conflict", `environment ${envId} is ${instance.state === "pending" ? "starting" : "stopping"}; try again shortly`);
      track(envId, { ...statusBase(meta), state: "pausing" }, async () => {
        if (!hibernate) {
          // The container stops first, so the environment's own shutdown (a snapshot, a flush) runs.
          await Promise.resolve(dockerOn(instance.instanceId, meta).pause({ protocol: "hangar/1", envId })).catch((error: unknown) => logger.warn("Stopping the container failed; stopping the instance anyway", { env_id: envId, error: HangarError.wrap(error).message }));
        }
        meta.phase = "paused";
        meta.pause = { level: hibernate ? "suspend" : "stop" };
        await putMeta(meta);
        if (instance.spot) await api.terminateInstances([instance.instanceId]);
        else await api.stopInstance(instance.instanceId, hibernate);
        await until(
          "the instance stopping",
          async () => {
            const now = await instanceById(envId, instance.instanceId);
            return !now || now.state === "stopped" || now.state === "terminated" ? true : undefined;
          },
          15 * 60_000,
        );
      }, remember(meta));
      return { state: "pausing" as const };
    },

    delete: async ({ envId, keepDisk }) => {
      if (!envIdAdoptable(ENV_IDS, envId)) return { state: "deleted" as const };
      const inFlight = pending.get(envId);
      if (inFlight) inFlight.cancelled = true;
      const meta = await getMeta(envId);
      const instances = await liveInstances(envId);
      if (meta && meta.phase !== "deleted") {
        meta.phase = "deleted";
        meta.kept = !!keepDisk && !!meta.volumeId;
        await putMeta(meta);
      }
      await api.terminateInstances(instances.map((i) => i.instanceId));
      // The volume detaches as the instance ends; deleting it waits for that, in the background. The reaper
      // finishes whatever this does not (a broker restart in between).
      void (async () => {
        if (inFlight) await until("the create stopping", async () => (pending.get(envId) === inFlight ? undefined : true), 15 * 60_000).catch(() => undefined);
        const volumeId = meta?.volumeId;
        if (volumeId && !keepDisk) {
          await waitVolume(volumeId, ["available"], config.detachTimeoutMs).catch(() => undefined);
          const current = await getMeta(envId);
          // A create that took the envId again owns what it has now; only this delete's volume goes.
          if (!current || current.phase === "deleted" || current.volumeId !== volumeId) await api.deleteVolume(volumeId);
        }
        await reap();
      })().catch((error: unknown) => logger.warn("Finishing a delete failed; the reaper retries", { env_id: envId, error: HangarError.wrap(error).message }));
      return { state: "deleted" as const };
    },

    status: async ({ envId }) => statusOf(envId),

    connect: async ({ envId }) => {
      const meta = await getMeta(envId);
      if (!meta || meta.phase === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
      const [instance] = await liveInstances(envId);
      if (!instance || instance.state !== "running") throw new HangarError("conflict", `environment ${envId} is not running`);
      const address = addressOf(instance);
      if (!address) throw new HangarError("backend_unavailable", "the instance has no address the broker can reach");
      const host = address.includes(":") ? `[${address}]` : address;
      const { endpoints } = await dockerOn(instance.instanceId, meta).connect({ protocol: "hangar/1", envId });
      return {
        endpoints: endpoints.map((endpoint) => {
          if (endpoint.kind !== "ws") return endpoint;
          const url = new URL(endpoint.url);
          const port = url.port;
          url.hostname = host;
          const direct = endpoint.runtime === CONTROL_RUNTIME && config.directNetwork && instance.privateIp ? { direct: [`ws://${instance.privateIp}:${port}/`] } : {};
          const { direct: _bridge, ...rest } = endpoint;
          return { ...rest, url: url.toString().replace(/\/$/, ""), ...direct };
        }),
      };
    },

    list: async ({ owner, labels }) => {
      if (now() - lastReap > 10 * 60_000) reapSoon();
      const metas = (await api.parametersByPath(`/hangar/${config.namePrefix}/env/`))
        .map(({ value }) => {
          try {
            return JSON.parse(value) as EnvMeta;
          } catch {
            return undefined;
          }
        })
        .filter((meta): meta is EnvMeta => !!meta && meta.phase !== "deleted")
        .filter((meta) => !owner || meta.owner === owner)
        .filter((meta) => Object.entries(labels ?? {}).every(([k, v]) => meta.labels[k] === v));
      const items: Status[] = [];
      for (let i = 0; i < metas.length; i += 4) {
        const batch = await Promise.all(metas.slice(i, i + 4).map((meta) => statusOf(meta.envId).catch(() => undefined)));
        items.push(...batch.filter((s): s is Status => !!s));
      }
      return { items };
    },

    probe: async ({ scope }) => {
      const results: ProbeResult["results"] = {};
      const denied = (error: unknown, what: string) => (isAwsError(error) && /AccessDenied|UnauthorizedOperation/.test(error.code) ? `the role may not ${what}` : `AWS could not say (${isAwsError(error) ? error.code : "unreachable"})`);
      const az = scope.zone;
      try {
        const offered = await api.offeredTypes(TYPES, az);
        const byArch = (arch: string) => offered.filter((o) => AWS_SKUS.find((s) => s.name === o.type)?.arch === arch).map((o) => o.type);
        const amd = [...new Set(byArch("amd64"))];
        const arm = [...new Set(byArch("arm64"))];
        results["instance-types"] = { available: amd.length + arm.length > 0, reason: `${az ?? config.region} offers ${amd.length} of Hangar's amd64 sizes and ${arm.length} arm64 sizes`, amd64: amd, arm64: arm };
      } catch (error) {
        results["instance-types"] = { available: false, reason: denied(error, "describe instance type offerings") };
      }
      try {
        const types = await api.hibernationTypes(TYPES);
        results["pause.suspend"] = { available: types.size > 0, reason: types.size ? `hibernation works on ${types.size} of Hangar's sizes, on demand only` : "none of Hangar's sizes supports hibernation here" };
      } catch (error) {
        results["pause.suspend"] = { available: false, reason: denied(error, "describe instance types") };
      }
      try {
        const prices = await api.spotPrices(["t3.medium", "c7g.large"], new Date(now() - 24 * 3600_000));
        results["capacity.spot"] = { available: prices.length > 0, reason: prices.length ? "spot prices are published for this region" : "no spot prices in the last day" };
      } catch (error) {
        results["capacity.spot"] = { available: false, reason: denied(error, "read spot price history") };
      }
      for (const [key, code] of Object.entries(QUOTAS)) {
        try {
          const value = await api.quota(code);
          results[key] = { available: (value ?? 0) >= 2, reason: value === undefined ? "the quota could not be read" : `the account may run ${value} vCPUs`, vcpus: value };
        } catch (error) {
          results[key] = { available: false, reason: denied(error, "read service quotas") };
        }
      }
      results["snapshots.disk"] = { available: true, reason: "EBS snapshots of the data volume" };
      results["fork.volume-snapshot"] = { available: true, reason: "a new volume from an EBS snapshot, in the same region" };
      return { checkedAt: new Date(now()).toISOString(), scope: { region: config.region, ...(az ? { zone: az } : {}) }, results };
    },

    estimate: async ({ spec, sources }) => {
      // Priced where it runs: this provider's region, whatever portable name the spec used for it.
      const hangar = spec.customizations?.hangar as Record<string, unknown> | undefined;
      const { region: _region, ...rest } = hangar ?? {};
      const priced = hangar ? { ...spec, customizations: { ...spec.customizations, hangar: rest as never } } : spec;
      return cloudEstimate({ cloud: "aws", spec: priced, region: config.region, sources, live, levels: AWS_PAUSE, defaults: defaults(), now });
    },

    snapshotCreate: async ({ envId, snapshotId }) => {
      const meta = await getMeta(envId);
      if (!meta?.volumeId || meta.phase === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
      const snapshot = await api.createSnapshot(meta.volumeId, { ...tagsFor(meta), [TAG.snapshot]: snapshotId });
      return { handle: snapshot.snapshotId, state: "pending" as const };
    },
    snapshotStatus: async ({ handle }) => {
      const snapshot = await ownSnapshot(handle);
      if (!snapshot) throw new HangarError("not_found", "no such snapshot");
      if (snapshot.state === "completed") return { state: "ready" as const, size: snapshot.sizeGb * GB };
      if (snapshot.state === "error") return { state: "failed" as const, reason: snapshot.message ?? "EBS could not take the snapshot" };
      return { state: "pending" as const };
    },
    snapshotDelete: async ({ handle }) => {
      if (await ownSnapshot(handle)) await api.deleteSnapshot(handle);
      return { state: "deleted" as const };
    },
    snapshotRestore: async ({ envId, handle }) => {
      const meta = await getMeta(envId);
      if (!meta?.volumeId || meta.phase === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
      const snapshot = await ownSnapshot(handle);
      if (!snapshot || snapshot.state !== "completed") throw new HangarError("not_found", "no finished snapshot by that handle");
      if (pending.has(envId)) throw new HangarError("conflict", `environment ${envId} is busy`);
      const [instance] = await liveInstances(envId);
      if (instance && instance.state !== "stopped") throw new HangarError("conflict", `pause environment ${envId} before restoring its disk`);
      if (meta.pause?.level === "suspend") throw new HangarError("conflict", "a hibernated environment's memory belongs to its disk as it is: resume it, then stop it, before restoring");
      const old = meta.volumeId;
      const created = await api.createVolume({ az: meta.az, sizeGb: Math.max(meta.sizeGb, snapshot.sizeGb), snapshotId: snapshot.snapshotId, tags: tagsFor(meta), clientToken: `${envId}-restore-${handle}`.slice(0, 64) });
      await waitVolume(created.volumeId, ["available"], 10 * 60_000);
      if (instance) {
        await api.detachVolume(old);
        await waitVolume(old, ["available"], config.detachTimeoutMs);
        meta.volumeId = created.volumeId;
        await attach(meta, instance.instanceId);
      }
      meta.volumeId = created.volumeId;
      await putMeta(meta);
      await api.deleteVolume(old).catch(() => undefined);
      return { state: "paused" as const };
    },
  });
  /** Resolves once no operation is in flight: a one-verb process (the CLI transport) waits for it before exiting. */
  const settled = async () => {
    while (pending.size) await sleep(Math.min(config.pollMs, 1000));
  };
  return Object.assign(provider, { reap, api, settled });
}
