import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { HangarError } from "@hangar/protocol";

/**
 * The lab this plugin leases from. Write one of these for your provisioner (Sahara, a VM pool, a device
 * farm): four calls, all keyed by Hangar's zone id so they are idempotent and survive restarts. The plugin
 * keeps no state of its own; the lab is the record of what is leased.
 */
export interface Lab {
  /** Lease `count` machines of a kind for `key`. Calling again with the same key returns the same lease. */
  lease(request: LeaseRequest): Promise<Lease>;
  /** The lease for `key`, or undefined when the lab has none (never leased, or released and forgotten). */
  get(key: string): Promise<Lease | undefined>;
  /** Give every machine of the lease back. Releasing a lease that is gone succeeds. */
  release(key: string): Promise<void>;
}

export type MachineKind = "vm" | "android-device";

export interface LeaseRequest {
  key: string;
  kind: MachineKind;
  count: number;
  /** Free-form, from the agent's request: an image, an Android version, a model. */
  options: Record<string, string>;
  /** For the lab's own records and quotas: who it is for. */
  owner: string;
  envId: string;
}

export interface Machine {
  id: string;
  /** VMs: where SSH listens. Android: where ADB listens (host:port for `adb connect`). */
  host: string;
  port: number;
  /** VMs: the user to log in as, and the private key (OpenSSH format) for it. */
  user?: string;
  privateKey?: string;
  /** Android: the serial `adb` knows it by once connected (often host:port). */
  serial?: string;
  /** Anything else worth telling the agent: a VNC or screen-mirroring URL, the image it runs. */
  notes?: Record<string, string>;
}

export interface Lease {
  key: string;
  kind: MachineKind;
  state: "pending" | "ready" | "failed" | "released";
  message?: string;
  machines: Machine[];
  /** When the lab itself takes the lease back, if it has such a limit. */
  expiresAt?: string;
}

/**
 * A lab behind a small REST API: `POST /v1/leases` (body: LeaseRequest), `GET /v1/leases/{key}` and
 * `DELETE /v1/leases/{key}`, JSON both ways. If Sahara speaks something else, write a Lab for it instead;
 * see docs/zone-plugins.md.
 */
export function httpLab(baseUrl: string, token?: string, fetchImpl: typeof fetch = fetch): Lab {
  const base = baseUrl.replace(/\/$/, "");
  const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new HangarError("backend_unavailable", `the lab at ${base} did not answer: ${(error as Error).message}`);
    }
    if (response.status === 401 || response.status === 403) throw new HangarError("backend_unavailable", `the lab refused the plugin's credential (${response.status})`);
    if (response.status === 409 || response.status === 429) throw new HangarError("quota_exceeded", `the lab has no free machines right now: ${await response.text()}`);
    if (response.status >= 500) throw new HangarError("backend_unavailable", `the lab failed (${response.status}): ${await response.text()}`);
    return response;
  };
  return {
    async lease(request) {
      const response = await call("POST", "/v1/leases", request);
      if (!response.ok) throw new HangarError("invalid_spec", `the lab refused the lease (${response.status}): ${await response.text()}`);
      return (await response.json()) as Lease;
    },
    async get(key) {
      const response = await call("GET", `/v1/leases/${encodeURIComponent(key)}`);
      if (response.status === 404) return undefined;
      if (!response.ok) throw new HangarError("backend_unavailable", `the lab answered ${response.status}`);
      return (await response.json()) as Lease;
    },
    async release(key) {
      const response = await call("DELETE", `/v1/leases/${encodeURIComponent(key)}`);
      if (!response.ok && response.status !== 404) throw new HangarError("backend_unavailable", `the lab could not release ${key} (${response.status})`);
    },
  };
}

/**
 * A pretend lab, for development and tests: leases become ready after `readyAfterMs`, and `capacity`
 * machines of each kind exist. Keeps its leases in a file, so it works across CLI calls.
 */
export function fakeLab(options: { stateFile?: string; readyAfterMs?: number; capacity?: Partial<Record<MachineKind, number>>; now?: () => number } = {}): Lab {
  const now = options.now ?? Date.now;
  let memory: Record<string, Lease & { createdAt: number }> = {};
  const load = () => (options.stateFile && existsSync(options.stateFile) ? (JSON.parse(readFileSync(options.stateFile, "utf8")) as typeof memory) : memory);
  const save = (state: typeof memory) => {
    memory = state;
    if (!options.stateFile) return;
    writeFileSync(`${options.stateFile}.tmp`, JSON.stringify(state));
    renameSync(`${options.stateFile}.tmp`, options.stateFile);
  };
  const view = (lease: Lease & { createdAt: number }): Lease => {
    const { createdAt, ...rest } = lease;
    return rest.state === "pending" && now() - createdAt >= (options.readyAfterMs ?? 0) ? { ...rest, state: "ready" } : rest;
  };
  const machine = (kind: MachineKind, key: string, i: number): Machine =>
    kind === "vm"
      ? { id: `${key}-vm${i}`, host: `10.20.0.${10 + i}`, port: 22, user: "lab", privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\nfake-${key}-${i}\n-----END OPENSSH PRIVATE KEY-----\n` }
      : { id: `${key}-dev${i}`, host: `10.30.0.${10 + i}`, port: 5555, serial: `10.30.0.${10 + i}:5555`, notes: { screen: `https://lab.example/screen/${key}-dev${i}` } };
  return {
    async lease(request) {
      const state = load();
      const existing = state[request.key];
      if (existing) return view(existing);
      const inUse = Object.values(state).filter((l) => l.kind === request.kind && l.state !== "released").reduce((n, l) => n + l.machines.length, 0);
      const capacity = options.capacity?.[request.kind] ?? 4;
      if (inUse + request.count > capacity) throw new HangarError("quota_exceeded", `the lab has ${capacity - inUse} free ${request.kind === "vm" ? "VMs" : "devices"}, not ${request.count}`);
      const lease = { key: request.key, kind: request.kind, state: "pending" as const, machines: Array.from({ length: request.count }, (_, i) => machine(request.kind, request.key, i)), createdAt: now() };
      save({ ...state, [request.key]: lease });
      return view(lease);
    },
    async get(key) {
      const lease = load()[key];
      return lease && view(lease);
    },
    async release(key) {
      const state = load();
      if (!state[key]) return;
      const { [key]: _gone, ...rest } = state;
      save(rest);
    },
  };
}
