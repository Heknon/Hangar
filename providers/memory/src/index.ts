import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { CONTROL_RUNTIME, IsletError, OPTIONAL_FIELDS, REQUIRED_FIELDS, type Arch, type Capabilities, type DiskMethod, type DiskSource, type PauseDescriptor, type Problem, type State, type Status, type ZoneSize } from "@islet/protocol";
import { parseSize, placementFor } from "@islet/core";
import { defineProvider, pauseLevel, refuseUnmet, type Provider } from "@islet/provider-kit";
import { cloudEstimate, type LivePricing } from "@islet/pricing";

interface Record_ {
  status: Omit<Status, "state" | "phase"> & { state: State };
  requestId: string;
  /** When the current transition started; the visible state is derived from elapsed time. */
  since: number;
  target: "ready" | "paused" | "deleted";
  /** Set by `crash`; cleared by the next start or stop. */
  crash?: { state: State; phase?: string; problem: Problem };
  /** The disk it was made from (`create` with a `source`), and the disk snapshot restored onto it last. */
  source?: DiskSource;
  restored?: string;
  /** What a program in it would see (`inside`): no machine, so what the spec it was created with gives. */
  inside?: Inside;
  /** The control plane access it was given (`islet`), as a program in it would read it: a test acts as the environment with it. */
  islet?: { url: string; token: string; snapshotUrl?: string };
}

interface ZoneRecord {
  zoneId: string;
  envId: string;
  handle: string;
  size: ZoneSize;
  deleted?: boolean;
  apps?: Record<string, { objects: { kind: string; name: string }[]; deployedAt: string }>;
}

/** Just enough of a manifest to list what it holds: each document's kind and name (or each compose service). */
function manifestObjects(manifest: string): { kind: string; name: string }[] {
  const services = /^services:\s*$/m.test(manifest) ? [...manifest.matchAll(/^ {2}([A-Za-z0-9_-]+):/gm)].map((m) => ({ kind: "Service", name: m[1]! })) : [];
  if (services.length) return services;
  return manifest
    .split(/^---\s*$/m)
    .map((doc) => ({ kind: /^kind:\s*(\S+)/m.exec(doc)?.[1], name: /^\s+name:\s*(\S+)/m.exec(doc)?.[1] ?? /name:\s*([\w.-]+)/.exec(doc)?.[1] }))
    .filter((o): o is { kind: string; name: string } => !!o.kind && !!o.name);
}

interface Store {
  envs: Record<string, Record_>;
  zones?: Record<string, ZoneRecord>;
  /** Disk snapshots by handle: the environment they were taken of. */
  diskSnapshots?: Record<string, { envId: string }>;
  /** Capabilities that stopped working (`revoke`), with the reason the probe and the verbs give. */
  revoked?: Record<string, string>;
}

export interface MemoryProviderOptions {
  /** Persist state to this file so separate CLI invocations share it. */
  stateFile?: string;
  /** How long an environment takes to become ready. */
  readyAfterMs?: number;
  now?: () => number;
  /** Whether it builds namespace zones (default true); off, it is like a provider with no zone verbs. */
  zones?: boolean;
  /** The regions it says it places environments in (portable names); none by default. */
  regions?: string[];
  /** The architectures it says it runs; none by default, so a spec asking for one is refused. */
  arch?: Arch[];
  /** Whether its environments' entrypoint is root (default true); false, it reports root-only runtimes (sshd) skipped. */
  root?: boolean;
  /**
   * Pretend disks it can copy: the fork methods and disk snapshots it advertises, which its probe reports
   * available until `revoke` takes one away (as RBAC revoked after a probe would). None by default.
   */
  disk?: { methods?: DiskMethod[]; snapshots?: boolean };
  /**
   * The private networks it says its environments are on (`capabilities.network.direct`); its control endpoints
   * then carry a `direct` address on it (`ws://<envId>.<scope>.memory.invalid:7022/`). None by default.
   */
  directNetworks?: string[];
  /**
   * Price environments as a cloud would (the `estimate` verb): `cloud` and `region` pick the bundled sheet,
   * `live` a live source tried first. With it, its pause level bills storage, as a stopped cloud VM's disk does.
   * None by default, so it advertises no estimate and the broker falls back to a rate card.
   */
  pricing?: { cloud: string; region: string; live?: LivePricing };
}

/**
 * A provider with no backend: environments are records whose state advances with time.
 * Used to test the kit, the broker and harnesses, and as the smallest example of a provider.
 */
