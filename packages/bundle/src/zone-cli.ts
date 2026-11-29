import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ErrorBody, HangarError, type ErrorCode } from "@hangar/protocol";

/**
 * `hangar zone`: how an agent inside an environment asks for zones (extra namespaces to deploy into, test
 * against or spread across). Requests within policy's limits are granted at once; beyond them they wait
 * for an approver. Output is JSON, one document per command.
 */

const USAGE = `usage: hangar zone <command> [options]

Deploy into a zone through Hangar, and Hangar removes everything you deployed when you remove the app or the
zone goes: it is the only writer there, so it knows every object. Your zone credentials can read, follow logs,
exec and port-forward, but not write.

  kinds                                  the kinds of zone this environment may ask for, their units and options
  list                                   this environment's zones
  request --reason TEXT [--kind KIND] [--cpus N] [--memory SIZE] [--pods N] [--unit NAME=N]...
          [--option NAME=VALUE]... [--namespace NS] [--duration 30h]
                                         ask for a zone (a namespace, a compose network, VMs, devices: see kinds);
                                         --duration declares long work up front, so it is approved before it starts
  get ID                                 one zone: state, checkpoint, pending approvals
  wait ID [--timeout 15m]                until the zone is ready, denied or released
  deploy ID APP --file FILE              deploy (create or update) an app: Kubernetes manifests for a namespace zone,
                                         a compose file for a compose zone; --file - reads stdin (e.g. helm template … |)
                                         objects a redeploy no longer lists are removed
  apps ID                                the zone's apps and the state of each object
  logs ID APP [--tail 200]               the app's logs
  remove ID APP                          remove the app: exactly what Hangar deployed for it
  connect ID [--out DIR]                 how to reach the zone: writes its kubeconfig, keys or other files under DIR
                                         (default ~/.hangar/zones/ID) and prints the variables to export; tokens
                                         expire, run it again (kubeconfig ID is the same command)
  resize ID --cpus N --memory SIZE --reason TEXT
  extend ID --by 4h --reason TEXT        answer the lifetime checkpoint (or move it ahead)
  touch ID [--for 2h]                    keep the zone after this environment goes idle (unattended jobs)
  release ID                             give the zone back

A zone in state "checkpoint" must be extended or released by checkpoint.respondBy, or it is released.`;

interface Access {
  url: string;
  token: string;
}

/** A command line the zone verbs cannot use; the hangar CLI shows it as a usage error (exit 2). */
export class ZoneUsageError extends Error {
  override name = "UsageError";
}

function access(): Access {
  const file = process.env.HANGAR_ACCESS_FILE ?? "/run/hangar/hangar-access.json";
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Access;
  } catch {
    throw new HangarError("unauthorized", `no broker credential at ${file}: zones are not available in this environment`);
  }
}

