import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

/**
 * `hangar-zone`: how an agent inside an environment asks for zones (extra namespaces to deploy into, test
 * against or spread across). Requests within policy's limits are granted at once; beyond them they wait
 * for an approver. Output is JSON, one document per command.
 */

const USAGE = `usage: hangar-zone <command> [options]

  list                                   this environment's zones
  request --cpus N --memory SIZE --reason TEXT [--pods N] [--namespace NS] [--duration 30h]
                                         ask for a zone (a namespace of its own, or a fixed NS policy allows);
                                         --duration declares long work up front, so it is approved before it starts
  get ID                                 one zone: state, checkpoint, pending approvals
  wait ID [--timeout 15m]                until the zone is ready, denied or released
  kubeconfig ID [--out PATH]             write a kubeconfig for the zone (its token expires: run again)
  labels ID                              the labels to put on everything you create in the zone
  resize ID --cpus N --memory SIZE --reason TEXT
  extend ID --by 4h --reason TEXT        answer the lifetime checkpoint (or move it ahead)
  touch ID [--for 2h]                    keep the zone after this environment goes idle (unattended jobs)
  release ID                             give the zone back

A zone in state "checkpoint" must be extended or released by checkpoint.respondBy, or it is released.`;

interface Access {
  url: string;
  token: string;
}

function access(): Access {
  const file = process.env.HANGAR_ACCESS_FILE ?? "/run/hangar/hangar-access.json";
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Access;
  } catch {
    throw new Error(`no broker credential at ${file}: zones are not available in this environment`);
  }
}

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, token } = access();
  const response = await fetch(`${url.replace(/\/$/, "")}/v1/environment/zones${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
  const parsed = (await response.json()) as T & { error?: { code: string; message: string } };
  if (!response.ok) throw new Error(`${parsed.error?.code ?? response.status}: ${parsed.error?.message ?? "request failed"}`);
  return parsed;
}

const durationMs = (d: string) => Number(d.slice(0, -1)) * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[d.slice(-1)]!;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cpus: { type: "string" },
      memory: { type: "string" },
      pods: { type: "string" },
      namespace: { type: "string" },
      duration: { type: "string" },
      reason: { type: "string" },
      by: { type: "string" },
      for: { type: "string" },
      timeout: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, id] = positionals;
  const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  const size = () => {
    if (!values.cpus || !values.memory) throw new Error("--cpus and --memory are required");
    return { cpus: Number(values.cpus), memory: values.memory, ...(values.pods ? { pods: Number(values.pods) } : {}) };
  };
  const needId = () => {
    if (!id) throw new Error(`${command} needs a zone id`);
    return id;
  };
  switch (command) {
    case undefined:
    case "help":
      process.stdout.write(`${USAGE}\n`);
      return values.help || command === "help" ? 0 : 2;
    case "list":
      return out((await call<{ items: unknown[] }>("GET", "")).items), 0;
    case "request":
      if (!values.reason) throw new Error("--reason is required: an approver may read it");
      return (
        out(
          await call("POST", "", {
            size: size(),
            reason: values.reason,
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
      for (;;) {
        const zone = await call<{ state: string }>("GET", `/${needId()}`);
        if (["ready", "checkpoint", "denied", "released", "failed"].includes(zone.state)) return out(zone), zone.state === "ready" || zone.state === "checkpoint" ? 0 : 1;
        if (Date.now() > deadline) return out(zone), 3;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
    case "kubeconfig": {
      const credentials = await call<{ kubeconfig: string; namespace: string; expiresAt: string }>("GET", `/${needId()}/credentials`);
      const path = values.out ?? join(homedir(), ".kube", `hangar-${id}.yaml`);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, credentials.kubeconfig, { mode: 0o600 });
      chmodSync(path, 0o600);
      return out({ path, namespace: credentials.namespace, expiresAt: credentials.expiresAt, use: `export KUBECONFIG=${path}` }), 0;
    }
    case "labels": {
      const zone = await call<{ labels: Record<string, string> }>("GET", `/${needId()}`);
      return out({ labels: zone.labels, kubectl: `--labels=${Object.entries(zone.labels).map(([k, v]) => `${k}=${v}`).join(",")}` }), 0;
    }
    case "resize":
      if (!values.reason) throw new Error("--reason is required");
      return out(await call("POST", `/${needId()}:resize`, { size: size(), reason: values.reason })), 0;
    case "extend":
      if (!values.by || !values.reason) throw new Error("--by and --reason are required");
      return out(await call("POST", `/${needId()}:extend`, { by: values.by, reason: values.reason })), 0;
    case "touch":
      return out(await call("POST", `/${needId()}:touch`, { for: values.for ?? "1h" })), 0;
    case "release":
      return out(await call("DELETE", `/${needId()}`)), 0;
    default:
      process.stderr.write(`unknown command ${command}\n${USAGE}\n`);
      return 2;
  }
}

if (process.argv[1] && /zone(-cli)?\.(m?js|ts)$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`hangar-zone: ${(error as Error).message}\n`);
      process.exit(1);
    },
  );
}
