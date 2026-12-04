import { fetchTransport, type Transport } from "@hangar/aws";
import { HangarError } from "@hangar/protocol";

/**
 * A small client for the Hetzner Cloud API (https://docs.hetzner.cloud), written from its documentation:
 *
 * - Every call is `Authorization: Bearer <project token>` to https://api.hetzner.cloud/v1; bodies are JSON.
 * - Errors answer `{ "error": { "code": "...", "message": "..." } }` with an HTTP status; the codes this provider
 *   reads are `not_found`, `uniqueness_error`, `resource_unavailable` (no capacity for a type in a location),
 *   `resource_limit_exceeded` (the project's limits), `rate_limit_exceeded`, `unauthorized`, `forbidden` and
 *   `token_readonly`, `conflict` and `locked` (another action is running on the resource).
 * - Lists are paginated (`?page=&per_page=`, at most 50 per page; `meta.pagination.next_page`), and take a
 *   `label_selector` (`k=v,k2`) and `name`.
 * - Each project may make 3600 requests an hour; answers carry `RateLimit-Limit`, `RateLimit-Remaining` and
 *   `RateLimit-Reset` (a Unix time when the budget is full again; it refills by one each second). Over it, 429.
 * - Changes that take time answer an action (`{ id, status: running | success | error, error }`), read at
 *   GET /actions/{id}.
 *
 * Only the error's code ever reaches a message: Hetzner's own words stay out of status and logs.
 */

export interface HcloudServer {
  id: number;
  name: string;
  status: "initializing" | "starting" | "running" | "stopping" | "off" | "deleting" | "migrating" | "rebuilding" | "unknown";
  created: string;
  labels: Record<string, string>;
  server_type: { name: string; architecture?: string };
  datacenter: { name: string; location: { name: string; network_zone?: string } };
  public_net: { ipv4: { ip: string } | null; ipv6: { ip: string } | null; firewalls?: { id: number }[] };
  private_net: { network: number; ip: string }[];
  volumes: number[];
}

export interface HcloudVolume {
  id: number;
  name: string;
  status: "creating" | "available";
  server: number | null;
  size: number;
  location: { name: string };
  labels: Record<string, string>;
  linux_device?: string;
  created: string;
}

export interface HcloudSshKey {
  id: number;
  name: string;
  fingerprint: string;
  public_key: string;
  labels: Record<string, string>;
  created: string;
}

export interface FirewallRule {
  direction: "in" | "out";
  protocol: "tcp" | "udp" | "icmp" | "esp" | "gre";
  port?: string;
  source_ips?: string[];
  destination_ips?: string[];
  description?: string;
}

export interface HcloudFirewall {
  id: number;
  name: string;
  labels: Record<string, string>;
  rules: FirewallRule[];
  applied_to: { type: "server" | "label_selector"; server?: { id: number }; label_selector?: { selector: string } }[];
}

export interface HcloudNetwork {
  id: number;
  name: string;
  ip_range: string;
  subnets: { type: string; ip_range: string; network_zone: string; gateway: string }[];
  routes: { destination: string; gateway: string }[];
  servers: number[];
  labels: Record<string, string>;
}

export interface HcloudAction {
  id: number;
  command: string;
  status: "running" | "success" | "error";
  error: { code: string; message: string } | null;
}

export interface HcloudServerType {
  id: number;
  name: string;
  cores: number;
  memory: number;
  disk: number;
  architecture: "x86" | "arm";
  cpu_type: "shared" | "dedicated";
  deprecated?: boolean | null;
  deprecation?: unknown;
  prices: { location: string; price_hourly: { net: string; gross: string }; price_monthly: { net: string; gross: string } }[];
}

export interface HcloudDatacenter {
  id: number;
  name: string;
  location: { name: string; network_zone: string };
  server_types: { supported: number[]; available: number[]; available_for_migration?: number[] };
}

export interface HcloudPricing {
  currency: string;
  vat_rate: string;
  volume: { price_per_gb_month: { net: string; gross: string } };
  primary_ips: { type: "ipv4" | "ipv6"; prices: { location: string; price_hourly: { net: string }; price_monthly: { net: string } }[] }[];
  server_types: { id: number; name: string; prices: { location: string; price_hourly: { net: string }; price_monthly: { net: string } }[] }[];
}