const BY_STATUS: Record<number, ErrorCode> = { 400: "invalid_spec", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "quota_exceeded" };

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, token } = access();
  let response: Response;
  try {
    response = await fetch(`${url.replace(/\/$/, "")}/v1/environment/zones${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new HangarError("backend_unavailable", `cannot reach Hangar at ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = (await response.json().catch(() => ({}))) as T & { error?: unknown };
  if (!response.ok) {
    // The API's error, with its code, so the CLI exits as for any other command (3 not found, 4 denied, 5 unavailable).
    const error = ErrorBody.safeParse(parsed.error);
    if (error.success) throw HangarError.from(error.data);
    throw new HangarError(BY_STATUS[response.status] ?? (response.status >= 500 ? "backend_unavailable" : "internal"), `${method} ${path} returned HTTP ${response.status}`);
  }
  return parsed;
}

type Credentials =
  | { kind: "kubeconfig"; kubeconfig: string; namespace: string; expiresAt: string }
  | { kind: "network"; network: string; message: string }
  | { kind: "env"; env: Record<string, string>; files: { path: string; content: string; mode?: number }[]; message?: string; expiresAt?: string };

/**
 * Put a zone's credentials where tools find them: files under the zone's directory (owner-only), and the
 * variables to export, with `${dir}` in a value standing for that directory.
 */
export function connect(zoneId: string, credentials: Credentials, outDir?: string): Record<string, unknown> {
  const dir = outDir ?? join(homedir(), ".hangar", "zones", zoneId);
  const write = (relative: string, content: string, mode = 0o600) => {
    if (relative.split("/").includes("..")) throw new Error(`refusing to write ${relative} outside ${dir}`);
    const path = join(dir, relative);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, content, { mode });
    chmodSync(path, mode);
    return path;
  };
  if (credentials.kind === "network") return { ...credentials };
  if (credentials.kind === "kubeconfig") {
    const path = write("kubeconfig", credentials.kubeconfig);
    return { dir, files: [path], env: { KUBECONFIG: path }, namespace: credentials.namespace, expiresAt: credentials.expiresAt, use: `export KUBECONFIG=${path}` };
  }
  const files = credentials.files.map((f) => write(f.path, f.content.replaceAll("${dir}", dir), f.mode ?? 0o600));
  const env = Object.fromEntries(Object.entries(credentials.env).map(([k, v]) => [k, v.replaceAll("${dir}", dir)]));
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  if (Object.keys(env).length) write("env.sh", `${Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`).join("\n")}\n`);
  return {
    dir,
    files,
    env,
    ...(credentials.message ? { message: credentials.message.replaceAll("${dir}", dir) } : {}),
    ...(credentials.expiresAt ? { expiresAt: credentials.expiresAt } : {}),
    ...(Object.keys(env).length ? { use: `. ${join(dir, "env.sh")}` } : {}),
  };
}

const durationMs = (d: string) => Number(d.slice(0, -1)) * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[d.slice(-1)]!;

/** Output goes through `io` (the hangar CLI passes its own), so a caller can capture it. */
export async function main(argv: string[], io: { out(text: string): void; err(text: string): void } = { out: (t) => void process.stdout.write(t), err: (t) => void process.stderr.write(t) }): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cpus: { type: "string" },
      memory: { type: "string" },
      pods: { type: "string" },
      kind: { type: "string" },
      unit: { type: "string", multiple: true },
      option: { type: "string", multiple: true },
      namespace: { type: "string" },
      duration: { type: "string" },
      reason: { type: "string" },
      by: { type: "string" },
      for: { type: "string" },
      timeout: { type: "string" },
      out: { type: "string" },
      file: { type: "string" },
      json: { type: "boolean" },
      tail: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, id, app] = positionals;
  const out = (value: unknown) => io.out(`${JSON.stringify(value, null, 2)}\n`);
  const pairs = (list: string[] | undefined, flag: string) =>
    Object.fromEntries(
      (list ?? []).map((pair) => {
        const at = pair.indexOf("=");
        if (at < 1) throw new ZoneUsageError(`--${flag} takes NAME=VALUE, not ${pair}`);
        return [pair.slice(0, at), pair.slice(at + 1)];
      }),
    );
  const size = () => {
    const units = Object.fromEntries(Object.entries(pairs(values.unit, "unit")).map(([k, v]) => [k, Number(v)]));
    const out = {
      ...(values.cpus ? { cpus: Number(values.cpus) } : {}),
      ...(values.memory ? { memory: values.memory } : {}),
      ...(values.pods ? { pods: Number(values.pods) } : {}),
      ...(Object.keys(units).length ? { units } : {}),
    };
    if (!Object.keys(out).length) throw new ZoneUsageError("a size needs --cpus and --memory, or --unit NAME=N (see hangar zone kinds)");
    return out;
  };
  const needId = () => {
    if (!id) throw new ZoneUsageError(`${command} needs a zone id`);
    return id;
  };
  switch (command) {
    case undefined:
    case "help":
      io.out(`${USAGE}\n`);
      return values.help || command === "help" ? 0 : 2;
    // kinds, list and apps print the API's items as a bare array, unlike the hangar CLI's own lists ({ items }):
    // agents in environments, and the e2e tests, already read zone output that way, and a zone page is never cut.
    case "kinds":
      return out((await call<{ items: unknown[] }>("GET", ":kinds")).items), 0;
    case "list":
      return out((await call<{ items: unknown[] }>("GET", "")).items), 0;
    case "request":
      if (!values.reason) throw new ZoneUsageError("--reason is required: an approver may read it");
      return (
        out(
          await call("POST", "", {
            size: size(),
            reason: values.reason,
            ...(values.kind ? { kind: values.kind } : {}),
            ...(values.option?.length ? { options: pairs(values.option, "option") } : {}),
            ...(values.namespace ? { target: { mode: "fixed", namespace: values.namespace } } : {}),
            ...(values.duration ? { duration: values.duration } : {}),
          }),
        ),
        0
      );
    case "get":
      return out(await call("GET", `/${needId()}`)), 0;
    case "wait": {
      const deadline = Date.now() + durationMs(values.timeout ?? "15m");
      let zone = await call<{ state: string }>("GET", `/${needId()}`);
      for (;;) {
        if (["ready", "checkpoint", "denied", "released", "failed"].includes(zone.state)) return out(zone), zone.state === "ready" || zone.state === "checkpoint" ? 0 : 1;
        if (Date.now() > deadline) return out(zone), 3;
        // The broker holds the request until the state changes (an approval, the zone ready), up to 25s.
        const wait = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
        zone = await call<{ state: string }>("GET", `/${needId()}?wait=${wait}&state=${encodeURIComponent(zone.state)}`);
      }
    }
    case "connect":
    case "kubeconfig":
      return out(connect(needId(), await call<Credentials>("GET", `/${needId()}/credentials`), values.out)), 0;
    case "deploy": {
      if (!app || !values.file) throw new ZoneUsageError("deploy needs a zone id, an app name and --file FILE (or --file - for stdin)");
      const manifest = values.file === "-" ? readFileSync(0, "utf8") : readFileSync(values.file, "utf8");
      return out(await call("POST", `/${needId()}/apps`, { app, manifest })), 0;
    }
    case "apps":
      return out((await call<{ items: unknown[] }>("GET", `/${needId()}/apps`)).items), 0;
    case "logs": {
      if (!app) throw new ZoneUsageError("logs needs a zone id and an app name");
      const logs = await call<{ sources: { source: string; lines: string[] }[] }>("GET", `/${needId()}/apps/${app}/logs?tail=${Number(values.tail ?? 200)}`);
      // People read the sources one after another; --json is the API's own object, as every other verb prints.
      if (values.json) return out(logs), 0;
      for (const source of logs.sources) io.out(`==> ${source.source} <==\n${source.lines.join("\n")}\n`);
      return 0;
    }
    case "remove":
      if (!app) throw new ZoneUsageError("remove needs a zone id and an app name");
      return out(await call("DELETE", `/${needId()}/apps/${app}`)), 0;
    case "resize":
      if (!values.reason) throw new ZoneUsageError("--reason is required");
      return out(await call("POST", `/${needId()}:resize`, { size: size(), reason: values.reason })), 0;
    case "extend":
      if (!values.by || !values.reason) throw new ZoneUsageError("--by and --reason are required");
      return out(await call("POST", `/${needId()}:extend`, { by: values.by, reason: values.reason })), 0;
    case "touch":
      return out(await call("POST", `/${needId()}:touch`, { for: values.for ?? "1h" })), 0;
    case "release":
      return out(await call("DELETE", `/${needId()}`)), 0;
    default:
      io.err(`unknown command ${command}\n${USAGE}\n`);
      return 2;
  }
}

