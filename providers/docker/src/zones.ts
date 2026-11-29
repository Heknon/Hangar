import { parse as parseYaml, stringify as toYaml } from "yaml";
import { computeSize, HangarError, type ParsedRequest, type VerbResponseInput, type ZoneApp } from "@hangar/protocol";
import { parseSize } from "@hangar/core";
import type { RunResult } from "./runner.ts";

/**
 * `compose` zones: a Docker network of the zone's own, the environment's container joined to it, and apps
 * that are compose projects Hangar brings up on it. Hangar is the only writer: an app is one compose
 * project (`<prefix>-z-<id>-<app>`), and removing it is `compose down -v` of exactly that project.
 *
 * Compose files are checked before anything runs: services may not publish ports, mount the host, run
 * privileged, take host namespaces or devices, or build images; named volumes only. Each service is capped
 * at the zone's CPU and memory.
 */

export interface ComposeZoneDeps {
  run: (argv: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<RunResult>;
  prefix: string;
  containerName: (envId: string) => string;
  now: () => number;
}

const ZONE = "dev.hangar.zone";
const ZONE_ENV = "dev.hangar.zone-env";
const ZONE_SIZE = "dev.hangar.zone-size";
const APP = "dev.hangar.app";

/** Service keys a zone app may use; anything else (ports, privileged, network_mode, devices, build…) is refused. */
const SERVICE_KEYS = new Set([
  "image", "command", "entrypoint", "environment", "working_dir", "user", "healthcheck", "depends_on", "restart",
  "expose", "labels", "deploy", "cpus", "mem_limit", "volumes", "tmpfs", "stop_grace_period", "stop_signal", "init",
  "hostname", "read_only", "shm_size", "ulimits", "logging",
]);
const TOP_KEYS = new Set(["services", "volumes", "name", "version"]);

const DEFAULT_CPUS = 0.25;
const DEFAULT_MEMORY = 256e6;

/** What a prepared compose file may use at most: each service's cpus and memory, times its replicas. */
export function composeFootprint(prepared: string): { cpus: number; memory: number } {
  const doc = parseYaml(prepared) as { services: Record<string, { cpus: number; mem_limit: number; deploy?: { replicas?: number } }> };
  let cpus = 0;
  let memory = 0;
  for (const service of Object.values(doc.services)) {
    const copies = Number(service.deploy?.replicas ?? 1);
    cpus += service.cpus * copies;
    memory += service.mem_limit * copies;
  }
  return { cpus: Math.round(cpus * 1000) / 1000, memory };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (message: string): never => {
  throw new HangarError("policy_denied", message, { path: "manifest" });
};

/** Check a compose file and rewrite it for the zone: its network, labels and limits. */
export function prepareCompose(manifest: string, zone: { zoneId: string; envId: string; network: string; cpus: number; memory: string }, app: string): string {
  let doc: unknown;
  try {
    doc = parseYaml(manifest);
  } catch (error) {
    throw new HangarError("invalid_spec", `compose file: ${(error as Error).message.split("\n")[0]}`, { path: "manifest" });
  }
  if (!isObject(doc) || !isObject(doc.services) || !Object.keys(doc.services).length) throw new HangarError("invalid_spec", "a compose file needs services", { path: "manifest" });
  for (const key of Object.keys(doc)) if (!TOP_KEYS.has(key) && !key.startsWith("x-")) refuse(`compose key ${key} is not allowed in a zone (networks and host access are Hangar's)`);
  const memoryBytes = parseSize(zone.memory);
  const services: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(doc.services)) {
    if (!isObject(raw)) throw new HangarError("invalid_spec", `service ${name} is not a mapping`, { path: "manifest" });
    for (const key of Object.keys(raw)) if (!SERVICE_KEYS.has(key)) refuse(`service ${name}: ${key} is not allowed in a zone`);
    if (typeof raw.image !== "string") throw new HangarError("invalid_spec", `service ${name} needs an image (zones do not build)`, { path: "manifest" });
    for (const volume of (raw.volumes as unknown[] | undefined) ?? []) {
      const source = typeof volume === "string" ? volume.split(":")[0]! : isObject(volume) ? (volume.type === "volume" || volume.type === undefined ? String(volume.source ?? "") : "") : "";
      if (!source || /[/.~]/.test(source[0]!) || source.includes("/")) refuse(`service ${name}: only named volumes, not host paths (${typeof volume === "string" ? volume : JSON.stringify(volume)})`);
    }
    const deploy = isObject(raw.deploy) ? raw.deploy : undefined;
    if (deploy) for (const key of Object.keys(deploy)) if (key !== "resources" && key !== "replicas") refuse(`service ${name}: deploy.${key} is not allowed in a zone`);
    // Services that say nothing get modest defaults (as on Kubernetes), not the whole zone.
    const cpus = Math.min(Number(raw.cpus ?? DEFAULT_CPUS), zone.cpus);
    const asked = raw.mem_limit === undefined ? undefined : typeof raw.mem_limit === "number" ? raw.mem_limit : parseSize(String(raw.mem_limit).replace(/([kmgt])$/i, "$1b"));
    const memory = Math.min(asked ?? DEFAULT_MEMORY, memoryBytes);
    const { deploy: _, ...rest } = raw;
    services[name] = {
      ...rest,
      ...(deploy?.replicas !== undefined ? { deploy: { replicas: deploy.replicas } } : {}),
      cpus,
      mem_limit: Math.floor(memory),
      labels: { ...(isObject(raw.labels) ? raw.labels : {}), [ZONE]: zone.zoneId, [ZONE_ENV]: zone.envId, [APP]: app },
      networks: ["zone"],
    };
  }
  const volumes: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(isObject(doc.volumes) ? doc.volumes : {})) {
    if (raw !== null && isObject(raw) && (raw.driver_opts !== undefined || raw.external !== undefined || (raw.driver !== undefined && raw.driver !== "local"))) {
      refuse(`volume ${name}: driver options and external volumes are not allowed in a zone`);
    }
    volumes[name] = { labels: { [ZONE]: zone.zoneId, [APP]: app } };
  }
  return toYaml({ services, ...(Object.keys(volumes).length ? { volumes } : {}), networks: { zone: { name: zone.network, external: true } } });
}

