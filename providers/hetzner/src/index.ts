import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Transport } from "@hangar/aws";
import { parseSize, placementFor } from "@hangar/core";
import { bundledSheet, cloudEstimate, type LivePricing, type PriceSheet, pickSku, sizeOf, type Sku } from "@hangar/pricing";
import {
  type Capabilities,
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
import { privateDir, stateDirPath, writePrivateFile } from "@hangar/vm";
import { type HcloudApi, hcloudApi, hcloudClient, type HcloudServer, type HcloudSshKey, type HcloudVolume, type FirewallRule, isHcloudError } from "./api.ts";
import { type HetznerConfig, type HetznerConfigInput, locationsFor, locationsOf, offeredRegions, parseConfig, PORTABLE_LOCATIONS, ZONE_LOCATIONS } from "./config.ts";
import { decodeDoc, encodeDoc, enrollNonce, envSshKey, LABEL_VALUE, natSshKey, opaque } from "./keys.ts";
import { archOf, hetznerLivePricing } from "./pricing.ts";
import { natUserData, userData } from "./scripts.ts";
import { type ServerTarget, sshRunners } from "./ssh-runner.ts";

export * from "./api.ts";
export * from "./bucket.ts";
export * from "./config.ts";
export * from "./connection.ts";
export * from "./keys.ts";
export * from "./pricing.ts";
export * from "./scripts.ts";
export * from "./ssh-runner.ts";

/**
 * The Hetzner Cloud provider (next.md section 9, "Hetzner"): one server per environment, running the bundle in
 * rootless Podman, driven by the docker provider over SSH (ssh-runner.ts), with the environment's disk on its own
 * Hetzner Volume that outlives the server. Every server, Volume and SSH key it makes is labelled when it is made
 * (hangar-managed, hangar-env, hangar-owner as a keyed hash, hangar-template, hangar-provider), and carries its
 * own name prefix, so two providers in one project leave each other alone.
 *
 * Where the definition lives: Hetzner has no parameter store, so each environment's definition (owner, labels,
 * where it runs, its pinned host key; never a secret) is kept in the labels of an SSH key resource made for its
 * create request, the environment's own login key. A delete is final: it renames that key (`…-deleted`, or
 * `…-kept` for a kept disk) before anything else, and every writer reads the name before and after each write, so
 * work still running for the request (in any process) stops and never brings it back.
 */

export const LABEL = {
  managed: "hangar-managed",
  env: "hangar-env",
  owner: "hangar-owner",
  template: "hangar-template",
  /** The provider's name prefix, so two providers in one project leave each other's resources alone. */
  provider: "hangar-provider",
  /**
   * A hash of the create request a resource was made for: one made for an earlier request of the same envId (a
   * create a delete stopped, in a process that died) is not this environment's, however it is labelled.
   */
  made: "hangar-made-for",
  /** What a resource is to the provider: `definition`, `env`, `nat`, `nat-key`, `firewall`, `network`. */
  role: "hangar-role",
  /** On the NAT server: since when no environment needed it. */
  idle: "hangar-idle-since",
} as const;

export const HETZNER_PAUSE: PauseDescriptor[] = [
  {
    level: "park",
    default: true,
    label: "Park",
    billing: "storage",
    survives: "disk",
    resumeSeconds: { typical: 90 },
    notes: [
      { severity: "info", text: "The server is deleted and only the data Volume stays, billed as storage. Its public IPv4 address is released too; resume makes a new server on the same Volume, with a new address." },
    ],
  },
  {
    level: "stop",
    label: "Power off",
    billing: "compute",
    survives: "disk",
    resumeSeconds: { typical: 30 },
    notes: [{ severity: "warning", text: "Hetzner bills a powered-off server in full, as if it ran, and its IPv4 address too. Park instead to pay only for the disk." }],
  },
];

const ENV_IDS = { hosted: true, maxLength: 57 } as const;
/** How often work in flight says it is alive in its definition, and how long that is believed by other processes. */
const BEAT_MS = 60_000;
const BUSY_MS = 3 * BEAT_MS;
/** How long a delete's tombstone outlives it: longer than any operation that could still be writing. */
const TOMBSTONE_MS = 6 * 3600_000;
/** Errors Hetzner answers when a type has no capacity in a location right now. */
const NO_CAPACITY = ["resource_unavailable", "placement_error"];

const fault = (problem: ProblemCode, message: string, options: { retryable?: boolean } = {}) =>
  new HangarError(problem === "quota_exceeded" ? "quota_exceeded" : "backend_unavailable", message, { retryable: options.retryable ?? PROBLEM_RETRYABLE[problem], cause: { problem } });
const problemOf = (error: HangarError): ProblemCode =>
  (error.cause as { problem?: ProblemCode } | undefined)?.problem ?? (error.code === "quota_exceeded" ? "quota_exceeded" : error.code === "backend_unavailable" ? "backend_unavailable" : "unknown");

/** An environment's definition, in its SSH key's labels: no secrets, and nothing it does not need to answer status. */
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
  arch: "amd64" | "arm64";
  /** The hangar-template label's value (an opaque id for a user's template). */
  template: string;
  serverType: string;
  location: string;
  /** The locations (with a type each) still to try when one has no capacity, before the Volume holds data. */
  sizeGb: number;
  volumeId?: number;
  /** The server it runs on now, and that server's pinned host key. */
  server?: { id: number; name: string; hostKey?: string };
  /** How many servers it has made: each one's name. */
  launches: number;
  phase: "creating" | "created" | "paused" | "deleted";
  pause?: { level: "park" | "stop" };
  /** Deleted with keepDisk: the Volume stays, and a create with this envId takes it again. */
  kept?: boolean;
  deletedAt?: string;
  failure?: { code: ProblemCode; message: string; at: string };
  busy?: { verb: Busy; phase?: string | undefined; at: string };
}

type Busy = "create" | "resume" | "pause";

/** The definition on the environment's own Volume, for a replacement server: also no secrets. */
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
  /** What this operation made, so a delete that lands meanwhile, or its failure, removes it. */
  made: { servers: number[]; volumes: number[] };
}

/** A definition as read: its SSH key, and whether a delete renamed it. */
interface Def {
  key: HcloudSshKey;
  meta: EnvMeta;
  dead?: "deleted" | "kept";
}

