import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledSheet, HETZNER_SKUS } from "@hangar/pricing";
import { fakeDockerCli } from "@hangar/vm/testing";
import type { FirewallRule, HcloudDatacenter, HcloudNetwork, HcloudPricing, HcloudServer, HcloudServerType, HcloudSshKey, HcloudVolume } from "./api.ts";
import { ed25519FromSeed } from "./keys.ts";
import { HELPERS_MARK } from "./scripts.ts";

/**
 * A fake Hetzner Cloud for tests: one HTTP server on loopback answering the hcloud API's calls this provider makes,
 * in its JSON shapes, with its error codes, pagination, label selectors and RateLimit headers.
 *
 * Its servers are directories: once a server is running, the fake runs the helpers part of its real user data
 * (scripts.ts, after HELPERS_MARK) there, with the server's own host key and the authorized keys Hetzner would
 * have written. A fake `ssh` (fake-ssh.ts) then reaches them at their fake addresses (127.88.x.y, which loopback
 * answers), checking the host key and the client's key as sshd does. The container engine is the fake docker CLI
 * or, with `docker: "real"`, this machine's Docker daemon. Volumes are directories too.
 */

export interface FakeHcloudOptions {
  token?: string;
  /** `real`: servers run containers on this machine's Docker daemon (named by the provider's prefix). */
  docker?: "fake" | "real";
  /** How long a server takes to boot, stop and go, and an action to finish. */
  stepMs?: number;
}

interface FakeServer {
  server: HcloudServer;
  dir: string;
  userData: string;
  sshKeys: number[];
  booted: boolean;
}

export interface FakeHcloud {
  url: string;
  token: string;
  /** The fake `ssh` to give the provider as sshBin. */
  sshBin: string;
  root: string;
  servers: Map<number, FakeServer>;
  volumes: Map<number, HcloudVolume>;
  sshKeys: Map<number, HcloudSshKey>;
  firewalls: Map<number, { id: number; name: string; labels: Record<string, string>; rules: FirewallRule[] }>;
  networks: Map<number, HcloudNetwork>;
  /** Every call as `METHOD /path` (no query), in order. */
  calls: string[];
  /** Locations where every server create answers resource_unavailable. */
  noCapacityIn: Set<string>;
  /** Server types no location can make now (left out of every datacenter's `available`). */
  unavailableTypes: Set<string>;
  /** The next this many calls answer 429. */
  throttle: number;
  /** What RateLimit-Remaining says (set by a test; the fake does not count). */
  remaining: number;
  /** Set: RateLimit-Reset says the budget is full this many seconds from now (default: one second per call missing). */
  resetAfter?: number | undefined;
  /** Set: writes answer 403 token_readonly. */
  readOnly: boolean;
  /** Set: the next server's host key is not the one its proof is for (a man in the middle). */
  swapHostKey: boolean;
  /** Set: Hetzner's error messages repeat this (what the provider must never relay). */
  errorEcho?: string | undefined;
  /** Set: every hangar-docker command on a server fails, printing this (the leak test's echo of a secret). */
  refuse(text: string | undefined): void;
  /** Where the fake docker keeps a server's inputs (tests read the secrets there). */
  inputsOf(serverId: number): string[];
  close(): Promise<void>;
}

const LOCATIONS: Record<string, { dc: string; zone: string }> = {
  fsn1: { dc: "fsn1-dc14", zone: "eu-central" },
  nbg1: { dc: "nbg1-dc3", zone: "eu-central" },
  hel1: { dc: "hel1-dc2", zone: "eu-central" },
  ash: { dc: "ash-dc1", zone: "us-east" },
  hil: { dc: "hil-dc1", zone: "us-west" },
  sin: { dc: "sin-dc1", zone: "ap-southeast" },
};

class Fault extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** A label selector's terms: `k=v`, `k!=v`, `k` (present) and `!k` (absent). */
const matches = (labels: Record<string, string>, selector: string | null) =>
  !selector ||
  selector.split(",").every((term) => {
    if (term.startsWith("!")) return !(term.slice(1) in labels);
    const not = /^([^!=]+)!=(.*)$/.exec(term);
    if (not) return labels[not[1]!] !== not[2];
    const eq = /^([^=]+)==?(.*)$/.exec(term);
    if (eq) return labels[eq[1]!] === eq[2];
    return term in labels;
  });

const LABEL = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)?$/;
const LABEL_KEY = /^(?:[a-z0-9.-]{1,253}\/)?[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,61}[A-Za-z0-9])?$/;