export interface MemoryTestHooks {
  setLastActiveAt(envId: string, at: string): void;
  /** Take a ready environment down as `problem` would (`degraded`: stay ready with an unhealthy runtime). */
  crash(envId: string, problem: Problem, options?: { state?: "failed" | "paused"; degraded?: boolean }): void;
  /** A capability (`fork.volume-clone`, `snapshots.disk`) stops working with `reason`; undefined gives it back. */
  revoke(capability: string, reason: string | undefined): void;
  /** The disk an environment was made from, and the disk snapshot last restored onto it. */
  diskOf(envId: string): { source?: DiskSource; restored?: string };
  /**
   * What a program in the environment would see of the contract (next.md section 19), as a provider that runs
   * one honours it: the spec's user, workspace, size and variables, and the contract's own. The cross-provider
   * suite's `inside` probe for a memory provider.
   */
  inside(envId: string): Promise<Inside>;
}

interface Inside {
  user: string;
  workspace: string;
  cpus?: number;
  memoryBytes?: number;
  env: Record<string, string>;
}

export function memoryProvider(options: MemoryProviderOptions = {}): Provider & MemoryTestHooks {
  const now = options.now ?? Date.now;
  const readyAfter = options.readyAfterMs ?? 300;
  let memory: Store = { envs: {} };

  const load = (): Store => {
    if (!options.stateFile) return memory;
    try {
      return JSON.parse(readFileSync(options.stateFile, "utf8")) as Store;
    } catch {
      return { envs: {} };
    }
  };
  const save = (store: Store) => {
    if (options.stateFile) writeFileSync(options.stateFile, JSON.stringify(store));
    else memory = store;
  };

  /** As bootstrap does where the entrypoint is not root: sshd is not started, and says why. */
  const skips = (name: string) => options.root === false && name === "sshd";
  /** What a bundle would start: control first, then each requested runtime but a skipped one, all healthy. */
  const started = (runtimes: readonly { name: string }[]) =>
    [...new Set([CONTROL_RUNTIME, ...runtimes.map((runtime) => runtime.name)])]
      .filter((name) => !skips(name))
      .map((name) => ({ name, kind: name === "agents" ? ("none" as const) : name === "sshd" ? ("ssh" as const) : ("ws" as const), healthy: true }));
  const skipped = (runtimes: readonly { name: string }[]) =>
    runtimes.filter((runtime) => skips(runtime.name)).map((runtime) => ({ name: runtime.name, reason: "it needs root, and this environment's entrypoint runs as uid 1000" }));

  const view = (record: Record_): Status => {
    if (record.crash) {
      const { state, phase, problem } = record.crash;
      return { ...record.status, state, ...(phase ? { phase } : {}), message: problem.message, problem };
    }
    const elapsed = now() - record.since;
    let state: State = record.status.state;
    let phase: string | undefined;
    if (record.target === "ready") {
      if (elapsed >= readyAfter) state = "ready";
      else if (elapsed >= (readyAfter * 2) / 3) [state, phase] = ["bootstrapping", "runtimes"];
      else if (elapsed >= readyAfter / 3) [state, phase] = ["provisioning", "image"];
      else state = "pending";
    } else if (record.target === "paused") {
      state = elapsed >= readyAfter / 3 ? "paused" : "pausing";
    }
    return { ...record.status, state, ...(phase ? { phase } : {}), ...(state === "ready" ? { running: started(record.status.runtimes), ...(skipped(record.status.runtimes).length ? { skipped: skipped(record.status.runtimes) } : {}) } : {}) };
  };

  const get = (store: Store, envId: string): Record_ => {
    const record = store.envs[envId];
    if (!record || record.target === "deleted") throw new IsletError("not_found", `environment ${envId} not found`);
    return record;
  };

  const supported = [...REQUIRED_FIELDS, "forwardPorts"];
  const pause: PauseDescriptor[] = [{ level: "stop", default: true, label: "Stop", billing: options.pricing ? "storage" : "none", survives: "disk", resumeSeconds: { typical: 1 }, notes: [] }];

  const capabilities = (): Capabilities => ({
    provider: { name: "memory", version: "0.1.0" },
    protocols: ["islet/1"],
    supportedFields: supported,
    connectKinds: ["ws"],
    maxResources: {},
    persistentDisk: true,
    adoptsEnvId: true,
    envIds: { hosted: true, maxLength: 64 },
    root: options.root ?? true,
    zoneKinds: options.zones === false ? [] : ["namespace"],
    zoneTargets: options.zones === false ? [] : ["dynamic", "fixed"],
    zoneKindInfo: {},
    pause,
    placement: { regions: options.regions ?? [], arch: options.arch ?? [], capacity: ["on-demand"] },
    ...(options.disk?.methods?.length ? { fork: { methods: options.disk.methods } } : {}),
    ...(options.disk?.snapshots ? { snapshots: { disk: true } } : {}),
    ...(options.directNetworks?.length ? { network: { direct: options.directNetworks } } : {}),
    ...(options.pricing ? { estimate: { sources: options.pricing.live ? (["live", "bundled"] as const).slice() : ["bundled" as const] } } : {}),
  });
  /** Throws `unsupported` when `capability` was revoked: the provider finding out at the call, as a real one would. */
  const usable = (store: Store, capability: string) => {
    const reason = store.revoked?.[capability];
    if (reason) throw new IsletError("unsupported", reason, { retryable: false });
  };
  const diskVerbs = options.disk
    ? {
        probe: ({ scope }: { scope: Record<string, string> }) => {
          const store = load();
          const names = [...(options.disk!.methods ?? []).map((m) => `fork.${m}`), ...(options.disk!.snapshots ? ["snapshots.disk"] : [])];
          const check = (name: string) => (store.revoked?.[name] ? { available: false, reason: store.revoked[name] } : { available: true });
          return { checkedAt: new Date(now()).toISOString(), scope: { pool: "memory", ...scope }, results: Object.fromEntries(names.map((name) => [name, check(name)])) };
        },
        snapshotCreate: ({ envId, snapshotId }: { envId: string; snapshotId: string }) => {
          const store = load();
          get(store, envId);
          usable(store, "snapshots.disk");
          const handle = `mem-${snapshotId}`;
          (store.diskSnapshots ??= {})[handle] = { envId };
          save(store);
          return { handle, state: "ready" as const, size: 4096 };
        },
        snapshotStatus: ({ handle }: { handle: string }) => {
          if (!load().diskSnapshots?.[handle]) throw new IsletError("not_found", `disk snapshot ${handle} not found`);
          return { state: "ready" as const, size: 4096 };
        },
        snapshotDelete: ({ handle }: { handle: string }) => {
          const store = load();
          delete store.diskSnapshots?.[handle];
          save(store);
          return { state: "deleted" as const };
        },
        snapshotRestore: ({ envId, handle }: { envId: string; handle: string }) => {
          const store = load();
          const record = get(store, envId);
          if (!store.diskSnapshots?.[handle]) throw new IsletError("not_found", `disk snapshot ${handle} not found`);
          record.restored = handle;
          save(store);
          return { state: view(record).state };
        },
      }
    : {};

  const pricing = options.pricing;
  const costVerbs = pricing
    ? { estimate: ({ spec, sources }: { spec: Parameters<typeof cloudEstimate>[0]["spec"]; sources: ("live" | "bundled")[] }) => cloudEstimate({ cloud: pricing.cloud, region: pricing.region, live: pricing.live, spec, sources, levels: pause, now }) }
    : {};

  const provider = defineProvider("memory", {
    capabilities,
    ...diskVerbs,
    ...costVerbs,
    // Zones are records too: a "namespace" named after the zone (or the fixed one), with fake credentials.
    zoneCreate: ({ zoneId, envId, target, size, env }) => {
      const store = load();
      // An environment that runs elsewhere is not in this store; one that runs here must be.
      if (env?.local !== false) get(store, envId);
      const zones = (store.zones ??= {});
      const existing = zones[zoneId];
      if (existing && !existing.deleted) return { zoneId, handle: existing.handle, state: "ready" as const };
      const handle = target.mode === "fixed" ? target.namespace : `islet-z-${zoneId.slice(2)}`;
      zones[zoneId] = { zoneId, envId, handle, size };
      save(store);
      return { zoneId, handle, state: "ready" as const, warnings: target.mode === "fixed" ? [`namespace ${handle} is shared: only objects labelled islet.dev/zone=${zoneId} are cleaned up`] : [] };
    },
    zoneResize: ({ zoneId, size }) => {
      const store = load();
      const zone = store.zones?.[zoneId];
      if (!zone || zone.deleted) throw new IsletError("not_found", `zone ${zoneId} not found`);
      zone.size = size;
      save(store);
      return { state: "ready" as const };
    },
    zoneDelete: ({ zoneId }) => {
      const store = load();
      const zone = store.zones?.[zoneId];
      const removed = Object.keys(zone?.apps ?? {}).sort();
      if (zone) {
        zone.deleted = true;
        zone.apps = {};
      }
      save(store);
      return { state: "deleted" as const, removed };
    },
    zoneStatus: ({ zoneId }) => {
      const zone = load().zones?.[zoneId];
      if (!zone || zone.deleted) return { zoneId, state: "deleted" as const };
      return { zoneId, state: "ready" as const, handle: zone.handle };
    },
    zoneDeploy: ({ zoneId, app, manifest }) => {
      const store = load();
      const zone = store.zones?.[zoneId];
      if (!zone || zone.deleted) throw new IsletError("not_found", `zone ${zoneId} not found`);
      const objects = manifestObjects(manifest);
      if (!objects.length) throw new IsletError("invalid_spec", "the manifest has no objects", { path: "manifest" });
      (zone.apps ??= {})[app] = { objects, deployedAt: new Date(now()).toISOString() };
      save(store);
      return { name: app, state: "ready" as const, objects: objects.map((o) => ({ ...o, ready: true, status: "ready" })), deployedAt: zone.apps[app]!.deployedAt };
    },
    zoneApps: ({ zoneId }) => {
      const zone = load().zones?.[zoneId];
      if (!zone || zone.deleted) throw new IsletError("not_found", `zone ${zoneId} not found`);
      return {
        items: Object.entries(zone.apps ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, app]) => ({ name, state: "ready" as const, objects: app.objects.map((o) => ({ ...o, ready: true, status: "ready" })), deployedAt: app.deployedAt })),
      };
    },
    zoneRemoveApp: ({ zoneId, app }) => {
      const store = load();
      const zone = store.zones?.[zoneId];
      const removed = (zone?.apps?.[app]?.objects ?? []).map((o) => `${o.kind}/${o.name}`);
      if (zone?.apps) delete zone.apps[app];
      save(store);
      return { removed };
    },
    zoneLogs: ({ zoneId, app }) => {
      const zone = load().zones?.[zoneId];
      return { sources: (zone?.apps?.[app]?.objects ?? []).map((o) => ({ source: `${o.kind}/${o.name}`, lines: [`${o.name} started`, `${o.name} listening`] })) };
    },
    zoneCredentials: ({ zoneId }) => {
      const zone = load().zones?.[zoneId];
      if (!zone || zone.deleted) throw new IsletError("not_found", `zone ${zoneId} not found`);
      const expiresAt = new Date(now() + 3_600_000).toISOString();
      return { kind: "kubeconfig" as const, namespace: zone.handle, expiresAt, kubeconfig: `apiVersion: v1\nkind: Config\n# memory provider: no cluster\ncontexts: [{ name: ${zone.handle}, context: { namespace: ${zone.handle} } }]\n` };
    },
    create: ({ requestId, envId: reuse, owner, spec, specHash, labels, runtimes, source, islet }) => {
      for (const field of OPTIONAL_FIELDS) {
        if (spec[field] !== undefined && !supported.includes(field)) {
          throw new IsletError("unsupported_field", `memory provider does not support ${field}`, { path: field });
        }
      }
      refuseUnmet(spec, capabilities());
      const store = load();
      const existing = Object.entries(store.envs).find(([, r]) => r.requestId === requestId && r.target !== "deleted");
      if (existing) return { envId: existing[0], state: view(existing[1]).state };
      if (reuse !== undefined && store.envs[reuse] && store.envs[reuse].target !== "deleted") throw new IsletError("conflict", `environment ${reuse} still exists`);
      if (source) {
        // A method it does not advertise, or one revoked since its probe: `unsupported`, and nothing is made.
        if (!options.disk?.methods?.includes(source.method)) throw new IsletError("unsupported", `the memory provider has no ${source.method}`);
        usable(store, `fork.${source.method}`);
        if (source.envId) get(store, source.envId);
        if (source.handle && !store.diskSnapshots?.[source.handle]) throw new IsletError("not_found", `disk snapshot ${source.handle} not found`);
      }
      const envId = reuse ?? `env-${randomUUID().slice(0, 8)}`;
      const at = new Date(now()).toISOString();
      store.envs[envId] = {
        requestId,
        since: now(),
        target: "ready",
        status: { envId, owner, state: "pending", createdAt: at, lastActiveAt: at, specHash, labels, runtimes, placement: placementFor(spec, capabilities()) },
        ...(source ? { source } : {}),
        ...(islet ? { islet: { url: islet.url, token: islet.token, ...(islet.snapshotUrl ? { snapshotUrl: islet.snapshotUrl } : {}) } } : {}),
        inside: {
          user: spec.remoteUser ?? "root",
          workspace: spec.workspaceFolder ?? "/workspace",
          ...(spec.hostRequirements?.cpus !== undefined ? { cpus: spec.hostRequirements.cpus } : {}),
          ...(spec.hostRequirements?.memory !== undefined ? { memoryBytes: parseSize(spec.hostRequirements.memory) } : {}),
          env: { ...Object.fromEntries(Object.entries(spec.containerEnv ?? {}).map(([k, v]) => [k, String(v)])), ISLET_ENV_ID: envId, ISLET_OWNER: owner },
        },
      };
      save(store);
      return { envId, state: "pending" };
    },
    resume: ({ envId, islet }) => {
      const store = load();
      const record = get(store, envId);
      const crashed = !!record.crash;
      delete record.crash;
      // A resume rotates its credential, as it would reach a real environment.
      if (islet) record.islet = { url: islet.url, token: islet.token, ...(islet.snapshotUrl ? { snapshotUrl: islet.snapshotUrl } : {}) };
      if (crashed || view(record).state !== "ready") {
        record.target = "ready";
        record.since = now();
        record.status.state = "pending";
      }
      save(store);
      return { state: view(record).state };
    },
    pause: ({ envId, level }) => {
      pauseLevel(level, pause, "memory");
      const store = load();
      const record = get(store, envId);
      delete record.crash;
      if (record.target !== "paused") {
        record.target = "paused";
        record.since = now();
        record.status.state = "pausing";
      }
      save(store);
      return { state: view(record).state };
    },
    delete: ({ envId }) => {
      const store = load();
      const record = store.envs[envId];
      if (record) {
        record.target = "deleted";
        record.status.state = "deleted";
      }
      save(store);
      return { state: "deleted" as const };
    },
    status: ({ envId }) => view(get(load(), envId)),
    connect: ({ envId }) => {
      const record = get(load(), envId);
      if (view(record).state !== "ready") throw new IsletError("conflict", `environment ${envId} is ${view(record).state}, not ready`);
      return {
        endpoints: started(record.status.runtimes)
          .filter((runtime) => runtime.kind !== "none")
          .map((runtime) => ({
            runtime: runtime.name,
            kind: "ws" as const,
            url: `ws://memory.invalid/${envId}/${runtime.name}`,
            ...(runtime.name === "control" && options.directNetworks?.length ? { direct: [`ws://${envId}.${options.directNetworks[0]}.memory.invalid:7022/`] } : {}),
          })),
      };
    },
    list: ({ owner, labels }) => ({
      items: Object.values(load().envs)
        .filter((record) => record.target !== "deleted")
        .filter((record) => !owner || record.status.owner === owner)
        .filter((record) => Object.entries(labels ?? {}).every(([k, v]) => record.status.labels[k] === v))
        .map(view),
    }),
  });
  /** For tests: what a busy runtime inside the environment would report. */
  const setLastActiveAt = (envId: string, at: string) => {
    const store = load();
    get(store, envId).status.lastActiveAt = at;
    save(store);
  };
  const crash: MemoryTestHooks["crash"] = (envId, problem, crashOptions = {}) => {
    const store = load();
    const record = get(store, envId);
    record.crash = crashOptions.degraded ? { state: "ready", phase: "degraded", problem } : { state: crashOptions.state ?? "failed", problem };
    save(store);
  };
  const revoke: MemoryTestHooks["revoke"] = (capability, reason) => {
    const store = load();
    store.revoked ??= {};
    if (reason === undefined) delete store.revoked[capability];
    else store.revoked[capability] = reason;
    save(store);
  };
  const diskOf: MemoryTestHooks["diskOf"] = (envId) => {
    const record = load().envs[envId];
    return { ...(record?.source ? { source: record.source } : {}), ...(record?.restored ? { restored: record.restored } : {}) };
  };
  const inside: MemoryTestHooks["inside"] = async (envId) => {
    const record = get(load(), envId);
    if (!record.inside) throw new IsletError("not_found", `${envId} was made before the memory provider kept what it would see`);
    return record.inside;
  };
  return Object.assign(provider, { setLastActiveAt, crash, revoke, diskOf, inside });
}