export interface HetznerProviderOptions {
  name?: string;
  logger?: Logger;
  /** The project's API token (read and write). */
  token: string;
  /** The transport for every hcloud call: the broker's goes through its outbound guard. */
  transport?: Transport;
  /**
   * Keys the owner and template labels (HMAC-SHA-256), and derives each environment's SSH key and each server's
   * enrollment nonce. Required: an unkeyed hash of a user id is guessed offline by anyone who can list servers.
   */
  key?: string | Buffer;
  /** Live prices; default Hetzner's pricing API. `false`: bundled prices only. */
  livePricing?: LivePricing | false;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type HetznerProvider = Provider & { reap(): Promise<number>; settled(): Promise<void>; api: HcloudApi; config: HetznerConfig };

export function hetznerProvider(configInput: HetznerConfigInput, options: HetznerProviderOptions): HetznerProvider {
  const config = parseConfig(configInput);
  if (!options.key || options.key.length < 16) throw new HangarError("invalid_spec", "the Hetzner provider needs a key of at least 16 characters (HANGAR_HETZNER_KEY): it keys the owner labels and derives the SSH keys", { path: "key" });
  const secret = options.key;
  const name = options.name ?? "hetzner";
  const prefix = config.namePrefix;
  const logger = options.logger ?? createLogger({ service: `hangar-provider-${name}` });
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const api = hcloudApi(hcloudClient({ token: options.token, endpoint: config.endpoint, now, sleep, ...(options.transport ? { transport: options.transport } : {}) }));
  const live = options.livePricing === false ? undefined : (options.livePricing ?? hetznerLivePricing({ api, now }));
  // Derived private keys and pinned host keys live here: this user's own state directory by default, never a shared
  // temp dir, and only one this user owns and no one else can enter (privateDir).
  const stateDir = privateDir(config.stateDir ?? stateDirPath(process.env, `hz-${createHash("sha256").update(`${prefix}\0${config.endpoint}`).digest("hex").slice(0, 8)}`));
  const ssh = sshRunners({ stateDir, sshBin: config.sshBin, timeoutMs: config.commandTimeoutMs });
  const locations = locationsOf(config);
  const pending = new Map<string, Pending>();
  let lastReap = 0;

  const iso = () => new Date(now()).toISOString();
  /** The made-for label of a request (LABEL.made), also its resources' names: `<prefix>-<made>`. */
  const madeFor = (meta: Pick<EnvMeta, "envId" | "requestId">) => createHash("sha256").update(`${meta.envId}\0${meta.requestId}\0made`).digest("hex").slice(0, 16);
  const madeElsewhere = (labels: Record<string, string>, meta: Pick<EnvMeta, "envId" | "requestId">) => !!labels[LABEL.made] && labels[LABEL.made] !== madeFor(meta);
  /** An operator's shared template keeps its name where it is a valid label value; a user's (owner/name) is a keyed hash. */
  const templateLabel = (spec: Spec) => {
    const ref = (spec.customizations?.hangar as { template?: unknown } | undefined)?.template;
    if (typeof ref !== "string" || !ref) return "none";
    return !ref.includes("/") && LABEL_VALUE.test(ref) ? ref : opaque(secret, "t", ref);
  };
  const ours = { [LABEL.managed]: "true", [LABEL.provider]: prefix };
  const labelsFor = (meta: Pick<EnvMeta, "envId" | "owner" | "template" | "requestId">, role: string) => ({
    ...ours,
    [LABEL.env]: meta.envId,
    [LABEL.owner]: opaque(secret, "o", meta.owner),
    [LABEL.template]: meta.template,
    [LABEL.made]: madeFor(meta),
    [LABEL.role]: role,
  });
  const defName = (meta: Pick<EnvMeta, "envId" | "requestId">) => `${prefix}-${madeFor(meta)}`;
  const deadOf = (key: Pick<HcloudSshKey, "name">): Def["dead"] => (key.name.endsWith("-deleted") ? "deleted" : key.name.endsWith("-kept") ? "kept" : undefined);
  const keyFile = (meta: Pick<EnvMeta, "envId" | "requestId">) => {
    const file = join(stateDir, `${madeFor(meta)}.key`);
    writePrivateFile(file, envSshKey(secret, prefix, meta.envId, meta.requestId).privateKey);
    return file;
  };

  // ---- shared lists: read once per listCacheMs or longer, however many statuses are asked ----
  /**
   * How long a list is shared. Hetzner allows 3600 calls an hour, and a list costs a call per 50 items, so a list
   * of many pages is shared longer (listCacheMs for each 2.5 pages: two such lists then use at most about half
   * the budget), and four times longer again while the budget is below a quarter.
   */
  const shareMs = (pages: number) => {
    const { rate } = api.client;
    return config.listCacheMs * Math.max(1, pages * 0.4) * (rate.remaining < rate.limit / 4 ? 4 : 1);
  };
  const cached = <T>(load: () => Promise<{ value: T; items: number }>) => {
    let held: { at: number; value: Promise<T>; pages: number; stale: boolean } | undefined;
    return {
      get: () => {
        if (!held || now() - held.at >= (held.stale ? config.listCacheMs : shareMs(held.pages))) {
          const loading = load();
          const entry = { at: now(), value: loading.then((l) => l.value), pages: 1, stale: false };
          held = entry;
          loading.then(
            (l) => (entry.pages = Math.max(1, Math.ceil(l.items / 50))),
            () => held === entry && (held = undefined),
          );
        }
        return held.value;
      },
      /**
       * After a change of this process's own: read again once listCacheMs has passed since the last read (changes
       * follow operations, each costing more calls than the read).
       */
      drop: () => held && (held.stale = true),
      /** Applies a change this process made to the list held, so status sees it without a read. */
      patch: (change: (value: T) => T) => held && (held.value = held.value.then(change)),
    };
  };
  const toDef = (key: HcloudSshKey): Def | undefined => {
    const meta = decodeDoc<EnvMeta>(key.labels, secret, prefix);
    if (!meta || meta.v !== 1 || key.labels[LABEL.made] !== madeFor(meta)) return undefined;
    const dead = deadOf(key);
    return { key, meta: dead && meta.phase !== "deleted" ? { ...meta, phase: "deleted", kept: dead === "kept" && !!meta.volumeId } : meta, ...(dead ? { dead } : {}) };
  };
  const allDefs = cached(async () => {
    const keys = await api.sshKeys({ ...ours, [LABEL.role]: "definition" });
    return { value: keys.map(toDef).filter((d): d is Def => !!d), items: keys.length };
  });
  const allServers = cached(async () => {
    const servers = await api.servers(ours);
    return { value: servers, items: servers.length };
  });
  /** The definition this process just wrote, in the list held (a heartbeat's write needs no new read). */
  const patchDef = (key: HcloudSshKey) => {
    const def = toDef(key);
    allDefs.patch((defs) => [...defs.filter((d) => d.key.id !== key.id), ...(def ? [def] : [])]);
  };
  const dropCaches = () => {
    allDefs.drop();
    allServers.drop();
  };

  // ---- the definition ----
  /** Every definition of an envId, fresh: the live one (at most one) and those deletes renamed. */
  const defsOf = async (envId: string) => (await api.sshKeys({ ...ours, [LABEL.role]: "definition", [LABEL.env]: envId })).map(toDef).filter((d): d is Def => !!d);
  const liveOf = (defs: Def[]) => defs.filter((d) => !d.dead).sort((a, b) => a.key.created.localeCompare(b.key.created) || a.key.id - b.key.id)[0];
  const notFound = (envId: string) => new HangarError("not_found", `environment ${envId} not found`);
  const deletedError = () => new HangarError("conflict", "the environment was deleted while this ran", { cause: { deleted: true } });
  const isDeleted = (error: unknown) => error instanceof HangarError && (error.cause as { deleted?: boolean } | undefined)?.deleted === true;
  const busyRecent = (meta: EnvMeta) => !!meta.busy && now() - Date.parse(meta.busy.at) < BUSY_MS;
  /** The definition's key id, per request. */
  const keyIds = new Map<string, number>();
  const keyIdOf = async (meta: EnvMeta): Promise<number> => {
    const held = keyIds.get(madeFor(meta));
    if (held) return held;
    const key = (await defsOf(meta.envId)).find((d) => d.meta.requestId === meta.requestId)?.key;
    if (!key) throw deletedError();
    keyIds.set(madeFor(meta), key.id);
    return key.id;
  };
  const defLabels = (meta: EnvMeta) => ({ ...labelsFor(meta, "definition"), ...encodeDoc(meta, secret, prefix) });
  /** Whether the request was deleted: its key renamed, or gone. */
  const tombstoned = async (meta: EnvMeta) => {
    const key = await api.sshKey(await keyIdOf(meta).catch(() => -1)).catch((error: unknown) => {
      if (error instanceof HangarError) throw error;
      return undefined;
    });
    return !key || !!deadOf(key);
  };
  const writes = new Map<string, Promise<void>>();
  /**
   * Writes a live environment's definition, never over a delete (next.md section 9: a delete is final). It reads
   * the key's name first and refuses when the request was deleted; since a delete in another process can rename it
   * between that read and the write, it reads the name again after, and if the delete came, writes the definition
   * back as deleted. Writes for one environment go one at a time.
   */
  const save = (meta: EnvMeta): Promise<void> => {
    const write = (writes.get(meta.envId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const id = await keyIdOf(meta);
        const before = await api.sshKey(id);
        if (!before || deadOf(before) || decodeDoc<EnvMeta>(before.labels, secret, prefix)?.requestId !== meta.requestId) throw deletedError();
        if (meta.busy) meta.busy.at = iso();
        await api.updateSshKey(id, { labels: defLabels(meta) });
        const after = await api.sshKey(id);
        if (!after || deadOf(after)) {
          const { busy: _busy, ...rest } = meta;
          if (after) await api.updateSshKey(id, { labels: defLabels({ ...rest, phase: "deleted", kept: deadOf(after) === "kept" && !!meta.volumeId, deletedAt: iso() }) }).catch(() => undefined);
          throw deletedError();
        }
        patchDef(after);
      });
    writes.set(meta.envId, write);
    void write.finally(() => writes.get(meta.envId) === write && writes.delete(meta.envId)).catch(() => undefined);
    return write;
  };
  const refuseBusy = (meta: EnvMeta) => {
    if (pending.has(meta.envId) || busyRecent(meta)) throw new HangarError("conflict", `environment ${meta.envId} is busy (${meta.busy?.verb ?? "provisioning, pausing or resuming"}); try again shortly`, { retryable: true });
  };
  /** The definition of an environment that exists, fresh: what every verb but create starts from. */
  const liveMeta = async (envId: string): Promise<EnvMeta> => {
    const def = liveOf(await defsOf(envId));
    if (!def || def.meta.phase === "deleted") throw notFound(envId);
    keyIds.set(madeFor(def.meta), def.key.id);
    return def.meta;
  };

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
  const waitAction = (id: number, timeoutMs = 10 * 60_000, cancelled?: () => boolean) =>
    until(
      "Hetzner's action",
      async () => {
        const action = await api.action(id);
        if (action.status === "error") throw fault("backend_unavailable", `Hetzner's ${action.command} action failed (${/^[a-z_]{1,64}$/.test(action.error?.code ?? "") ? action.error!.code : "error"})`, { retryable: true });
        return action.status === "success" ? true : undefined;
      },
      timeoutMs,
      cancelled,
    );
  const waitVolume = (volumeId: number, ready: (v: HcloudVolume) => boolean, timeoutMs: number, cancelled?: () => boolean) =>
    until(
      "the Volume becoming ready",
      async () => {
        const volume = await api.volume(volumeId);
        if (!volume) throw new HangarError("not_found", "the environment's Volume is gone");
        return ready(volume) ? volume : undefined;
      },
      timeoutMs,
      cancelled,
    );
  const serversOf = async (envId: string, meta?: EnvMeta) => {
    const all = (await api.servers({ ...ours, [LABEL.env]: envId })).filter((s) => s.labels[LABEL.role] === "env");
    return meta ? all.filter((s) => !madeElsewhere(s.labels, meta)) : all;
  };

  // ---- addresses ----
  const target = (meta: EnvMeta, server: HcloudServer): ServerTarget => ({
    name: server.name,
    address: addressOf(server) ?? "",
    port: config.sshPort,
    identityFile: keyFile(meta),
    ...(meta.server?.id === server.id && meta.server.hostKey ? { hostKey: meta.server.hostKey } : {}),
  });
  /** The address the broker and the gateway dial: by address mode. An IPv6 server answers at its /64's ::1. */
  const addressOf = (server: HcloudServer): string | undefined => {
    if (config.address === "private") return server.private_net[0]?.ip;
    if (config.address === "ipv6") return server.public_net.ipv6?.ip.replace(/::\/64$/, "::1").replace(/\/\d+$/, "");
    return server.public_net.ipv4?.ip;
  };
  const dockerOn = (meta: EnvMeta, server: HcloudServer, volumeRoot?: string) =>
    dockerProvider(
      {
        bin: "hangar-docker",
        namePrefix: prefix,
        ...(config.bundleImage ? { bundleImage: config.bundleImage } : { bundleDir: config.bundleDir }),
        publishHost: config.address === "ipv6" ? "::" : "0.0.0.0",
        arch: meta.arch,
        ...(meta.placement.region ? { region: meta.placement.region } : {}),
        ...(volumeRoot ? { volumeRoot } : {}),
        zones: false,
        background: false,
        stopTimeoutSec: 20,
      },
      // The server is in the person's project, so what it prints is not relayed (as AWS's instance's is not).
      { runner: ssh.runner(target(meta, server)), name, logger, quietOutput: true },
    );
  const containerSpec = (spec: Spec): Spec => {
    const hangar = spec.customizations?.hangar as Record<string, unknown> | undefined;
    if (!hangar || !("capacity" in hangar)) return spec;
    const { capacity: _capacity, ...rest } = hangar;
    return { ...spec, customizations: { ...spec.customizations, hangar: rest as never } };
  };

  // ---- placement ----
  const directName = `hetzner-${prefix}-${config.networkZone}`;
  const capabilities = async (): Promise<Capabilities> => ({
    provider: { name, version: "0.1.0" },
    protocols: ["hangar/1"],
    supportedFields: [...REQUIRED_FIELDS, "forwardPorts"],
    connectKinds: ["ws"],
    maxResources: { cpus: 48, memory: "192gb", storage: "10240gb", gpu: false },
    persistentDisk: true,
    adoptsEnvId: true,
    envIds: ENV_IDS,
    root: true,
    pause: HETZNER_PAUSE,
    // Hetzner's Arm servers are sold in its EU locations only.
    placement: { regions: offeredRegions(locations), arch: config.networkZone === "eu-central" ? ["amd64", "arm64"] : ["amd64"], capacity: ["on-demand"] },
    snapshots: { disk: false },
    fork: { methods: [] },
    estimate: { sources: live ? ["live", "bundled"] : ["bundled"] },
    ...(config.address !== "ipv4" && config.directNetwork ? { network: { direct: [directName] } } : {}),
    zoneKinds: [],
    zoneTargets: [],
    zoneKindInfo: {},
  });
  const defaults = () => ({ cpus: 2, memory: "4gb", disk: `${config.diskGb}gb` });
  const diskGbOf = (spec: Spec) => Math.max(10, Math.ceil(spec.hostRequirements?.storage ? parseSize(spec.hostRequirements.storage) / 1e9 : config.diskGb));

  /** Which server types each location can make now (GET /datacenters, GET /server_types), read at most every ten minutes. */
  let offered: { at: number; value: Promise<Map<string, Set<string>>> } | undefined;
  const availability = () => {
    if (!offered || now() - offered.at > 10 * 60_000) {
      const value = (async () => {
        const [types, datacenters] = await Promise.all([api.serverTypes(), api.datacenters()]);
        const byId = new Map(types.map((t) => [t.id, t.name]));
        const out = new Map<string, Set<string>>();
        for (const dc of datacenters) {
          const set = out.get(dc.location.name) ?? new Set<string>();
          for (const id of dc.server_types.available) if (byId.has(id)) set.add(byId.get(id)!);
          out.set(dc.location.name, set);
        }
        return out;
      })();
      offered = { at: now(), value };
      value.catch(() => (offered = undefined));
    }
    return offered.value;
  };
  /** A location's prices: live where they can be read, else bundled. */
  const sheetFor = async (location: string): Promise<PriceSheet> => {
    if (live) {
      try {
        return await live.sheet("hetzner", location);
      } catch {
        // Bundled below.
      }
    }
    const sheet = bundledSheet("hetzner", location);
    if (!sheet) throw new HangarError("backend_unavailable", `no prices for ${location}`);
    return sheet;
  };
  /**
   * Where and on what an environment runs: for each allowed location, the cheapest of Hangar's sizes that fits and
   * that Hetzner can make there now; cheapest first, the configured order breaking ties. Empty, with why, when
   * none fits anywhere: the probe says the same before a create.
   */
  const choices = async (spec: Spec, arch: "amd64" | "arm64", allowed: readonly string[]): Promise<{ picks: { location: string; type: string; hourly: number }[]; missing: string[] }> => {
    const { size } = sizeOf(spec, defaults());
    const available = await availability();
    const picks: { location: string; type: string; hourly: number }[] = [];
    const missing: string[] = [];
    for (const location of allowed) {
      const sheet = await sheetFor(location);
      const here = available.get(location) ?? new Set<string>();
      const usable: PriceSheet = { ...sheet, compute: Object.fromEntries(Object.entries(sheet.compute).filter(([type]) => here.has(type))) };
      try {
        const sku = pickSku("hetzner", size, arch, usable);
        picks.push({ location, type: sku.name, hourly: usable.compute[sku.name]!.onDemand });
      } catch {
        missing.push(`${location} has no ${arch} size with ${size.cpus} CPUs and ${size.memoryGb} GB available now`);
      }
    }
    picks.sort((a, b) => a.hourly - b.hourly || allowed.indexOf(a.location) - allowed.indexOf(b.location));
    return { picks, missing };
  };

  // ---- the project's shared resources: firewall, Network, NAT server ----
  const firewallRules = (): FirewallRule[] => [
    { direction: "in", protocol: "tcp", port: String(config.sshPort), source_ips: config.allowFrom, description: "hangar ssh" },
    { direction: "in", protocol: "tcp", port: "32768-60999", source_ips: config.allowFrom, description: "hangar published ports" },
  ];
  /** The provider's firewall: only the broker's and the gateway's addresses reach SSH and the published ports. */
  const ensureFirewall = async (suffix = "", rules = firewallRules()): Promise<number> => {
    const fwName = `${prefix}${suffix}`;
    let firewall = await api.firewallByName(fwName);
    if (!firewall) {
      try {
        firewall = await api.createFirewall({ name: fwName, labels: { ...ours, [LABEL.role]: "firewall" }, rules });
      } catch (error) {
        if (!isHcloudError(error, "uniqueness_error")) throw error;
        firewall = await api.firewallByName(fwName);
        if (!firewall) throw error;
      }
    }
    const same = JSON.stringify(firewall.rules.map((r) => [r.direction, r.protocol, r.port ?? "", [...(r.source_ips ?? [])].sort()])) === JSON.stringify(rules.map((r) => [r.direction, r.protocol, r.port ?? "", [...(r.source_ips ?? [])].sort()]));
    if (!same) await api.setFirewallRules(firewall.id, rules);
    return firewall.id;
  };
  /** The private Network (address modes ipv6 and private), one per provider and zone. */
  const ensureNetwork = async () => {
    const netName = `${prefix}-net`;
    let network = await api.networkByName(netName);
    if (!network) {
      try {
        network = await api.createNetwork({ name: netName, ip_range: config.networkRange, labels: { ...ours, [LABEL.role]: "network" }, subnets: [{ type: "cloud", ip_range: config.networkRange, network_zone: config.networkZone }] });
      } catch (error) {
        if (!isHcloudError(error, "uniqueness_error")) throw error;
        network = await api.networkByName(netName);
        if (!network) throw error;
      }
    }
    // A Network of this name made by someone else, or with another range, is not used: the broker would dial, and
    // environments would route through, addresses the project's owner chose.
    const subnetsOk = network.subnets.every((s) => s.ip_range === config.networkRange);
    if (network.ip_range !== config.networkRange || !subnetsOk || network.labels[LABEL.managed] !== "true" || network.labels[LABEL.provider] !== prefix) {
      throw new HangarError("conflict", `the project already has a Network named ${netName} that is not this provider's (or not ${config.networkRange}); remove or rename it`);
    }
    return network;
  };
  const gatewayOf = (range: string) => range.replace(/0\.0\/16$/, "0.1");
  /**
   * The NAT server (address modes ipv6 and private): IPv4 egress for every environment of the Network, made with
   * the first environment and reaped once none has needed it for natIdleMs. The Network routes 0.0.0.0/0 to it.
   */
  const natName = `${prefix}-nat`;
  const NAT_GONE = "the NAT server went away";
  /**
   * Makes or claims the NAT server and routes the Network through it, then confirms both still hold: a reaper pass
   * in another process may have read the NAT as idle just before this claimed it (by clearing its idle label), and
   * delete it after. When it went, this makes a new one (a few tries).
   */
  const ensureNat = async (cancelled?: () => boolean): Promise<void> => {
    for (let tries = 0; ; tries++) {
      try {
        const ip = await natOnce(cancelled);
        const [nat, network] = await Promise.all([api.serverByName(natName), api.networkByName(`${prefix}-net`)]);
        const routed = network?.routes.some((r) => r.destination === "0.0.0.0/0" && r.gateway === ip);
        if (nat && nat.status !== "deleting" && !nat.labels[LABEL.idle] && routed) return;
      } catch (error) {
        if (!(error instanceof HangarError && error.message === NAT_GONE)) throw error;
      }
      if (tries >= 3) throw fault("backend_unavailable", "the NAT server kept going away while this environment needed it", { retryable: true });
      logger.info("The NAT server went away as it was claimed; making it again");
    }
  };
  const natOnce = async (cancelled?: () => boolean): Promise<string> => {
    const network = await ensureNetwork();
    let nat = await api.serverByName(natName);
    if (nat?.status === "deleting") {
      // A reaper's delete in flight: wait for the name to be free, then make a new one.
      const goingId = nat.id;
      await until("the old NAT server going", async () => ((await api.server(goingId)) ? undefined : true), 10 * 60_000, cancelled);
      nat = undefined;
    }
    if (nat?.labels[LABEL.idle]) {
      const { [LABEL.idle]: _idle, ...labels } = nat.labels;
      await api.labelServer(nat.id, labels);
    }
    if (!nat) {
      const keyName = `${prefix}-nat`;
      let key = await api.sshKeyByName(keyName);
      if (!key) {
        key = await api
          .createSshKey({ name: keyName, public_key: natSshKey(secret, prefix).publicKey, labels: { ...ours, [LABEL.role]: "nat-key" } })
          .catch(async (error: unknown) => {
            if (!isHcloudError(error, "uniqueness_error")) throw error;
            const found = await api.sshKeyByName(keyName);
            if (!found) throw error;
            return found;
          });
      }
      const natFirewall = await ensureFirewall("-nat", []);
      let made: HcloudServer | undefined;
      for (const location of locations) {
        try {
          made = (
            await api.createServer({
              name: natName,
              server_type: config.natType,
              location,
              image: config.image,
              ssh_keys: [key.id],
              user_data: natUserData(config.networkRange),
              labels: { ...ours, [LABEL.role]: "nat" },
              networks: [network.id],
              firewalls: [{ firewall: natFirewall }],
              public_net: { enable_ipv4: true, enable_ipv6: true },
            })
          ).server;
          break;
        } catch (error) {
          if (isHcloudError(error, "uniqueness_error")) {
            made = await api.serverByName(natName);
            break;
          }
          if (!isHcloudError(error, ...NO_CAPACITY)) throw error;
        }
      }
      if (!made) throw fault("insufficient_resources", `no location of the zone can make the NAT server (${config.natType}) now`, { retryable: true });
      nat = made;
    }
    const natId = nat.id;
    const ip = await until(
      "the NAT server joining the Network",
      async () => {
        const current = await api.server(natId);
        if (!current || current.status === "deleting") throw new HangarError("backend_unavailable", NAT_GONE, { retryable: true });
        return current.private_net.find((n) => n.network === network.id)?.ip;
      },
      config.bootTimeoutMs,
      cancelled,
    );
    const route = network.routes.find((r) => r.destination === "0.0.0.0/0");
    if (route && route.gateway !== ip) await api.deleteRoute(network.id, route).then((a) => waitAction(a.id));
    if (!route || route.gateway !== ip) await api.addRoute(network.id, { destination: "0.0.0.0/0", gateway: ip }).then((a) => waitAction(a.id));
    return ip;
  };

  /** Makes the environment's server on its Volume, in the Volume's location. */
  const launch = async (meta: EnvMeta, entry: Pending): Promise<HcloudServer> => {
    meta.launches += 1;
    const serverName = `${prefix}-${madeFor(meta)}-${meta.launches}`;
    const firewall = await ensureFirewall();
    const network = config.address === "ipv4" ? undefined : await ensureNetwork();
    const body = {
      name: serverName,
      server_type: meta.serverType,
      location: meta.location,
      image: config.image,
      ssh_keys: [await keyIdOf(meta)],
      user_data: userData({
        nonce: enrollNonce(secret, prefix, serverName),
        ...(network ? { gateway: gatewayOf(config.networkRange), network: { range: config.networkRange, allowFrom: config.allowFrom, direct: config.directNetwork } } : {}),
      }),
      labels: labelsFor(meta, "env"),
      volumes: [meta.volumeId!],
      automount: false,
      firewalls: [{ firewall }],
      ...(network ? { networks: [network.id] } : {}),
      public_net: { enable_ipv4: config.address === "ipv4", enable_ipv6: config.address !== "private" },
    };
    let server: HcloudServer | undefined;
    try {
      server = (await api.createServer(body)).server;
    } catch (error) {
      // An earlier try of this launch (its answer lost) made it: the name is the request's.
      if (isHcloudError(error, "uniqueness_error")) server = await api.serverByName(serverName);
      if (!server) throw launchError(error);
    }
    entry.made.servers.push(server.id);
    meta.server = { id: server.id, name: server.name };
    return server;
  };
  const launchError = (error: unknown): unknown => {
    if (isHcloudError(error, "resource_limit_exceeded")) return new HangarError("quota_exceeded", "Hetzner refused the server: the project's limits are reached (resource_limit_exceeded); ask Hetzner to raise them");
    if (isHcloudError(error, ...NO_CAPACITY)) return fault("insufficient_resources", `Hetzner has no capacity for this server type in the location now (${error.hcloud})`, { retryable: true });
    return error;
  };
  const waitRunning = (serverId: number, cancelled?: () => boolean) =>
    until(
      "the server starting",
      async () => {
        const server = await api.server(serverId);
        if (!server || server.status === "deleting") throw fault("node_lost", "the server ended while starting", { retryable: true });
        return server.status === "running" ? server : undefined;
      },
      config.bootTimeoutMs,
      cancelled,
    );
  /**
   * Waits for the server's setup, learns and pins its host key (enrollment, keys.ts), then mounts the Volume; answers
   * the Volume's root. A server whose proof is wrong is not used.
   */
  const ready = async (meta: EnvMeta, server: HcloudServer, phase: (p: string) => void, cancelled?: () => boolean): Promise<string> => {
    if (!meta.server?.hostKey || meta.server.id !== server.id) {
      phase("enroll");
      const hostKey = await until("the server's setup finishing", () => ssh.enroll(target(meta, server), enrollNonce(secret, prefix, server.name)), config.bootTimeoutMs, cancelled);
      meta.server = { id: server.id, name: server.name, hostKey };
      await save(meta);
    }
    phase("disk");
    const mounted = await ssh.runner(target(meta, server))(["hangar-disk", "attach", String(meta.volumeId), meta.envId], { timeoutMs: 5 * 60_000 });
    if (mounted.code !== 0) throw fault("disk_unavailable", "the data Volume could not be mounted on the server", { retryable: true });
    return mounted.stdout.trim();
  };

  // ---- background work, tracked for status ----
  const failure = (code: ProblemCode, message: string): EnvMeta["failure"] => ({ code, message: message.slice(0, 500), at: iso() });
  /** Deletes the servers an operation made and the Volumes it made (once detached), but not `keep`. */
  const removeMade = async (entry: Pending, keep?: number) => {
    for (const id of entry.made.servers) await api.deleteServer(id).catch(() => undefined);
    for (const volumeId of entry.made.volumes.filter((v) => v !== keep)) {
      await waitVolume(volumeId, (v) => v.server === null, config.detachTimeoutMs + 5 * 60_000).catch(() => undefined);
      await api.deleteVolume(volumeId).catch(() => undefined);
    }
    dropCaches();
  };
  const undo = async (entry: Pending, meta: EnvMeta) => {
    const def = (await defsOf(meta.envId).catch(() => [] as Def[])).find((d) => d.meta.requestId === meta.requestId);
    const keep = def?.dead === "kept" ? meta.volumeId : undefined;
    await removeMade(entry, keep);
    await reap();
  };
  /**
   * Background work, tracked for status. Its definition says it is busy (verb, phase) and a heartbeat refreshes
   * that, so status in another process (the CLI transport) sees it working; the heartbeat also watches for a
   * delete from elsewhere (the renamed key). A delete stops the work at its next step, and what it made is undone.
   */
  const track = (meta: EnvMeta, verb: Busy, status: Status, work: (entry: Pending) => Promise<void>, options: { fail?: (entry: Pending, error: unknown) => Promise<void> } = {}): { entry: Pending; finished: Promise<void> } => {
    const { envId } = meta;
    const entry: Pending = { status, made: { servers: [], volumes: [] } };
    pending.set(envId, entry);
    const done = () => pending.get(envId) === entry && pending.delete(envId);
    const beat = setInterval(
      () =>
        void (async () => {
          if (entry.cancelled) return;
          if (await tombstoned(meta)) entry.cancelled = true;
          else if (meta.busy && now() - Date.parse(meta.busy.at) > BEAT_MS) await save(meta);
        })().catch((error: unknown) => {
          if (isDeleted(error)) entry.cancelled = true;
        }),
      Math.max(50, Math.min(BEAT_MS / 4, config.pollMs * 10)),
    );
    beat.unref?.();
    const finished = (async () => {
      try {
        meta.busy = { verb, phase: status.phase, at: iso() };
        await save(meta);
        await work(entry);
        if (entry.cancelled) throw deletedError();
        delete meta.busy;
        await save(meta);
      } catch (error) {
        if (entry.cancelled || isDeleted(error)) {
          entry.cancelled = true;
          await undo(entry, meta).catch((e: unknown) => logger.warn("Undoing work a delete stopped failed; the reaper retries", { env_id: envId, error: HangarError.wrap(e).message }));
          throw deletedError();
        }
        const wrapped = HangarError.wrap(error);
        logger.warn("An environment's operation on Hetzner failed; its status shows why", { env_id: envId, error: wrapped.message });
        await options.fail?.(entry, error).catch(() => undefined);
        entry.error = { code: problemOf(wrapped), message: wrapped.message };
        delete meta.busy;
        meta.failure = failure(problemOf(wrapped), wrapped.message);
        await save(meta).catch(() => undefined);
        throw error;
      } finally {
        clearInterval(beat);
        dropCaches();
        done();
      }
    })();
    finished.catch(() => undefined);
    return { entry, finished };
  };
  const phaseOf = (entry: Pending, meta: EnvMeta) => (p: string) => {
    entry.status.phase = p;
    if (meta.busy) meta.busy.phase = p;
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
    problem: { code, message, retryable, since: iso(), phase: "running" },
  });