export function composeZoneHandlers({ run, prefix, containerName, now }: ComposeZoneDeps) {
  const network = (zoneId: string) => `${prefix}-z-${zoneId.replace(/^z-/, "")}`;
  const project = (zoneId: string, app: string) => `${network(zoneId)}-${app}`;
  const must = async (what: string, argv: string[], opts: { stdin?: string; timeoutMs?: number } = {}) => {
    const r = await run(argv, opts);
    if (r.code !== 0) throw new HangarError("backend_unavailable", `${what}: ${(r.stderr.trim() || r.stdout.trim()).split("\n").slice(-3).join(" | ")}`);
    return r.stdout;
  };

  const inspectZone = async (zoneId: string): Promise<{ envId: string; cpus: number; memory: string } | undefined> => {
    const r = await run(["network", "inspect", network(zoneId), "--format", "{{json .Labels}}"]);
    if (r.code !== 0) return undefined;
    const labels = JSON.parse(r.stdout.trim() || "{}") as Record<string, string>;
    const size = JSON.parse(labels[ZONE_SIZE] ?? "{}") as { cpus?: number; memory?: string };
    return { envId: labels[ZONE_ENV] ?? "", cpus: size.cpus ?? 1, memory: size.memory ?? "1gb" };
  };
  const mustZone = async (zoneId: string) => {
    const zone = await inspectZone(zoneId);
    if (!zone) throw new HangarError("not_found", `zone ${zoneId} not found`);
    return zone;
  };

  /** Compose projects of this zone, by app name. */
  const appNames = async (zoneId: string): Promise<string[]> => {
    const out = await must("docker compose ls", ["compose", "ls", "-a", "--format", "json", "--filter", `name=${network(zoneId)}-`]);
    const list = JSON.parse(out.trim() || "[]") as { Name: string }[];
    const head = `${network(zoneId)}-`;
    return list.map((p) => p.Name).filter((n) => n.startsWith(head)).map((n) => n.slice(head.length)).sort();
  };

  const view = async (zoneId: string, app: string): Promise<ZoneApp> => {
    const out = await must("docker compose ps", ["compose", "-p", project(zoneId, app), "ps", "-a", "--format", "json"]);
    const text = out.trim();
    const rows = (text.startsWith("[") ? JSON.parse(text) : text.split("\n").filter(Boolean).map((line) => JSON.parse(line))) as { Service: string; Name: string; State: string; Health?: string; Status?: string; CreatedAt?: string }[];
    const objects = rows.map((r) => ({
      kind: "Service",
      name: r.Service,
      ready: r.State === "running" && (!r.Health || r.Health === "healthy"),
      status: r.Health ? `${r.State} (${r.Health})` : r.State,
    }));
    const broken = rows.find((r) => r.State === "exited" || r.State === "dead" || r.State === "restarting" || r.Health === "unhealthy");
    return {
      name: app,
      state: broken ? "degraded" : objects.length && objects.every((o) => o.ready) ? "ready" : "deploying",
      objects,
      deployedAt: rows[0]?.CreatedAt ? new Date(rows[0].CreatedAt.replace(/ [A-Z]{3,4}$/, "")).toISOString() : new Date(now()).toISOString(),
      ...(broken ? { message: `${broken.Service} is ${broken.Health === "unhealthy" ? "unhealthy" : broken.State}` } : {}),
    };
  };

  const removeApp = async (zoneId: string, app: string) => {
    await must("docker compose down", ["compose", "-p", project(zoneId, app), "down", "-v", "--remove-orphans", "--timeout", "10"], { timeoutMs: 120_000 });
  };

  return {
    async zoneCreate({ zoneId, envId, target, size }: ParsedRequest<"zoneCreate">): Promise<VerbResponseInput<"zoneCreate">> {
      if (target.mode !== "dynamic") throw new HangarError("unsupported_field", "compose zones are always a network of their own (no fixed target)", { path: "zones" });
      computeSize(size, "compose");
      const name = network(zoneId);
      if (!(await inspectZone(zoneId))) {
        await must("docker network create", ["network", "create", "--label", `${ZONE}=${zoneId}`, "--label", `${ZONE_ENV}=${envId}`, "--label", `${ZONE_SIZE}=${JSON.stringify(size)}`, name]);
      }
      // The environment reaches the zone's services by name; containers keep their networks across stop and start.
      const connected = await run(["network", "connect", name, containerName(envId)]);
      const warnings = connected.code !== 0 && !/already exists/.test(connected.stderr) ? [`the environment is not connected to the zone's network yet: ${connected.stderr.trim()}`] : [];
      return { zoneId, handle: name, state: "ready", warnings };
    },

    async zoneResize({ zoneId, size }: ParsedRequest<"zoneResize">): Promise<VerbResponseInput<"zoneResize">> {
      await mustZone(zoneId);
      // Docker cannot relabel a network; the size applies to the next deploy of each app.
      throw new HangarError("unsupported_field", `compose zones cannot be resized in place; release ${zoneId} and request one with ${size.cpus} CPUs and ${size.memory}`, { path: "size" });
    },

    async zoneDelete({ zoneId }: ParsedRequest<"zoneDelete">): Promise<VerbResponseInput<"zoneDelete">> {
      const zone = await inspectZone(zoneId);
      if (!zone) return { state: "deleted" };
      const removed: string[] = [];
      for (const app of await appNames(zoneId)) {
        await removeApp(zoneId, app);
        removed.push(app);
      }
      await run(["network", "disconnect", "--force", network(zoneId), containerName(zone.envId)]);
      await must("docker network rm", ["network", "rm", network(zoneId)]);
      return { state: "deleted", removed };
    },

    async zoneStatus({ zoneId }: ParsedRequest<"zoneStatus">): Promise<VerbResponseInput<"zoneStatus">> {
      return (await inspectZone(zoneId)) ? { zoneId, state: "ready", handle: network(zoneId) } : { zoneId, state: "deleted" };
    },

    async zoneCredentials({ zoneId }: ParsedRequest<"zoneCredentials">): Promise<VerbResponseInput<"zoneCredentials">> {
      await mustZone(zoneId);
      return {
        kind: "network",
        network: network(zoneId),
        message: `This environment is on the zone's network ${network(zoneId)}: reach each service by its name (e.g. http://api:8080). Use hangar zone apps and logs to see them.`,
      };
    },

    async zoneDeploy({ zoneId, app, manifest }: ParsedRequest<"zoneDeploy">): Promise<VerbResponseInput<"zoneDeploy">> {
      const zone = await mustZone(zoneId);
      const file = prepareCompose(manifest, { zoneId, envId: zone.envId, network: network(zoneId), cpus: zone.cpus, memory: zone.memory }, app);
      // Hangar is the only writer, so it holds the zone to its size: this app plus every other app's containers.
      const mine = composeFootprint(file);
      const ids = (await must("docker ps", ["ps", "-aq", "--filter", `label=${ZONE}=${zoneId}`])).split("\n").filter(Boolean);
      let cpus = mine.cpus;
      let memory = mine.memory;
      if (ids.length) {
        const rows = (await must("docker inspect", ["inspect", "-f", '{{index .Config.Labels "dev.hangar.app"}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}', ...ids])).split("\n").filter(Boolean);
        for (const row of rows) {
          const [owner, nano, bytes] = row.trim().split(" ");
          if (owner === app) continue;
          cpus += Number(nano) / 1e9;
          memory += Number(bytes);
        }
      }
      cpus = Math.round(cpus * 1000) / 1000;
      if (cpus > zone.cpus || memory > parseSize(zone.memory)) {
        throw new HangarError("quota_exceeded", `the zone holds ${zone.cpus} CPUs and ${zone.memory}; with this app its apps would need ${cpus} CPUs and ${Math.ceil(memory / 1e6)}MB. Lower cpus/mem_limit or replicas, or request a bigger zone`, { path: "manifest" });
      }
      await must("docker compose up", ["compose", "-p", project(zoneId, app), "-f", "-", "up", "-d", "--remove-orphans", "--quiet-pull"], { stdin: file, timeoutMs: 10 * 60_000 });
      return view(zoneId, app);
    },

    async zoneApps({ zoneId }: ParsedRequest<"zoneApps">): Promise<VerbResponseInput<"zoneApps">> {
      await mustZone(zoneId);
      return { items: await Promise.all((await appNames(zoneId)).map((app) => view(zoneId, app))) };
    },

    async zoneRemoveApp({ zoneId, app }: ParsedRequest<"zoneRemoveApp">): Promise<VerbResponseInput<"zoneRemoveApp">> {
      await mustZone(zoneId);
      if (!(await appNames(zoneId)).includes(app)) return { removed: [] };
      const services = (await view(zoneId, app)).objects.map((o) => `Service/${o.name}`);
      await removeApp(zoneId, app);
      return { removed: services };
    },

    async zoneLogs({ zoneId, app, tail }: ParsedRequest<"zoneLogs">): Promise<VerbResponseInput<"zoneLogs">> {
      await mustZone(zoneId);
      const out = await must("docker compose logs", ["compose", "-p", project(zoneId, app), "logs", "--no-color", "--tail", String(tail)]);
      const bySource = new Map<string, string[]>();
      for (const line of out.split("\n").filter(Boolean)) {
        const match = /^(\S+)\s+\|\s?(.*)$/.exec(line);
        const source = match?.[1] ?? app;
        bySource.set(source, [...(bySource.get(source) ?? []), match?.[2] ?? line]);
      }
      // Every service is a source, quiet ones too: "no output yet" is not "nothing running".
      const services = (await view(zoneId, app)).objects.map((o) => o.name);
      const sources = new Map<string, string[]>();
      for (const service of services) sources.set(service, []);
      for (const [source, lines] of bySource) {
        const service = services.find((name) => source === name || source.startsWith(`${name}-`) || source.includes(`-${name}-`)) ?? source;
        sources.set(service, [...(sources.get(service) ?? []), ...lines]);
      }
      return { sources: [...sources].map(([source, lines]) => ({ source, lines })) };
    },
  };
}
