import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { HangarError, OPTIONAL_FIELDS, REQUIRED_FIELDS, type State, type Status } from "@hangar/protocol";
import { defineProvider, type Provider } from "@hangar/provider-kit";

interface Record_ {
  status: Omit<Status, "state" | "phase"> & { state: State };
  requestId: string;
  /** When the current transition started; the visible state is derived from elapsed time. */
  since: number;
  target: "ready" | "stopped" | "deleted";
}

interface Store {
  envs: Record<string, Record_>;
}

export interface MemoryProviderOptions {
  /** Persist state to this file so separate CLI invocations share it. */
  stateFile?: string;
  /** How long an environment takes to become ready. */
  readyAfterMs?: number;
  now?: () => number;
}

/**
 * A provider with no backend: environments are records whose state advances with time.
 * Used to test the kit, the broker and harnesses, and as the smallest example of a provider.
 */
export function memoryProvider(options: MemoryProviderOptions = {}): Provider & { setLastActiveAt(envId: string, at: string): void } {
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

  const view = (record: Record_): Status => {
    const elapsed = now() - record.since;
    let state: State = record.status.state;
    let phase: string | undefined;
    if (record.target === "ready") {
      if (elapsed >= readyAfter) state = "ready";
      else if (elapsed >= (readyAfter * 2) / 3) [state, phase] = ["bootstrapping", "runtimes"];
      else if (elapsed >= readyAfter / 3) [state, phase] = ["provisioning", "image"];
      else state = "pending";
    } else if (record.target === "stopped") {
      state = elapsed >= readyAfter / 3 ? "stopped" : "stopping";
    }
    return { ...record.status, state, ...(phase ? { phase } : {}) };
  };

  const get = (store: Store, envId: string): Record_ => {
    const record = store.envs[envId];
    if (!record || record.target === "deleted") throw new HangarError("not_found", `environment ${envId} not found`);
    return record;
  };

  const supported = [...REQUIRED_FIELDS, "forwardPorts"];

  const provider = defineProvider("memory", {
    capabilities: () => ({
      provider: { name: "memory", version: "0.1.0" },
      protocols: ["hangar/1"],
      supportedFields: supported,
      connectKinds: ["ws"],
      maxResources: {},
      persistentDisk: true,
    }),
    create: ({ requestId, owner, spec, specHash, labels, runtimes }) => {
      for (const field of OPTIONAL_FIELDS) {
        if (spec[field] !== undefined && !supported.includes(field)) {
          throw new HangarError("unsupported_field", `memory provider does not support ${field}`, { path: field });
        }
      }
      const store = load();
      const existing = Object.entries(store.envs).find(([, r]) => r.requestId === requestId);
      if (existing) return { envId: existing[0], state: view(existing[1]).state };
      const envId = `env-${randomUUID().slice(0, 8)}`;
      const at = new Date(now()).toISOString();
      store.envs[envId] = {
        requestId,
        since: now(),
        target: "ready",
        status: { envId, owner, state: "pending", createdAt: at, lastActiveAt: at, specHash, labels, runtimes },
      };
      save(store);
      return { envId, state: "pending" };
    },
    start: ({ envId }) => {
      const store = load();
      const record = get(store, envId);
      if (view(record).state !== "ready") {
        record.target = "ready";
        record.since = now();
        record.status.state = "pending";
      }
      save(store);
      return { state: view(record).state };
    },
    stop: ({ envId }) => {
      const store = load();
      const record = get(store, envId);
      if (record.target !== "stopped") {
        record.target = "stopped";
        record.since = now();
        record.status.state = "stopping";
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
      if (view(record).state !== "ready") throw new HangarError("conflict", `environment ${envId} is ${view(record).state}, not ready`);
      return {
        endpoints: record.status.runtimes
          .filter((runtime) => runtime.name !== "agents")
          .map((runtime) => ({ runtime: runtime.name, kind: "ws" as const, url: `ws://memory.invalid/${envId}/${runtime.name}` })),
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
  return Object.assign(provider, { setLastActiveAt });
}