const TOKEN_REFUSED = new Set(["unauthorized", "forbidden", "token_readonly"]);
const TRANSIENT = new Set(["conflict", "locked", "rate_limit_exceeded", "timeout", "server_error", "service_error", "maintenance", "unavailable"]);

/**
 * An error Hetzner answered: its code (`hcloud`) and HTTP status. Hetzner's own message is never kept, so this
 * error's message, which reaches status, answers and logs wherever it travels, is built from the code alone. As a
 * HangarError it says what kind of failure it is: the project's limits, the token refused, or Hetzner unavailable.
 */
export class HcloudError extends HangarError {
  readonly hcloud: string;
  readonly status: number;
  constructor(code: string, status: number) {
    const refused = TOKEN_REFUSED.has(code);
    super(
      code === "resource_limit_exceeded" ? "quota_exceeded" : "backend_unavailable",
      // Error answers are scrubbed of words like "token", so the message says "API key" (Hetzner's own name for it is
      // API token) and the refusal's kind in words of its own.
      code === "unauthorized"
        ? "Hetzner refused the provider's API key (it is wrong, revoked or expired): make a new one in the project's Security page and update the provider"
        : refused
          ? "Hetzner refused a change: the provider's API key is read-only; make a Read & Write one in the project's Security page and update the provider"
          : `Hetzner answered ${code} (HTTP ${status})`,
      { retryable: !refused && (status >= 500 || TRANSIENT.has(code)) },
    );
    this.name = "HcloudError";
    this.hcloud = code;
    this.status = status;
  }
}

export const isHcloudError = (error: unknown, ...codes: string[]): error is HcloudError => error instanceof HcloudError && (codes.length === 0 || codes.includes(error.hcloud));

