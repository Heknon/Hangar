import { createHmac } from "node:crypto";
import { parseArgs } from "node:util";
import { runCli, serveProvider } from "@hangar/provider-kit";
import { createLogger } from "@hangar/telemetry";
import { detached, LASTING, workerLogPath as vmWorkerLogPath } from "@hangar/vm";
import type { HetznerConfigInput } from "./config.ts";
import { hetznerProvider } from "./index.ts";

const list = (value: string | undefined) => (value ? value.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const flag = (value: string | undefined) => (value === undefined ? undefined : !["false", "0", "no", "off"].includes(value.toLowerCase()));

/**
 * The provider's options from flags, then HANGAR_HETZNER_* variables. The API token is HANGAR_HETZNER_API_TOKEN
 * (or HCLOUD_TOKEN, hcloud's own), never a flag: a flag shows in `ps`.
 */
export function configFromArgs(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      zone: { type: "string" },
      locations: { type: "string" },
      "allow-from": { type: "string" },
      address: { type: "string" },
      image: { type: "string" },
      "name-prefix": { type: "string" },
      "bundle-image": { type: "string" },
      "bundle-dir": { type: "string" },
      "disk-gb": { type: "string" },
      "direct-network": { type: "string" },
      endpoint: { type: "string" },
      serve: { type: "string" },
      host: { type: "string" },
      token: { type: "string" },
    },
  });
  const pick = (flag: string | undefined, name: string) => flag ?? (env[name] || undefined);
  const diskGb = pick(values["disk-gb"], "HANGAR_HETZNER_DISK_GB");
  const config = {
    networkZone: pick(values.zone, "HANGAR_HETZNER_ZONE"),
    locations: list(pick(values.locations, "HANGAR_HETZNER_LOCATIONS")),
    allowFrom: list(pick(values["allow-from"], "HANGAR_HETZNER_ALLOW_FROM")),
    address: pick(values.address, "HANGAR_HETZNER_ADDRESS"),
    image: pick(values.image, "HANGAR_HETZNER_IMAGE"),
    namePrefix: pick(values["name-prefix"], "HANGAR_HETZNER_NAME_PREFIX"),
    bundleImage: pick(values["bundle-image"], "HANGAR_HETZNER_BUNDLE_IMAGE"),
    bundleDir: pick(values["bundle-dir"], "HANGAR_HETZNER_BUNDLE_DIR"),
    diskGb: diskGb === undefined ? undefined : Number(diskGb),
    endpoint: pick(values.endpoint, "HANGAR_HETZNER_ENDPOINT"),
    directNetwork: flag(pick(values["direct-network"], "HANGAR_HETZNER_DIRECT_NETWORK")),
  };
  const serve = values.serve === undefined ? undefined : Number(values.serve);
  // Each provider its own prefix (docs/providers/hetzner.md), so two in one project never reap each other's resources.
  // Unset, it is keyed by HANGAR_HETZNER_KEY, which stays the same for the provider's life: never by the API
  // token, so a new token (a rotation) finds every environment the old one made. Without a key main refuses.
  const key = env.HANGAR_HETZNER_KEY;
  if (key) config.namePrefix ??= `h${createHmac("sha256", key).update("hetzner-provider-prefix").digest("hex").slice(0, 12)}`;
  return {
    config: Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined)) as unknown as HetznerConfigInput,
    positionals,
    serve: serve === undefined ? undefined : { port: serve, host: values.host ?? "127.0.0.1", token: pick(values.token, "HANGAR_HETZNER_TOKEN") },
  };
}

const WORKER = "HANGAR_HETZNER_WORKER";

/** Where the CLI's workers log: the user's own state directory ($XDG_STATE_HOME/hangar, else ~/.local/state/hangar). */
export const workerLogPath = (env: NodeJS.ProcessEnv = process.env): string => vmWorkerLogPath(env, "provider-hetzner.log");

/** `hangar provider serve hetzner [options] <verb>`: one verb over the CLI transport, or `--serve <port>` for HTTP. */
export async function main(argv: string[], options: { self?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = options.env ?? process.env;
  const { config, positionals, serve } = configFromArgs(argv, env);
  const token = env.HANGAR_HETZNER_API_TOKEN || env.HCLOUD_TOKEN;
  if (!token) throw new Error("set HANGAR_HETZNER_API_TOKEN (a Read & Write API token of a Hetzner Cloud project of Hangar's own)");
  // The owner labels are keyed hashes and the SSH keys are derived: without a key neither is safe.
  if (!env.HANGAR_HETZNER_KEY) throw new Error("set HANGAR_HETZNER_KEY (a random secret, at least 16 characters, kept the same for this provider): it keys the owner labels and derives the SSH keys");
  if (env.HANGAR_HETZNER_KEY.length < 16) throw new Error("HANGAR_HETZNER_KEY is too short: use a random secret of at least 16 characters");
  const verb = positionals[0];
  // A verb whose work lasts runs in a detached worker: this process answers once the worker has written the
  // definition and answered; later verbs read the work's progress from the definition's heartbeat.
  if (!serve && options.self && verb && LASTING.has(verb) && !env[WORKER]) {
    const input = process.stdin.isTTY ? "" : await new Response(process.stdin as unknown as ReadableStream).text();
    const line = await detached([...options.self, "provider", "serve", "hetzner", ...argv], input, { ...env, [WORKER]: "1" }, workerLogPath(env));
    await new Promise<void>((resolve) => process.stdout.write(`${line}\n`, () => resolve()));
    return;
  }
  const provider = hetznerProvider(config, { token, key: env.HANGAR_HETZNER_KEY });
  if (serve) {
    if (!serve.token) throw new Error("--serve needs --token (or HANGAR_HETZNER_TOKEN)");
    await serveProvider(provider, serve.port, { token: serve.token }, serve.host);
    createLogger({ service: "hangar-provider-hetzner" }).info("Listening", { url: `http://${serve.host}:${serve.port}` });
  } else {
    await runCli(provider, positionals);
    await provider.settled();
  }
}