  /** Makes the Volume (or takes the kept one) and the server, location by location while one has no capacity. */
  const provision = async (entry: Pending, meta: EnvMeta, request: ParsedRequest<"create">, kept: HcloudVolume | undefined, picks: { location: string; type: string }[]) => {
    const phase = phaseOf(entry, meta);
    const cancelled = () => !!entry.cancelled;
    if (config.address !== "ipv4") {
      phase("network");
      await ensureNat(cancelled);
    }
    let server: HcloudServer | undefined;
    for (let i = 0; !server; i++) {
      phase("volume");
      let volume = kept;
      if (!volume) {
        meta.location = picks[i]!.location;
        meta.serverType = picks[i]!.type;
        meta.placement = { ...meta.placement, region: PORTABLE_LOCATIONS[meta.location] ?? meta.location };
        const volumeName = `${prefix}-${madeFor(meta)}-${meta.location}`;
        try {
          volume = (await api.createVolume({ name: volumeName, size: meta.sizeGb, location: meta.location, labels: labelsFor(meta, "env") })).volume;
        } catch (error) {
          if (!isHcloudError(error, "uniqueness_error")) throw isHcloudError(error, "resource_limit_exceeded") ? new HangarError("quota_exceeded", "Hetzner refused the Volume: the project's limits are reached (resource_limit_exceeded)") : error;
          volume = await api.volumeByName(volumeName);
          if (!volume || madeElsewhere(volume.labels, meta)) throw error;
        }
        entry.made.volumes.push(volume.id);
      }
      meta.volumeId = volume.id;
      await save(meta);
      await waitVolume(volume.id, (v) => v.status === "available" && v.server === null, 10 * 60_000, cancelled);
      phase("server");
      try {
        server = await launch(meta, entry);
      } catch (error) {
        if (kept || i + 1 >= picks.length || !(error instanceof HangarError && problemOf(error) === "insufficient_resources")) throw error;
        logger.info("No capacity for the server in its location; trying the next one", { env_id: meta.envId });
        const doomed = volume.id;
        await api.deleteVolume(doomed);
        entry.made.volumes = entry.made.volumes.filter((v) => v !== doomed);
        delete meta.volumeId;
      }
    }
    await save(meta);
    const running = await waitRunning(server.id, cancelled);
    // Once more now the server is up: a reaper elsewhere may have taken the NAT server as this claimed it.
    if (config.address !== "ipv4") await ensureNat(cancelled);
    const root = await ready(meta, running, phase, cancelled);
    phase("container");
    await writeEnvFile(meta, running, { envId: meta.envId, owner: meta.owner, requestId: meta.requestId, spec: request.spec, specHash: meta.specHash, labels: meta.labels, runtimes: meta.runtimes, context: request.context });
    if (cancelled()) throw deletedError();
    await save(meta);
    await dockerOn(meta, running, root).create({ ...request, envId: meta.envId, spec: containerSpec(request.spec), source: undefined });
    meta.phase = "created";
    entry.made.servers = [];
    entry.made.volumes = [];
  };
  /** A create that failed: its server is deleted; a Volume it made empty is deleted; a kept one stays. */
  const failedCreate = (meta: EnvMeta) => async (entry: Pending) => {
    await removeMade(entry);
    if (meta.volumeId && entry.made.volumes.includes(meta.volumeId)) delete meta.volumeId;
    delete meta.server;
  };
  const writeEnvFile = async (meta: EnvMeta, server: HcloudServer, file: EnvFile) => {
    const r = await ssh.runner(target(meta, server))(["hangar-disk", "write-env", file.envId], { stdin: JSON.stringify(file), timeoutMs: 60_000 });
    if (r.code !== 0) throw fault("disk_unavailable", "the environment's definition could not be written to its Volume", { retryable: true });
  };
  const readEnvFile = async (meta: EnvMeta, server: HcloudServer): Promise<EnvFile> => {
    const r = await ssh.runner(target(meta, server))(["hangar-disk", "read-env", meta.envId], { timeoutMs: 60_000 });
    if (r.code !== 0) throw fault("disk_unavailable", "the environment's definition is not on its Volume", { retryable: false });
    return JSON.parse(r.stdout) as EnvFile;
  };