export interface HcloudClientOptions {
  token: string;
  endpoint: string;
  /** The transport for every call: the broker's goes through its outbound guard. */
  transport?: Transport;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Calls held back for the rate limit (a test's counter). */
  onWait?: (ms: number) => void;
}

/** The rate limit as the last answer said it: how many calls are left, and when the budget is full again. */
export interface RateState {
  limit: number;
  remaining: number;
  reset: number;
}

/** Below this many calls left, calls are spaced a second apart: the budget refills by one each second. */
const RESERVE = 60;
const READS = new Set(["GET"]);

export function hcloudClient(options: HcloudClientOptions) {
  const transport = options.transport ?? fetchTransport;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const base = options.endpoint.replace(/\/+$/, "");
  const rate: RateState = { limit: 3600, remaining: 3600, reset: 0 };
  let calls = 0;
  /** When the next held-back call may go: one queue for every call of this client. */
  let nextSlot = 0;
  /**
   * How long one call takes to come back: RateLimit-Reset is when the budget is full again, and it refills evenly
   * until then, so (reset - now) / (calls missing). A second when the answers said nothing usable.
   */
  const refillMs = () => {
    const missing = rate.limit - rate.remaining;
    const untilFull = rate.reset * 1000 - now();
    return missing > 0 && untilFull > 0 ? Math.min(60_000, Math.max(1000, Math.ceil(untilFull / missing))) : 1000;
  };
  /** Waits for this call's slot, at least `gap` after the slot before it. */
  const slot = async (gap: number) => {
    const at = Math.max(now(), nextSlot);
    nextSlot = at + gap;
    const wait = nextSlot - now();
    options.onWait?.(wait);
    await sleep(wait);
  };

  const remember = (headers: Record<string, string> | undefined) => {
    if (!headers) return;
    const get = (name: string) => {
      const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
      const value = key === undefined ? undefined : Number(headers[key]);
      return value !== undefined && Number.isFinite(value) ? value : undefined;
    };
    rate.limit = get("ratelimit-limit") ?? rate.limit;
    rate.remaining = get("ratelimit-remaining") ?? rate.remaining;
    rate.reset = get("ratelimit-reset") ?? rate.reset;
  };

  const request = async <T>(method: string, path: string, body?: unknown, query: Record<string, string | number | undefined> = {}): Promise<T> => {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    let backedOff = false;
    for (let attempt = 0; ; attempt++) {
      // Near the limit, one call per refill (a second), so status polling and the reaper never use it up. The slots
      // are shared: concurrent calls queue one behind another rather than all waking after the same sleep.
      if (!backedOff && rate.remaining < RESERVE) await slot(refillMs());
      backedOff = false;
      // Counted before the answer says so, so calls already in flight are part of the budget.
      rate.remaining = Math.max(0, rate.remaining - 1);
      calls++;
      let answer: { status: number; body: string; headers?: Record<string, string> };
      try {
        answer = await transport(url, {
          method,
          headers: { authorization: `Bearer ${options.token}`, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          timeoutMs: options.timeoutMs ?? 30_000,
        });
      } catch (error) {
        // Unreachable: reads are tried again; a write may have happened, and its caller decides.
        if (READS.has(method) && attempt < 2) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw new HangarError("backend_unavailable", "the Hetzner API could not be reached", { retryable: true, cause: error instanceof Error ? { name: error.name } : undefined });
      }
      remember(answer.headers);
      if (answer.status >= 200 && answer.status < 300) return (answer.body ? JSON.parse(answer.body) : {}) as T;
      let code = "unknown";
      try {
        code = (JSON.parse(answer.body) as { error?: { code?: string } }).error?.code ?? code;
      } catch {
        // Not JSON (a proxy's page): the status says enough.
      }
      if (!/^[a-z_]{1,64}$/.test(code)) code = "unknown";
      if ((answer.status === 429 || code === "rate_limit_exceeded") && attempt < 5) {
        // Back off until a call is free again, by RateLimit-Reset (when the budget is full; it refills evenly until
        // then) where that is later than the backoff. Every other call waits behind this one.
        rate.remaining = Math.min(rate.remaining, 0);
        await slot(Math.min(60_000, Math.max(1000 * 2 ** attempt, refillMs())));
        backedOff = true;
        continue;
      }
      if (answer.status >= 500 && READS.has(method) && attempt < 2) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      throw new HcloudError(code, answer.status);
    }
  };

  /** Every page of a list (50 a page, Hetzner's most). */
  const list = async <T>(path: string, key: string, query: Record<string, string | undefined> = {}): Promise<T[]> => {
    const items: T[] = [];
    for (let page = 1; page; ) {
      const answer = await request<Record<string, unknown> & { meta?: { pagination?: { next_page: number | null } } }>("GET", path, undefined, { ...query, page, per_page: 50 });
      items.push(...((answer[key] as T[] | undefined) ?? []));
      page = answer.meta?.pagination?.next_page ?? 0;
    }
    return items;
  };

  return { request, list, rate, calls: () => calls };
}
export type HcloudClient = ReturnType<typeof hcloudClient>;

const absent = async <T>(call: Promise<T>): Promise<T | undefined> => {
  try {
    return await call;
  } catch (error) {
    if (isHcloudError(error, "not_found")) return undefined;
    throw error;
  }
};

/** A label selector (`hangar-managed=true,hangar-env=env-1`). */
export const selector = (labels: Record<string, string | undefined>) =>
  Object.entries(labels)
    .map(([key, value]) => (value === undefined ? key : `${key}=${value}`))
    .join(",");

/** The calls the provider makes, each typed. */
export function hcloudApi(client: HcloudClient) {
  const { request, list } = client;
  return {
    client,
    servers: (labels: Record<string, string>) => list<HcloudServer>("/servers", "servers", { label_selector: selector(labels) }),
    serverByName: async (name: string) => (await list<HcloudServer>("/servers", "servers", { name }))[0],
    server: (id: number) => absent(request<{ server: HcloudServer }>("GET", `/servers/${id}`).then((a) => a.server)),
    createServer: (body: {
      name: string;
      server_type: string;
      location: string;
      image: string;
      ssh_keys: number[];
      user_data: string;
      labels: Record<string, string>;
      volumes?: number[];
      automount?: boolean;
      networks?: number[];
      firewalls?: { firewall: number }[];
      public_net: { enable_ipv4: boolean; enable_ipv6: boolean };
      start_after_create?: boolean;
    }) => request<{ server: HcloudServer; action: HcloudAction }>("POST", "/servers", body),
    deleteServer: (id: number) => absent(request<{ action: HcloudAction }>("DELETE", `/servers/${id}`).then((a) => a.action)),
    serverAction: (id: number, action: "poweron" | "poweroff" | "shutdown") => request<{ action: HcloudAction }>("POST", `/servers/${id}/actions/${action}`, {}).then((a) => a.action),
    labelServer: (id: number, labels: Record<string, string>) => request<{ server: HcloudServer }>("PUT", `/servers/${id}`, { labels }).then((a) => a.server),
    attachToNetwork: (id: number, network: number) => request<{ action: HcloudAction }>("POST", `/servers/${id}/actions/attach_to_network`, { network }).then((a) => a.action),

    volumes: (labels: Record<string, string>) => list<HcloudVolume>("/volumes", "volumes", { label_selector: selector(labels) }),
    volumeByName: async (name: string) => (await list<HcloudVolume>("/volumes", "volumes", { name }))[0],
    volume: (id: number) => absent(request<{ volume: HcloudVolume }>("GET", `/volumes/${id}`).then((a) => a.volume)),
    createVolume: (body: { name: string; size: number; location: string; labels: Record<string, string> }) => request<{ volume: HcloudVolume; action: HcloudAction }>("POST", "/volumes", body),
    attachVolume: (id: number, server: number) => request<{ action: HcloudAction }>("POST", `/volumes/${id}/actions/attach`, { server, automount: false }).then((a) => a.action),
    detachVolume: (id: number) => request<{ action: HcloudAction }>("POST", `/volumes/${id}/actions/detach`, {}).then((a) => a.action),
    deleteVolume: (id: number) => absent(request<unknown>("DELETE", `/volumes/${id}`)),
    labelVolume: (id: number, labels: Record<string, string>) => request<{ volume: HcloudVolume }>("PUT", `/volumes/${id}`, { labels }).then((a) => a.volume),

    sshKeys: (labels: Record<string, string>) => list<HcloudSshKey>("/ssh_keys", "ssh_keys", { label_selector: selector(labels) }),
    sshKeyByName: async (name: string) => (await list<HcloudSshKey>("/ssh_keys", "ssh_keys", { name }))[0],
    sshKey: (id: number) => absent(request<{ ssh_key: HcloudSshKey }>("GET", `/ssh_keys/${id}`).then((a) => a.ssh_key)),
    createSshKey: (body: { name: string; public_key: string; labels: Record<string, string> }) => request<{ ssh_key: HcloudSshKey }>("POST", "/ssh_keys", body).then((a) => a.ssh_key),
    updateSshKey: (id: number, body: { name?: string; labels?: Record<string, string> }) => request<{ ssh_key: HcloudSshKey }>("PUT", `/ssh_keys/${id}`, body).then((a) => a.ssh_key),
    deleteSshKey: (id: number) => absent(request<unknown>("DELETE", `/ssh_keys/${id}`)),

    firewallByName: async (name: string) => (await list<HcloudFirewall>("/firewalls", "firewalls", { name }))[0],
    createFirewall: (body: { name: string; labels: Record<string, string>; rules: FirewallRule[]; apply_to?: { type: "label_selector"; label_selector: { selector: string } }[] }) =>
      request<{ firewall: HcloudFirewall }>("POST", "/firewalls", body).then((a) => a.firewall),
    setFirewallRules: (id: number, rules: FirewallRule[]) => request<{ actions: HcloudAction[] }>("POST", `/firewalls/${id}/actions/set_rules`, { rules }),
    deleteFirewall: (id: number) => absent(request<unknown>("DELETE", `/firewalls/${id}`)),

    networkByName: async (name: string) => (await list<HcloudNetwork>("/networks", "networks", { name }))[0],
    createNetwork: (body: { name: string; ip_range: string; labels: Record<string, string>; subnets: { type: "cloud"; ip_range: string; network_zone: string }[] }) =>
      request<{ network: HcloudNetwork }>("POST", "/networks", body).then((a) => a.network),
    addRoute: (id: number, route: { destination: string; gateway: string }) => request<{ action: HcloudAction }>("POST", `/networks/${id}/actions/add_route`, route).then((a) => a.action),
    deleteRoute: (id: number, route: { destination: string; gateway: string }) => request<{ action: HcloudAction }>("POST", `/networks/${id}/actions/delete_route`, route).then((a) => a.action),
    deleteNetwork: (id: number) => absent(request<unknown>("DELETE", `/networks/${id}`)),

    action: (id: number) => request<{ action: HcloudAction }>("GET", `/actions/${id}`).then((a) => a.action),
    serverTypes: () => list<HcloudServerType>("/server_types", "server_types"),
    datacenters: () => list<HcloudDatacenter>("/datacenters", "datacenters"),
    pricing: () => request<{ pricing: HcloudPricing }>("GET", "/pricing").then((a) => a.pricing),
    primaryIps: () => list<{ id: number; type: string; assignee_id: number | null }>("/primary_ips", "primary_ips"),
  };
}
export type HcloudApi = ReturnType<typeof hcloudApi>;