export async function startFakeHcloud(options: FakeHcloudOptions = {}): Promise<FakeHcloud> {
  const token = options.token ?? `fake-hcloud-token-${randomBytes(12).toString("hex")}`;
  const stepMs = options.stepMs ?? 30;
  const realDocker = options.docker === "real";
  const root = mkdtempSync(join(tmpdir(), "hz-fake-"));
  mkdirSync(join(root, "volumes"));
  mkdirSync(join(root, "servers"));
  const sshBin = join(root, "ssh");
  writeFileSync(sshBin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "fake-ssh.ts")}" "${root}" "$@"\n`);
  chmodSync(sshBin, 0o755);
  const servers = new Map<number, FakeServer>();
  const volumes = new Map<number, HcloudVolume>();
  const sshKeys = new Map<number, HcloudSshKey>();
  const firewalls = new Map<number, { id: number; name: string; labels: Record<string, string>; rules: FirewallRule[] }>();
  const networks = new Map<number, HcloudNetwork>();
  const actions = new Map<number, { id: number; command: string; status: "running" | "success" | "error"; error: null }>();
  const calls: string[] = [];
  let ids = 1000;
  let ips = 10;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms = stepMs) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };
  const action = (command: string) => {
    const a = { id: ++ids, command, status: "running" as "running" | "success", error: null };
    actions.set(a.id, a);
    later(() => (a.status = "success"));
    return a;
  };
  const created = () => new Date().toISOString();

  const types: HcloudServerType[] = HETZNER_SKUS.map((sku, n) => ({
    id: n + 1,
    name: sku.name,
    cores: sku.cpus,
    memory: sku.memoryGb,
    disk: 40,
    architecture: sku.arch === "arm64" ? "arm" : "x86",
    cpu_type: sku.name.startsWith("ccx") ? "dedicated" : "shared",
    deprecated: false,
    prices: Object.keys(LOCATIONS).flatMap((location) => {
      const price = bundledSheet("hetzner", location)?.compute[sku.name];
      return price ? [{ location, price_hourly: { net: String(price.onDemand), gross: String(price.onDemand * 1.19) }, price_monthly: { net: String(price.monthly), gross: String((price.monthly ?? 0) * 1.19) } }] : [];
    }),
  }));
  const datacenters = (): HcloudDatacenter[] =>
    Object.entries(LOCATIONS).map(([location, { dc, zone }], n) => {
      const supported = types.filter((t) => t.prices.some((p) => p.location === location)).map((t) => t.id);
      return { id: n + 1, name: dc, location: { name: location, network_zone: zone }, server_types: { supported, available: supported.filter((id) => !fake.unavailableTypes.has(types.find((t) => t.id === id)!.name)) } };
    });
  const pricing = (): HcloudPricing => {
    const fsn = bundledSheet("hetzner", "fsn1")!;
    return {
      currency: "EUR",
      vat_rate: "19.00",
      volume: { price_per_gb_month: { net: String(fsn.diskGbMonthly), gross: String(fsn.diskGbMonthly * 1.19) } },
      primary_ips: [{ type: "ipv4", prices: Object.keys(LOCATIONS).map((location) => ({ location, price_hourly: { net: "0.0008" }, price_monthly: { net: "0.5" } })) }],
      server_types: types.map((t) => ({ id: t.id, name: t.name, prices: t.prices.map((p) => ({ location: p.location, price_hourly: { net: p.price_hourly.net }, price_monthly: { net: p.price_monthly.net } })) })),
    };
  };

  // ---- servers: directories that boot by running the real user data's helper part ----
  const publish = () => {
    const table: Record<string, { dir: string; status: string; port: number }> = {};
    for (const s of servers.values()) {
      const entry = { dir: s.dir, status: s.booted ? s.server.status : "initializing", port: 22 };
      const v4 = s.server.public_net.ipv4?.ip;
      const v6 = s.server.public_net.ipv6?.ip.replace(/::\/64$/, "::1");
      if (v4) table[v4] = entry;
      if (v6) table[v6] = entry;
      for (const n of s.server.private_net) table[n.ip] = entry;
    }
    writeFileSync(join(root, "servers.json"), JSON.stringify(table));
  };
  const boot = (s: FakeServer) => {
    const bin = join(s.dir, "bin");
    const sshd = join(s.dir, "sshd");
    mkdirSync(bin, { recursive: true });
    mkdirSync(sshd, { recursive: true });
    // What cloud-init does before user data: host keys, and the project keys given at create in authorized_keys.
    const host = ed25519FromSeed(randomBytes(32), "root@fake");
    writeFileSync(join(sshd, "ssh_host_ed25519_key.pub"), `${host.publicKey}\n`);
    writeFileSync(join(s.dir, "auth"), s.sshKeys.map((id) => `${sshKeys.get(id)?.public_key ?? ""}\n`).join(""), { mode: 0o600 });
    // The engine: this machine's docker, or the fake CLI; rootless Podman's wrapper is for real servers.
    writeFileSync(join(bin, "hangar-docker"), realDocker ? `#!/bin/sh\nexec docker "$@"\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeDockerCli}" "$@"\n`);
    chmodSync(join(bin, "hangar-docker"), 0o755);
    const at = s.userData.indexOf(HELPERS_MARK);
    // A server with no helpers (the NAT server): nothing of Hangar's runs there.
    if (at < 0) {
      s.booted = true;
      return;
    }
    const done = spawnSync("sh", ["-c", `set -eu\n${s.userData.slice(at)}`], { env: { ...process.env, HANGAR_BIN: bin, HANGAR_STATE: join(s.dir, "state"), HANGAR_SSHD: sshd, HANGAR_AUTH: join(s.dir, "auth") }, encoding: "utf8" });
    if (done.status !== 0) throw new Error(`the fake server's user data failed: ${done.stderr}`);
    if (fake.swapHostKey) {
      fake.swapHostKey = false;
      writeFileSync(join(sshd, "ssh_host_ed25519_key.pub"), `${ed25519FromSeed(randomBytes(32), "root@mitm").publicKey}\n`);
    }
    s.booted = true;
  };
  const containersOf = (s: FakeServer, action: "stop" | "remove") => {
    const env = s.server.labels["hangar-env"];
    if (realDocker) {
      const prefix = `${s.server.labels["hangar-provider"]}-`;
      const names = spawnSync("docker", ["ps", "-a", "--format", "{{.ID}} {{.Names}}"], { encoding: "utf8" })
        .stdout.split("\n")
        .map((line) => line.split(" "))
        .filter(([id, n]) => id && n?.startsWith(prefix) && n.endsWith(`-${env}`))
        .map(([id]) => id!);
      if (names.length) spawnSync("docker", action === "stop" ? ["stop", "-t", "2", ...names] : ["rm", "-fv", ...names], { stdio: "ignore" });
      return;
    }
    const file = join(s.dir, "state", "fake-docker.json");
    if (!existsSync(file)) return;
    if (action === "remove") return rmSync(file, { force: true });
    const containers = JSON.parse(readFileSync(file, "utf8")) as Record<string, { status: string; exitCode: number }>;
    for (const c of Object.values(containers)) Object.assign(c, { status: "exited", exitCode: 143 });
    writeFileSync(file, JSON.stringify(containers));
  };
  const setStatus = (s: FakeServer, status: HcloudServer["status"]) => {
    s.server.status = status;
    publish();
  };

  const page = <T>(items: T[], url: URL, key: string) => {
    const perPage = Math.min(50, Number(url.searchParams.get("per_page") ?? 25));
    const n = Number(url.searchParams.get("page") ?? 1);
    const slice = items.slice((n - 1) * perPage, n * perPage);
    return { [key]: slice, meta: { pagination: { page: n, per_page: perPage, total_entries: items.length, next_page: n * perPage < items.length ? n + 1 : null } } };
  };
  const listed = <T extends { name: string; labels: Record<string, string> }>(items: Iterable<T>, url: URL, key: string) => {
    const name = url.searchParams.get("name");
    const selector = url.searchParams.get("label_selector");
    return page(
      [...items].filter((item) => (name === null || item.name === name) && matches(item.labels, selector)),
      url,
      key,
    );
  };
  const labelsOk = (labels: unknown): Record<string, string> => {
    const out = (labels ?? {}) as Record<string, string>;
    for (const [k, v] of Object.entries(out)) if (!LABEL_KEY.test(k) || typeof v !== "string" || !LABEL.test(v)) throw new Fault("invalid_input", 400);
    return out;
  };
  const nameOk = (name: unknown) => {
    if (typeof name !== "string" || !NAME.test(name)) throw new Fault("invalid_input", 400);
    return name;
  };
  const unique = (name: string, items: Iterable<{ name: string }>) => {
    for (const item of items) if (item.name === name) throw new Fault("uniqueness_error", 409);
  };
  const get = <T>(map: Map<number, T>, id: string): T => {
    const item = map.get(Number(id));
    if (!item) throw new Fault("not_found", 404);
    return item;
  };

  const route = (method: string, url: URL, body: Record<string, unknown>): unknown => {
    const parts = url.pathname.replace(/^\/v1/, "").split("/").filter(Boolean);
    const [kind, id, sub, verb] = parts;
    const write = method !== "GET";
    if (write && fake.readOnly) throw new Fault("token_readonly", 403);
    switch (kind) {
      case "servers": {
        if (!id && method === "GET") return listed([...servers.values()].map((s) => s.server), url, "servers");
        if (!id && method === "POST") {
          const name = nameOk(body.name);
          unique(name, [...servers.values()].map((s) => s.server));
          const location = String(body.location);
          const type = types.find((t) => t.name === body.server_type);
          if (!LOCATIONS[location] || !type) throw new Fault("invalid_input", 400);
          if (!type.prices.some((p) => p.location === location)) throw new Fault("invalid_input", 400);
          if (fake.noCapacityIn.has(location) || fake.unavailableTypes.has(type.name)) throw new Fault("resource_unavailable", 412);
          const keys = (body.ssh_keys as number[]) ?? [];
          for (const key of keys) if (!sshKeys.has(key)) throw new Fault("not_found", 404);
          const attach = (body.volumes as number[] | undefined) ?? [];
          for (const v of attach) {
            const volume = volumes.get(v);
            if (!volume || volume.server !== null || volume.location.name !== location) throw new Fault(volume ? "invalid_input" : "not_found", volume ? 400 : 404);
          }
          const net = body.public_net as { enable_ipv4: boolean; enable_ipv6: boolean };
          const sid = ++ids;
          const n = ++ips;
          const server: HcloudServer = {
            id: sid,
            name,
            status: "initializing",
            created: created(),
            labels: labelsOk(body.labels),
            server_type: { name: type.name, architecture: type.architecture },
            datacenter: { name: LOCATIONS[location]!.dc, location: { name: location, network_zone: LOCATIONS[location]!.zone } },
            public_net: { ipv4: net.enable_ipv4 ? { ip: `127.88.${Math.floor(n / 250)}.${(n % 250) + 1}` } : null, ipv6: net.enable_ipv6 ? { ip: `2001:db8:0:${n.toString(16)}::/64` } : null, firewalls: ((body.firewalls as { firewall: number }[]) ?? []).map((f) => ({ id: f.firewall })) },
            private_net: ((body.networks as number[]) ?? []).map((network) => {
              const nw = get(networks, String(network));
              nw.servers.push(sid);
              return { network, ip: `${nw.ip_range.replace(/0\.0\/16$/, "")}${Math.floor(n / 250)}.${(n % 250) + 2}` };
            }),
            volumes: attach,
          };
          for (const v of attach) volumes.get(v)!.server = sid;
          const s: FakeServer = { server, dir: join(root, "servers", String(sid)), userData: String(body.user_data ?? ""), sshKeys: keys, booted: false };
          mkdirSync(s.dir, { recursive: true });
          servers.set(sid, s);
          publish();
          later(() => {
            if (!servers.has(sid)) return;
            setStatus(s, "starting");
            later(() => {
              if (!servers.has(sid)) return;
              s.server.status = "running";
              boot(s);
              publish();
            });
          });
          return { server, action: action("create_server"), root_password: null };
        }
        const s = get(servers, id!);
        if (!sub && method === "GET") return { server: s.server };
        if (!sub && method === "PUT") {
          if (body.labels !== undefined) s.server.labels = labelsOk(body.labels);
          if (body.name !== undefined) s.server.name = nameOk(body.name);
          return { server: s.server };
        }
        if (!sub && method === "DELETE") {
          setStatus(s, "deleting");
          const a = action("delete_server");
          later(() => {
            containersOf(s, "remove");
            servers.delete(s.server.id);
            for (const v of volumes.values()) if (v.server === s.server.id) v.server = null;
            for (const nw of networks.values()) nw.servers = nw.servers.filter((x) => x !== s.server.id);
            rmSync(s.dir, { recursive: true, force: true });
            publish();
          });
          return { action: a };
        }
        if (sub === "actions" && method === "POST") {
          if (verb === "poweroff" || verb === "shutdown") {
            if (s.server.status === "running") {
              setStatus(s, "stopping");
              later(() => {
                containersOf(s, "stop");
                setStatus(s, "off");
              });
            }
            return { action: action(verb) };
          }
          if (verb === "poweron") {
            if (s.server.status === "off") {
              setStatus(s, "starting");
              later(() => setStatus(s, "running"));
            }
            return { action: action(verb) };
          }
        }
        throw new Fault("not_found", 404);
      }
      case "volumes": {
        if (!id && method === "GET") return listed(volumes.values(), url, "volumes");
        if (!id && method === "POST") {
          const name = nameOk(body.name);
          unique(name, volumes.values());
          const size = Number(body.size);
          if (!(size >= 10) || !LOCATIONS[String(body.location)]) throw new Fault("invalid_input", 400);
          const volume: HcloudVolume = { id: ++ids, name, status: "creating", server: null, size, location: { name: String(body.location) }, labels: labelsOk(body.labels), created: created() };
          volumes.set(volume.id, volume);
          mkdirSync(join(root, "volumes", String(volume.id)));
          later(() => (volume.status = "available"));
          return { volume, action: action("create_volume") };
        }
        const volume = get(volumes, id!);
        if (!sub && method === "GET") return { volume };
        if (!sub && method === "PUT") {
          if (body.labels !== undefined) volume.labels = labelsOk(body.labels);
          return { volume };
        }
        if (!sub && method === "DELETE") {
          if (volume.server !== null) throw new Fault("locked", 423);
          volumes.delete(volume.id);
          rmSync(join(root, "volumes", String(volume.id)), { recursive: true, force: true });
          return {};
        }
        if (sub === "actions" && verb === "detach") {
          volume.server = null;
          return { action: action("detach_volume") };
        }
        if (sub === "actions" && verb === "attach") {
          volume.server = Number(body.server);
          return { action: action("attach_volume") };
        }
        throw new Fault("not_found", 404);
      }
      case "ssh_keys": {
        if (!id && method === "GET") return listed(sshKeys.values(), url, "ssh_keys");
        if (!id && method === "POST") {
          const name = nameOk(body.name);
          unique(name, sshKeys.values());
          const publicKey = String(body.public_key ?? "");
          const blob = publicKey.split(/\s+/)[1];
          if (!/^ssh-ed25519 [A-Za-z0-9+/=]+/.test(publicKey)) throw new Fault("invalid_input", 400);
          for (const k of sshKeys.values()) if (k.public_key.split(/\s+/)[1] === blob) throw new Fault("uniqueness_error", 409);
          const key: HcloudSshKey = { id: ++ids, name, fingerprint: createHash("md5").update(Buffer.from(blob!, "base64")).digest("hex"), public_key: publicKey, labels: labelsOk(body.labels), created: created() };
          sshKeys.set(key.id, key);
          return { ssh_key: key };
        }
        const key = get(sshKeys, id!);
        if (method === "GET") return { ssh_key: key };
        if (method === "PUT") {
          if (body.name !== undefined) {
            const name = nameOk(body.name);
            if (name !== key.name) unique(name, sshKeys.values());
            key.name = name;
          }
          if (body.labels !== undefined) key.labels = labelsOk(body.labels);
          return { ssh_key: key };
        }
        if (method === "DELETE") {
          sshKeys.delete(key.id);
          return {};
        }
        throw new Fault("not_found", 404);
      }
      case "firewalls": {
        if (!id && method === "GET") return listed(firewalls.values(), url, "firewalls");
        if (!id && method === "POST") {
          const name = nameOk(body.name);
          unique(name, firewalls.values());
          const firewall = { id: ++ids, name, labels: labelsOk(body.labels), rules: (body.rules as FirewallRule[]) ?? [], applied_to: [] };
          firewalls.set(firewall.id, firewall);
          return { firewall };
        }
        const firewall = get(firewalls, id!);
        if (sub === "actions" && verb === "set_rules") {
          firewall.rules = (body.rules as FirewallRule[]) ?? [];
          return { actions: [action("set_firewall_rules")] };
        }
        if (method === "GET") return { firewall };
        if (method === "DELETE") {
          firewalls.delete(firewall.id);
          return {};
        }
        throw new Fault("not_found", 404);
      }
      case "networks": {
        if (!id && method === "GET") return listed(networks.values(), url, "networks");
        if (!id && method === "POST") {
          const name = nameOk(body.name);
          unique(name, networks.values());
          const range = String(body.ip_range);
          const network: HcloudNetwork = { id: ++ids, name, ip_range: range, labels: labelsOk(body.labels), subnets: ((body.subnets as { ip_range: string; network_zone: string }[]) ?? []).map((s) => ({ type: "cloud", ip_range: s.ip_range, network_zone: s.network_zone, gateway: range.replace(/0\.0\/16$/, "0.1") })), routes: [], servers: [] };
          networks.set(network.id, network);
          return { network };
        }
        const network = get(networks, id!);
        if (sub === "actions" && verb === "add_route") {
          if (network.routes.some((r) => r.destination === body.destination)) throw new Fault("uniqueness_error", 409);
          network.routes.push({ destination: String(body.destination), gateway: String(body.gateway) });
          return { action: action("add_route") };
        }
        if (sub === "actions" && verb === "delete_route") {
          network.routes = network.routes.filter((r) => !(r.destination === body.destination && r.gateway === body.gateway));
          return { action: action("delete_route") };
        }
        if (method === "GET") return { network };
        if (method === "DELETE") {
          networks.delete(network.id);
          return {};
        }
        throw new Fault("not_found", 404);
      }
      case "actions":
        return { action: get(actions, id!) };
      case "server_types":
        return page(types, url, "server_types");
      case "datacenters":
        return page(datacenters(), url, "datacenters");
      case "pricing":
        return { pricing: pricing() };
      case "primary_ips":
        return page(
          [...servers.values()].filter((s) => s.server.public_net.ipv4).map((s) => ({ id: s.server.id + 1_000_000, type: "ipv4", assignee_id: s.server.id })),
          url,
          "primary_ips",
        );
    }
    throw new Fault("not_found", 404);
  };

  const answer = async (req: IncomingMessage): Promise<{ status: number; body: string }> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url!, `http://${req.headers.host}`);
    calls.push(`${req.method} ${url.pathname.replace(/^\/v1/, "")}`);
    if (req.headers.authorization !== `Bearer ${token}`) return { status: 401, body: JSON.stringify({ error: { code: "unauthorized", message: `unable to authenticate${fake.errorEcho ? ` ${fake.errorEcho}` : ""}` } }) };
    if (fake.throttle > 0) {
      fake.throttle--;
      return { status: 429, body: JSON.stringify({ error: { code: "rate_limit_exceeded", message: "limit of 3600 requests per hour reached" } }) };
    }
    try {
      const out = route(req.method!, url, text ? (JSON.parse(text) as Record<string, unknown>) : {});
      return { status: req.method === "POST" && !url.pathname.includes("/actions/") ? 201 : 200, body: JSON.stringify(out) };
    } catch (error) {
      const fault = error instanceof Fault ? error : new Fault("server_error", 500);
      if (!(error instanceof Fault)) console.error(error);
      // Hetzner's message, which the provider must never relay: a marker the leak test looks for.
      return { status: fault.status, body: JSON.stringify({ error: { code: fault.code, message: `fake hetzner says: ${fault.code} for ${url.pathname}${fake.errorEcho ? ` ${fake.errorEcho}` : ""}`, details: {} } }) };
    }
  };

  const server: Server = createServer((req, res) => {
    answer(req).then(
      (out) =>
        res
          .writeHead(out.status, {
            "content-type": "application/json",
            "ratelimit-limit": "3600",
            "ratelimit-remaining": String(fake.remaining),
            "ratelimit-reset": String(Math.floor(Date.now() / 1000) + (fake.resetAfter ?? 3600 - fake.remaining)),
          })
          .end(out.body),
      (error: unknown) => res.writeHead(500).end(String(error)),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  publish();

  const fake: FakeHcloud = {
    url,
    token,
    sshBin,
    root,
    servers,
    volumes,
    sshKeys,
    firewalls,
    networks,
    calls,
    noCapacityIn: new Set(),
    unavailableTypes: new Set(),
    throttle: 0,
    remaining: 3600,
    readOnly: false,
    swapHostKey: false,
    refuse(text) {
      if (text === undefined) rmSync(join(root, "refuses"), { force: true });
      else writeFileSync(join(root, "refuses"), text);
    },
    inputsOf(serverId) {
      const dir = join(root, "servers", String(serverId), "state", "inputs");
      if (!existsSync(dir)) return [];
      return readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8"));
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      if (realDocker) for (const s of servers.values()) containersOf(s, "remove");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return fake;
}