  /** A new server on the environment's Volume, in the Volume's location: a parked environment's resume. */
  const replace = async (entry: Pending, meta: EnvMeta, request: ParsedRequest<"resume">) => {
    const phase = phaseOf(entry, meta);
    const cancelled = () => !!entry.cancelled;
    if (config.address !== "ipv4") {
      phase("network");
      await ensureNat(cancelled);
    }
    phase("volume");
    const volume = await waitVolume(meta.volumeId!, (v) => v.server === null, config.detachTimeoutMs, cancelled);
    meta.location = volume.location.name;
    phase("server");
    const server = await launch(meta, entry);
    await save(meta);
    const running = await waitRunning(server.id, cancelled);
    if (config.address !== "ipv4") await ensureNat(cancelled);
    const root = await ready(meta, running, phase, cancelled);
    phase("container");
    const file = await readEnvFile(meta, running);
    const context = { ...file.context, ...Object.fromEntries(Object.entries(request.context ?? {}).filter(([, v]) => v !== undefined)) };
    await dockerOn(meta, running, root).create({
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
    // The server is the environment's now: a delete from here on removes it by its labels.
    entry.made.servers = [];
    meta.phase = "created";
    delete meta.pause;
  };

  const declared = (spec: Spec) => spec.customizations?.hangar?.secrets ?? [];

  const statusOf = async (envId: string, defs?: Def[]): Promise<Status> => {
    const entry = pending.get(envId);
    if (entry && !entry.cancelled) {
      if (!entry.error) return entry.status;
      return { ...entry.status, state: "failed", message: entry.error.message, problem: { code: entry.error.code, message: entry.error.message, retryable: PROBLEM_RETRYABLE[entry.error.code], since: iso() } };
    }
    const def = liveOf((defs ?? (await allDefs.get())).filter((d) => d.meta.envId === envId));
    if (!def || def.meta.phase === "deleted") throw notFound(envId);
    const meta = def.meta;
    keyIds.set(madeFor(meta), def.key.id);
    if (meta.failure) return failed(meta, meta.failure.code, meta.failure.message);
    if (busyRecent(meta)) {
      const state = meta.busy!.verb === "pause" ? "pausing" : "provisioning";
      return { ...statusBase(meta), state, ...(meta.busy!.phase ? { phase: meta.busy!.phase } : {}) };
    }
    const isIts = (s: HcloudServer) => s.labels[LABEL.env] === envId && s.labels[LABEL.role] === "env" && !madeElsewhere(s.labels, meta) && (!meta.server || s.id === meta.server.id);
    // A server newer than the list held (the list is shared for a while) is read on its own before it counts as gone.
    const listed = (await allServers.get()).find(isIts);
    const server = listed ?? (meta.server ? await api.server(meta.server.id).then((s) => (s && isIts(s) ? s : undefined)) : undefined);
    if (!server) {
      if (meta.phase === "paused") return { ...statusBase(meta), state: "paused" };
      if (meta.phase === "creating") return failed(meta, "backend_unavailable", "its create was interrupted before it finished; delete it and create it again", true);
      return failed(meta, "node_lost", "the environment's server is gone; its data Volume is kept, and a resume makes a new server on it");
    }
    switch (server.status) {
      case "initializing":
      case "starting":
        return { ...statusBase(meta), state: "provisioning", phase: "server" };
      case "stopping":
      case "deleting":
        return { ...statusBase(meta), state: "pausing" };
      case "off":
        return { ...statusBase(meta), state: "paused" };
    }
    if (!meta.server?.hostKey) return { ...statusBase(meta), state: "bootstrapping", phase: "enroll" };
    try {
      const inner = Status.parse(await dockerOn(meta, server).status({ protocol: "hangar/1", envId }));
      return { ...inner, envId, owner: meta.owner, specHash: meta.specHash, labels: meta.labels, runtimes: meta.runtimes, placement: meta.placement, createdAt: meta.createdAt };
    } catch (error) {
      if (error instanceof HangarError && error.code === "not_found") return failed(meta, "node_lost", "the environment's container is not on its server");
      if (error instanceof HangarError && error.code === "backend_unavailable") return { ...statusBase(meta), state: "bootstrapping", phase: "agent" };
      throw error;
    }
  };

  /**
   * The reaper (next.md section 9: deletion never leaks): every server and Volume labelled as this provider's
   * whose environment is gone (no live definition, or one made for another request) is removed; a kept Volume
   * stays. Definitions of deleted requests go once their resources are gone and six hours passed. The NAT server
   * goes once no environment has needed it for natIdleMs. Work in flight here, or in another process (by its
   * heartbeat), is never touched. Runs after each delete and, at most every ten minutes, from list.
   */
  const reap = async (): Promise<number> => {
    lastReap = now();
    let removed = 0;
    const defs = (await api.sshKeys({ ...ours, [LABEL.role]: "definition" })).map(toDef).filter((d): d is Def => !!d);
    const liveByEnv = new Map<string, Def>();
    for (const def of defs.filter((d) => !d.dead).sort((a, b) => a.key.created.localeCompare(b.key.created))) if (!liveByEnv.has(def.meta.envId)) liveByEnv.set(def.meta.envId, def);
    const deadByMade = new Map(defs.filter((d) => d.dead).map((d) => [madeFor(d.meta), d]));
    const busy = (envId: string) => pending.has(envId) || (liveByEnv.get(envId) ? busyRecent(liveByEnv.get(envId)!.meta) : false);
    /** Whether a resource is a live environment's: labelled for its envId and its request. */
    const theirs = (labels: Record<string, string>) => {
      const def = liveByEnv.get(labels[LABEL.env] ?? "");
      return !!def && def.meta.phase !== "deleted" && !madeElsewhere(labels, def.meta);
    };
    const servers = (await api.servers(ours)).filter((s) => s.labels[LABEL.role] === "env");
    for (const server of servers) {
      const envId = server.labels[LABEL.env] ?? "";
      if (theirs(server.labels) || (busy(envId) && !deadByMade.has(server.labels[LABEL.made] ?? ""))) continue;
      // A live environment's other server (an earlier launch whose answer was lost) is left to the work that made it.
      const def = liveByEnv.get(envId);
      if (def && !madeElsewhere(server.labels, def.meta)) continue;
      if (server.status === "deleting") continue;
      await api.deleteServer(server.id);
      ssh.forget(server.name);
      removed++;
    }
    const hourAgo = now() - 3600_000;
    const volumes = await api.volumes(ours);
    for (const volume of volumes) {
      if (volume.server !== null) continue;
      const envId = volume.labels[LABEL.env] ?? "";
      const def = liveByEnv.get(envId);
      // A kept disk comes back with its envId under a new request: the live definition naming it makes it its own.
      if (def && def.meta.volumeId === volume.id) continue;
      const kept = [...deadByMade.values()].some((d) => d.dead === "kept" && d.meta.volumeId === volume.id);
      if (kept) continue;
      if (busy(envId)) continue;
      // A live environment's other Volume (one a failed create left) once it is an hour old.
      if (theirs(volume.labels) && Date.parse(volume.created) > hourAgo) continue;
      await api.deleteVolume(volume.id).catch((error: unknown) => {
        if (!isHcloudError(error, "locked", "conflict")) throw error;
      });
      removed++;
    }
    // Definitions of deleted requests: once nothing of theirs is left and six hours passed (kept: while the Volume is).
    const left = new Set([...servers.map((s) => s.labels[LABEL.made]), ...(await api.volumes(ours)).map((v) => v.labels[LABEL.made])]);
    for (const [made, def] of deadByMade) {
      const volumeLeft = def.dead === "kept" && def.meta.volumeId !== undefined && (await api.volume(def.meta.volumeId)) !== undefined;
      const old = now() - (Date.parse(def.meta.deletedAt ?? def.key.created) || 0) > TOMBSTONE_MS;
      if (!left.has(made) && !volumeLeft && old) {
        await api.deleteSshKey(def.key.id);
        removed++;
      }
    }
    // The NAT server: idle once no environment server is in the Network; deleted natIdleMs after that.
    const nat = await api.serverByName(`${prefix}-nat`);
    if (nat && nat.labels[LABEL.managed] === "true" && nat.labels[LABEL.provider] === prefix) {
      const needed = servers.length > 0 || [...liveByEnv.values()].some((d) => busy(d.meta.envId));
      const since = Number(nat.labels[LABEL.idle] ?? "");
      if (needed && nat.labels[LABEL.idle]) {
        const { [LABEL.idle]: _idle, ...labels } = nat.labels;
        await api.labelServer(nat.id, labels);
      } else if (!needed && !nat.labels[LABEL.idle]) {
        await api.labelServer(nat.id, { ...nat.labels, [LABEL.idle]: String(Math.floor(now() / 1000)) });
      } else if (!needed && Number.isFinite(since) && now() - since * 1000 >= config.natIdleMs && (await natStillIdle(nat))) {
        const ip = nat.private_net[0]?.ip;
        await api.deleteServer(nat.id);
        // Only the route through this NAT server: one a create made meanwhile for a new one stays.
        const network = await api.networkByName(`${prefix}-net`);
        const route = network?.routes.find((r) => r.destination === "0.0.0.0/0" && r.gateway === ip);
        if (network && route) await api.deleteRoute(network.id, route).catch(() => undefined);
        removed++;
      }
    }
    dropCaches();
    return removed;
  };
  /**
   * Read again right before the NAT server is deleted, since the pass's lists are seconds old: still idle since the
   * same time (a create anywhere claims it by clearing the label), no environment server, and no work in flight.
   * A create that claims it after this read confirms the NAT once its server runs, and makes a new one if needed.
   */
  const natStillIdle = async (seen: HcloudServer): Promise<boolean> => {
    const [nat, servers, defs] = await Promise.all([api.server(seen.id), api.servers(ours), api.sshKeys({ ...ours, [LABEL.role]: "definition" })]);
    if (!nat || nat.status === "deleting" || nat.labels[LABEL.idle] !== seen.labels[LABEL.idle]) return false;
    if (servers.some((s) => s.labels[LABEL.role] === "env")) return false;
    return !defs.map(toDef).some((d) => d && !d.dead && (pending.has(d.meta.envId) || busyRecent(d.meta)));
  };
  const reapSoon = () => void reap().catch((error: unknown) => logger.warn("The reaper pass failed; the next one retries", { error: HangarError.wrap(error).message }));

  const provider = defineProvider(name, {
    capabilities,

    create: async (request) => {
      const { requestId, owner, spec } = request;
      refuseSharedVolume(spec, name);
      if (request.source) throw new HangarError("unsupported", `the ${name} provider has no disk snapshots; forks use light snapshots`);
      if (request.envId !== undefined && !envIdAdoptable(ENV_IDS, request.envId)) throw new HangarError("invalid_spec", `envId ${request.envId} is not one this provider takes`, { path: "envId" });
      const envId = request.envId ?? `env-${createHash("sha256").update(`${owner}\0${requestId}`).digest("hex").slice(0, 12)}`;
      const inFlight = pending.get(envId);
      if (inFlight && !inFlight.cancelled) return { envId, state: (await statusOf(envId)).state };
      const defs = await defsOf(envId);
      const existing = liveOf(defs);
      if (existing && existing.meta.phase !== "deleted") {
        if (existing.meta.requestId === requestId && existing.meta.owner === owner) return { envId, state: (await statusOf(envId, defs)).state };
        throw new HangarError("conflict", `environment ${envId} still exists`);
      }
      // A delete is final: the request it deleted does not come back (a create with a new request id does).
      if (defs.some((d) => d.meta.requestId === requestId)) throw new HangarError("conflict", `environment ${envId} was deleted; create it again with a new request`);
      const offeredCaps = await capabilities();
      refuseUnmet(spec, offeredCaps);
      const missing = declared(spec).filter((s) => !Object.hasOwn(request.secrets, s));
      if (missing.length) throw new HangarError("invalid_spec", `secrets declared by the spec were not provided: ${missing.join(", ")}`, { path: "secrets" });
      const hangar = (spec.customizations?.hangar ?? {}) as { arch?: "amd64" | "arm64"; region?: string };
      const arch = hangar.arch ?? "amd64";
      const placement = placementFor(spec, offeredCaps);
      // A Volume kept by a delete with keepDisk comes back with its envId (a move back, an archive restored).
      const keptDef = defs.filter((d) => d.dead === "kept" && d.meta.volumeId).sort((a, b) => b.key.created.localeCompare(a.key.created))[0];
      const keptVolume = keptDef ? await api.volume(keptDef.meta.volumeId!) : undefined;
      // Only its owner's create takes a kept disk back: by the definition, and by the Volume's own owner label.
      if (keptDef && keptVolume && (keptDef.meta.owner !== owner || keptVolume.labels[LABEL.owner] !== opaque(secret, "o", owner))) {
        throw new HangarError("conflict", `environment ${envId} has a kept disk that is not this owner's`);
      }
      const kept =keptVolume && keptVolume.server === null && !defs.some((d) => !d.dead && d.meta.volumeId === keptVolume.id) ? keptVolume : undefined;
      const allowed = kept ? [kept.location.name] : locationsFor(hangar.region, locations);
      const { picks, missing: unavailable } = await choices(spec, arch, allowed);
      if (!picks.length) throw fault("insufficient_resources", `no location can make this server now: ${unavailable.join("; ") || "none is allowed"}`, { retryable: true });
      const createdAt = iso();
      const meta: EnvMeta = {
        v: 1,
        envId,
        owner,
        requestId,
        specHash: request.specHash,
        labels: request.labels,
        runtimes: request.runtimes,
        createdAt,
        placement: { ...placement, region: PORTABLE_LOCATIONS[picks[0]!.location] ?? picks[0]!.location, arch, capacity: "on-demand" },
        arch,
        template: templateLabel(spec),
        serverType: picks[0]!.type,
        location: picks[0]!.location,
        sizeGb: Math.max(kept?.size ?? 0, diskGbOf(spec)),
        ...(kept ? { volumeId: kept.id } : {}),
        launches: 0,
        phase: "creating",
        busy: { verb: "create", phase: "volume", at: createdAt },
      };
      // The definition (the environment's SSH key) is made before create answers: from here, status in any process knows it.
      try {
        const key = await api.createSshKey({ name: defName(meta), public_key: envSshKey(secret, prefix, envId, requestId).publicKey, labels: defLabels(meta) });
        keyIds.set(madeFor(meta), key.id);
        patchDef(key);
      } catch (error) {
        if (!isHcloudError(error, "uniqueness_error")) throw error;
        // The same request, made by a concurrent try: its answer.
        const same = (await defsOf(envId)).find((d) => d.meta.requestId === requestId && !d.dead);
        if (same) return { envId, state: (await statusOf(envId)).state };
        throw new HangarError("conflict", `environment ${envId} is being made by another request`);
      }
      track(meta, "create", { ...statusBase(meta), state: "provisioning", phase: "volume" }, (entry) => provision(entry, meta, request, kept, kept ? [{ location: kept.location.name, type: picks[0]!.type }] : picks), { fail: failedCreate(meta) });
      return { envId, state: "provisioning" as const };
    },

    resume: async (request) => {
      const { envId } = request;
      const meta = await liveMeta(envId);
      refuseBusy(meta);
      if (!meta.volumeId) throw new HangarError("conflict", `environment ${envId} never finished its create; delete it and create it again`);
      const [server] = await serversOf(envId, meta);
      if (server?.status === "running" && meta.server?.id === server.id && meta.server.hostKey) {
        const inner = await Promise.resolve(dockerOn(meta, server).status({ protocol: "hangar/1", envId })).catch(() => undefined);
        if (inner && inner.state !== "paused") return { state: inner.state };
        track(meta, "resume", { ...statusBase(meta), state: "bootstrapping" }, async (entry) => {
          const root = await ready(meta, server, phaseOf(entry, meta), () => !!entry.cancelled);
          if (entry.cancelled) throw deletedError();
          await dockerOn(meta, server, root).resume(request);
          meta.phase = "created";
          delete meta.pause;
        });
        return { state: "bootstrapping" as const };
      }
      if (server && server.status !== "off" && server.status !== "running") throw new HangarError("conflict", `environment ${envId} is ${server.status === "initializing" || server.status === "starting" ? "starting" : "stopping"}; try again shortly`);
      delete meta.failure;
      track(meta, "resume", { ...statusBase(meta), state: "provisioning", phase: server ? "server" : "volume" }, async (entry) => {
        if (!server) return replace(entry, meta, request);
        const cancelled = () => !!entry.cancelled;
        if (server.status === "off") await waitAction((await api.serverAction(server.id, "poweron")).id, 5 * 60_000, cancelled);
        const running = await waitRunning(server.id, cancelled);
        const root = await ready(meta, running, phaseOf(entry, meta), cancelled);
        phaseOf(entry, meta)("container");
        await save(meta);
        await dockerOn(meta, running, root).resume(request);
        meta.phase = "created";
        delete meta.pause;
      });
      return { state: "provisioning" as const };
    },

    pause: async ({ envId, level }) => {
      const descriptor = pauseLevel(level, HETZNER_PAUSE, name);
      const meta = await liveMeta(envId);
      refuseBusy(meta);
      const [server] = await serversOf(envId, meta);
      const park = descriptor.level === "park";
      if (!server || (server.status === "off" && !park)) {
        meta.phase = "paused";
        meta.pause ??= { level: server ? "stop" : "park" };
        delete meta.failure;
        await save(meta).catch((error: unknown) => {
          throw isDeleted(error) ? notFound(envId) : error;
        });
        return { state: "paused" as const };
      }
      if (server.status !== "running" && server.status !== "off") throw new HangarError("conflict", `environment ${envId} is ${server.status === "initializing" || server.status === "starting" ? "starting" : "stopping"}; try again shortly`);
      track(meta, "pause", { ...statusBase(meta), state: "pausing" }, async (entry) => {
        const cancelled = () => !!entry.cancelled;
        if (server.status === "running" && meta.server?.hostKey) {
          // The container stops first, so the environment's own shutdown (a snapshot, a flush) runs.
          await Promise.resolve(dockerOn(meta, server).pause({ protocol: "hangar/1", envId })).catch((error: unknown) => logger.warn("Stopping the container failed; pausing the server anyway", { env_id: envId, error: HangarError.wrap(error).message }));
        }
        if (entry.cancelled) throw deletedError();
        meta.phase = "paused";
        meta.pause = { level: park ? "park" : "stop" };
        await save(meta);
        if (park) {
          // The server goes (its primary IPv4 with it); the Volume detaches and stays.
          const action = await api.deleteServer(server.id);
          if (action) await waitAction(action.id, 10 * 60_000, cancelled).catch(() => undefined);
          await until("the server going", async () => ((await api.server(server.id)) ? undefined : true), 10 * 60_000, cancelled);
          ssh.forget(server.name);
          delete meta.server;
        } else {
          // A clean shutdown, then power off if it does not finish in two minutes.
          await api.serverAction(server.id, "shutdown").catch(() => undefined);
          const off = await until("the server shutting down", async () => ((await api.server(server.id))?.status === "off" ? true : undefined), 2 * 60_000, cancelled).catch(() => false);
          if (!off) await waitAction((await api.serverAction(server.id, "poweroff")).id, 5 * 60_000, cancelled);
        }
      });
      return { state: "pausing" as const };
    },

    delete: async ({ envId, keepDisk }) => {
      if (!envIdAdoptable(ENV_IDS, envId)) return { state: "deleted" as const };
      const inFlight = pending.get(envId);
      if (inFlight) inFlight.cancelled = true;
      const def = liveOf(await defsOf(envId));
      const meta = def?.meta;
      if (def && meta && meta.phase !== "deleted") {
        const kept = !!keepDisk && !!meta.volumeId;
        // The rename first: work for this request anywhere stops at its next write and undoes what it made.
        await api.updateSshKey(def.key.id, { name: `${def.key.name}-${kept ? "kept" : "deleted"}` });
        const { busy: _busy, ...rest } = meta;
        patchDef(await api.updateSshKey(def.key.id, { labels: defLabels({ ...rest, phase: "deleted", kept, deletedAt: iso() }) }));
      }
      for (const server of await serversOf(envId)) {
        await api.deleteServer(server.id);
        ssh.forget(server.name);
      }
      dropCaches();
      // The Volume detaches as the server goes; deleting it waits for that, in the background. The reaper finishes
      // whatever this does not (a broker restart in between).
      void (async () => {
        if (inFlight) await until("the create stopping", async () => (pending.get(envId) === inFlight ? undefined : true), 15 * 60_000).catch(() => undefined);
        const volumeId = meta?.volumeId;
        if (volumeId && !keepDisk) {
          await waitVolume(volumeId, (v) => v.server === null, config.detachTimeoutMs).catch(() => undefined);
          const current = liveOf(await defsOf(envId));
          // A create that took the envId again owns what it has now; only this delete's Volume goes.
          if (!current || current.meta.volumeId !== volumeId) await api.deleteVolume(volumeId).catch(() => undefined);
        }
        await reap();
      })().catch((error: unknown) => logger.warn("Finishing a delete failed; the reaper retries", { env_id: envId, error: HangarError.wrap(error).message }));
      return { state: "deleted" as const };
    },

    status: async ({ envId }) => statusOf(envId),

    connect: async ({ envId }) => {
      const meta = await liveMeta(envId);
      const [server] = await serversOf(envId, meta);
      if (!server || server.status !== "running" || meta.server?.id !== server.id) throw new HangarError("conflict", `environment ${envId} is not running`);
      const address = addressOf(server);
      if (!address) throw new HangarError("backend_unavailable", "the server has no address the broker can reach");
      const host = address.includes(":") ? `[${address}]` : address;
      const privateIp = server.private_net[0]?.ip;
      const { endpoints } = await dockerOn(meta, server).connect({ protocol: "hangar/1", envId });
      return {
        endpoints: endpoints.map((endpoint) => {
          if (endpoint.kind !== "ws") return endpoint;
          const url = new URL(endpoint.url);
          const port = url.port;
          url.hostname = host;
          const direct = endpoint.runtime === CONTROL_RUNTIME && config.address !== "ipv4" && config.directNetwork && privateIp ? { direct: [`ws://${privateIp}:${port}/`] } : {};
          const { direct: _bridge, ...rest } = endpoint;
          return { ...rest, url: url.toString().replace(/\/$/, ""), ...direct };
        }),
      };
    },

    list: async ({ owner, labels }) => {
      if (now() - lastReap > 10 * 60_000) reapSoon();
      const defs = await allDefs.get();
      const metas = defs
        .filter((d) => !d.dead && d.meta.phase !== "deleted")
        .map((d) => d.meta)
        .filter((meta) => !owner || meta.owner === owner)
        .filter((meta) => Object.entries(labels ?? {}).every(([k, v]) => meta.labels[k] === v));
      const items: Status[] = [];
      for (let i = 0; i < metas.length; i += 4) {
        const batch = await Promise.all(metas.slice(i, i + 4).map((meta) => statusOf(meta.envId, defs).catch(() => undefined)));
        items.push(...batch.filter((s): s is Status => !!s));
      }
      return { items };
    },

    probe: async ({ scope }) => {
      const results: ProbeResult["results"] = {};
      const said = (error: unknown) => (isHcloudError(error) ? `Hetzner answered ${error.hcloud}` : "Hetzner could not be reached");
      const asked = scope.location ? [scope.location] : locations;
      try {
        const spec = { hostRequirements: { cpus: 2, memory: "4gb" } } as Spec;
        const byArch = await Promise.all((["amd64", "arm64"] as const).map(async (arch) => ({ arch, ...(await choices(spec, arch, asked)) })));
        const amd = byArch[0]!;
        results.locations = {
          available: amd.picks.length > 0,
          reason: amd.picks.length ? `${amd.picks.map((p) => `${p.location} (${p.type})`).join(", ")} can make the default size now${amd.missing.length ? `; ${amd.missing.join("; ")}` : ""}` : amd.missing.join("; "),
          locations: amd.picks.map((p) => p.location),
        };
        const available = await availability();
        const types = new Set(asked.flatMap((l) => [...(available.get(l) ?? [])]));
        results["instance-types"] = { available: types.size > 0, reason: `${asked.join(", ")} offer ${types.size} server types now`, types: [...types].sort() };
        const arm = byArch[1]!;
        if (config.networkZone === "eu-central") results["arch.arm64"] = { available: arm.picks.length > 0, reason: arm.picks.length ? `Arm servers in ${arm.picks.map((p) => p.location).join(", ")}` : arm.missing.join("; ") };
      } catch (error) {
        results.locations = { available: false, reason: said(error) };
      }
      try {
        const [servers, volumes, ips] = await Promise.all([api.servers({}), api.volumes({}), api.primaryIps()]);
        const foreign = servers.filter((s) => s.labels[LABEL.managed] !== "true").length + volumes.filter((v) => v.labels[LABEL.managed] !== "true").length;
        results["project.usage"] = {
          available: true,
          reason: `the project holds ${servers.length} servers, ${volumes.length} Volumes and ${ips.length} primary IPs${foreign ? `, ${foreign} of them not Hangar's: the token reaches them all, so use a project of Hangar's own` : ""}. Hetzner's API does not say the project's limits; a create past them is refused (quota exceeded)`,
          servers: servers.length,
          volumes: volumes.length,
          primaryIps: ips.length,
        };
      } catch (error) {
        results["project.usage"] = { available: false, reason: said(error) };
      }
      if (config.address !== "ipv4") {
        const nat = await api.serverByName(`${prefix}-nat`).catch(() => undefined);
        results["network.nat"] = { available: true, reason: nat ? `the NAT server runs in ${nat.datacenter.location.name}` : `made with the first environment (${config.natType}), and removed once none needs it` };
      }
      results["snapshots.disk"] = { available: false, reason: "Hetzner Volumes have no snapshots: forks and archives use light snapshots in the snapshot store" };
      return { checkedAt: iso(), scope: { zone: config.networkZone, ...(scope.location ? { location: scope.location } : {}) }, results };
    },

    estimate: async ({ spec, sources }) => {
      const hangar = spec.customizations?.hangar as Record<string, unknown> | undefined;
      const location = locationsFor(typeof hangar?.region === "string" ? hangar.region : undefined, locations)[0] ?? locations[0]!;
      const { region: _region, ...rest } = hangar ?? {};
      const priced = hangar ? { ...spec, customizations: { ...spec.customizations, hangar: rest as never } } : spec;
      return cloudEstimate({ cloud: "hetzner", spec: priced, region: location, sources, live, levels: HETZNER_PAUSE, defaults: defaults(), now, address: config.address === "ipv4" });
    },
  });
  const settled = async () => {
    while (pending.size) await sleep(Math.min(config.pollMs, 1000));
  };
  return Object.assign(provider, { reap, api, settled, config });
}

/** The size a sheet's type is, for tests and the probe. */
export const skuOf = (sheet: PriceSheet, type: string): Sku | undefined => {
  const own = sheet.skus?.[type];
  return own ? { name: type, ...own } : undefined;
};
export { archOf, ZONE_LOCATIONS };
