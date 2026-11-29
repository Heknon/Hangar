import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HangarError } from "@hangar/protocol";
import { parse, positionals } from "../args.ts";
import { configPath, loadConfig, saveConfig } from "../config.ts";
import { next, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";
import { localOwner } from "./project.ts";

/**
 * What the slim environment build leaves out (next.md section 16): running the broker and gateway, running a
 * provider, and carrying a release across an air gap. Each loads its code only when it runs.
 */

/** The argv that runs this same CLI: the compiled binary itself, or Bun with this checkout's entry point. */
export function selfCommand(): string[] {
  const compiled = import.meta.path.startsWith("/$bunfs/") || /^[A-Z]:[\\/]~BUN[\\/]/.test(import.meta.path);
  return compiled ? [process.execPath] : [process.execPath, join(import.meta.dirname, "..", "bin.ts")];
}

const serverStartUsage = `usage: hangar server start --config <broker.yaml> [--no-gateway]
       hangar server start --local [--port <n>] [--data <dir>] [--bundle <b>]

Run the broker (the API, the console and background work) with the gateway
in the same process when broker.yaml has a gateway section.

--local runs Hangar on this machine for one person: the broker and gateway on
localhost, the Docker provider, and an embedded Postgres (PGlite) in the data
directory. It signs this CLI in as you, so hangar new works at once.

  --config <file>   broker.yaml
  --no-gateway      run the broker alone; run hangar gateway start elsewhere
  --local           the quickstart on this machine (needs Docker)
  --port <n>        --local: the API's port (default 7080; the gateway's is
                    the next one)
  --data <dir>      --local: where its data lives (default
                    ~/.local/share/hangar/local)
  --bundle <b>      --local: the environment bundle, a directory or an image
                    (default: this checkout's packages/bundle/dist, else the
                    published bundle image)
`;

interface Running {
  close(): Promise<void>;
}

/** Stop cleanly on Ctrl-C or SIGTERM, then exit 0. */
function untilSignal(running: Running[], shutdown: () => Promise<void> = async () => {}): Promise<number> {
  return new Promise((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        void Promise.allSettled(running.map((r) => r.close()))
          .then(shutdown)
          .then(() => done(0));
      });
    }
  });
}

async function serverStart(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    { config: { type: "string" }, "no-gateway": { type: "boolean" }, local: { type: "boolean" }, port: { type: "string" }, data: { type: "string" }, bundle: { type: "string" }, json: { type: "boolean" } },
    serverStartUsage,
  );
  positionals(rest, [], serverStartUsage);
  if (values.local) {
    if (values.config) throw new UsageError("--local writes its own configuration; pass --config or --local, not both", serverStartUsage);
    return startLocal(ctx, values);
  }
  const localOnly = (["port", "data", "bundle"] as const).find((flag) => values[flag] !== undefined);
  if (localOnly) throw new UsageError(`--${localOnly} goes with --local`, serverStartUsage);
  if (!values.config) throw new UsageError("missing --config <broker.yaml> (or --local, to run Hangar on this machine)", serverStartUsage);
  const { loadBrokerConfig, startBroker, startGateway } = await import("@hangar/broker");
  const { createLogger, initTracing } = await import("@hangar/telemetry");
  const config = loadBrokerConfig(resolve(ctx.cwd, values.config));
  // Exports only when OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise tracing does nothing.
  const tracing = await initTracing({ service: "hangar-broker" });
  const broker = await startBroker(config);
  const running: Running[] = [broker];
  createLogger({ service: "hangar-broker" }).info("Listening", { url: broker.url });
  if (config.gateway && !values["no-gateway"]) {
    const gateway = await startGateway({ ...config, gateway: config.gateway });
    running.push(gateway);
    createLogger({ service: "hangar-gateway" }).info("Listening", { url: gateway.url });
  }
  return untilSignal(running, () => tracing.shutdown());
}

/** The Docker bridge's gateway address: environments reach the broker there. */
function dockerBridge(): string | undefined {
  const r = spawnSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || undefined : undefined;
}

/** The bundle --local mounts: the one given (a directory, else an image), this checkout's, else the published image. */
function bundleSource(ctx: Ctx, given: string | undefined): Record<string, string> {
  if (given) {
    const dir = resolve(ctx.cwd, given);
    if (existsSync(join(dir, "bin", "hangar"))) return { HANGAR_DOCKER_BUNDLE_DIR: dir };
    if (existsSync(dir)) throw new UsageError(`${dir} is not a bundle (it has no bin/hangar); bun packages/bundle/src/build.ts builds one`, serverStartUsage);
    return { HANGAR_DOCKER_BUNDLE_IMAGE: given };
  }
  const dir = resolve(import.meta.dirname, "../../../../packages/bundle/dist/opt/hangar");
  if (existsSync(join(dir, "bin", "hangar"))) return { HANGAR_DOCKER_BUNDLE_DIR: dir };
  return { HANGAR_DOCKER_BUNDLE_IMAGE: "ghcr.io/heknon/hangar-bundle:0.1.0" };
}

interface LocalState {
  token: string;
  gatewaySecret: string;
}

async function startLocal(ctx: Ctx, options: { port?: string | undefined; data?: string | undefined; bundle?: string | undefined }): Promise<number> {
  const port = options.port === undefined ? 7080 : Number(options.port);
  if (!Number.isInteger(port) || port < 1 || port > 65534) throw new UsageError("--port is a port number", serverStartUsage);
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    throw new HangarError("backend_unavailable", "hangar server start --local runs environments on Docker, and docker info failed; start Docker and try again");
  }
  const bundle = bundleSource(ctx, options.bundle);
  const dataDir = resolve(ctx.cwd, options.data ?? join(ctx.env.XDG_DATA_HOME || join(ctx.env.HOME || homedir(), ".local", "share"), "hangar", "local"));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const statePath = join(dataDir, "local.json");
  const state: LocalState = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")) as LocalState)
    : { token: `hgl_${randomBytes(24).toString("hex")}`, gatewaySecret: randomBytes(24).toString("hex") };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  const templates = join(dataDir, "templates");
  if (!existsSync(templates)) {
    mkdirSync(templates, { recursive: true });
    writeFileSync(join(templates, "default.jsonc"), `// Plain Debian: what hangar new starts from when no template is named.\n${JSON.stringify({ image: "mirror.gcr.io/library/debian:bookworm-slim", remoteUser: "dev" }, null, 2)}\n`);
  }
  const user = localOwner(ctx.env);
  const bridge = dockerBridge();
  const publicUrl = `http://127.0.0.1:${port}`;
  const { BrokerConfig, adaptPglite, startBroker, startGateway } = await import("@hangar/broker");
  const { openLocalDb } = await import("./local-db.ts");
  const config = BrokerConfig.parse({
    instanceName: "Hangar on this machine",
    publicUrl,
    gatewayUrl: `ws://127.0.0.1:${port + 1}`,
    listen: { host: "127.0.0.1", port },
    // Environments reach the broker on Docker's bridge, for their forge tokens.
    ...(bridge ? { alsoListen: [{ host: bridge }], environmentBrokerUrl: `http://${bridge}:${port}` } : {}),
    dataDir,
    auth: { tokens: { [state.token]: { user, admin: true } } },
    providers: {
      docker: {
        cli: [...selfCommand(), "provider", "serve", "docker"],
        env: { ...bundle, HANGAR_DOCKER_NAME_PREFIX: "hangar-local", HANGAR_DOCKER_NETWORKS: JSON.stringify({ open: "bridge", restricted: "bridge" }), PATH: process.env.PATH ?? "" },
      },
    },
    templates,
    gatewaySecret: state.gatewaySecret,
    gateway: { listen: { host: "127.0.0.1", port: port + 1 } },
  });
  const { createLogger, initTracing } = await import("@hangar/telemetry");
  const tracing = await initTracing({ service: "hangar-broker" });
  const db = adaptPglite(await openLocalDb(join(dataDir, "postgres")));
  const broker = await startBroker(config, { db });
  const gateway = await startGateway({ ...config, gateway: config.gateway! });
  // The data directory is a path in the person's home: it goes to their terminal below, never into a log.
  createLogger({ service: "hangar-broker" }).info("Listening", { url: broker.url });
  createLogger({ service: "hangar-gateway" }).info("Listening", { url: gateway.url });

  const path = configPath(ctx.env);
  const cli = loadConfig(path);
  cli.instances.local = { url: publicUrl, token: state.token };
  cli.current = "local";
  saveConfig(path, cli);
  ctx.err(
    [
      "Hangar is running on this machine:",
      `  API and console  ${publicUrl}`,
      `  gateway          ws://127.0.0.1:${port + 1}`,
      `  data             ${dataDir}`,
      `This CLI now uses it (instance local). Ctrl-C stops it; environments keep their disks.`,
      next("hangar new my-app, in another terminal").trimEnd(),
      "",
    ].join("\n"),
  );
  return untilSignal([gateway, broker], () => tracing.shutdown());
}

const gatewayStartUsage = `usage: hangar gateway start --config <gateway.yaml>

Run a gateway on its own: it checks the broker's tokens and carries traffic
to environments. The file needs publicUrl, gatewaySecret and a gateway
section; a broker.yaml works too.
`;

async function gatewayStart(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(argv, { config: { type: "string" } }, gatewayStartUsage);
  positionals(rest, [], gatewayStartUsage);
  if (!values.config) throw new UsageError("missing --config <gateway.yaml>", gatewayStartUsage);
  const { loadGatewayConfig, startGateway } = await import("@hangar/broker");
  const { createLogger, initTracing } = await import("@hangar/telemetry");
  const tracing = await initTracing({ service: "hangar-gateway" });
  const gateway = await startGateway(loadGatewayConfig(resolve(ctx.cwd, values.config)));
  createLogger({ service: "hangar-gateway" }).info("Listening", { url: gateway.url });
  return untilSignal([gateway], () => tracing.shutdown());
}

const KINDS = ["docker", "kubernetes", "ssh", "devpod", "memory"] as const;
type Kind = (typeof KINDS)[number];
const MAINS: Record<Kind, () => Promise<{ main(argv: string[]): Promise<void> }>> = {
  docker: () => import("@hangar/provider-docker/main"),
  kubernetes: () => import("@hangar/provider-kubernetes/main"),
  ssh: () => import("@hangar/provider-ssh/main"),
  devpod: () => import("@hangar/provider-devpod/main"),
  memory: () => import("@hangar/provider-memory/main"),
};

const providerServeUsage = `usage: hangar provider serve <kind> [options] <verb> < request.json
       hangar provider serve <kind> [options] --serve ...

Run one of Hangar's providers on its own: as a CLI provider, one verb per
call with the request on stdin, or with --serve as an HTTP provider. In
broker.yaml, a provider's cli is this command, so it needs no install.

Kinds: ${KINDS.join(", ")} (memory is for tests). Each takes
its own options; see docs/architecture.md. A third-party provider is any
program that speaks the provider protocol.
`;

async function providerServe(argv: string[], ctx: Ctx): Promise<number> {
  const [kind, ...rest] = argv;
  if (!kind) throw new UsageError("missing <kind>", providerServeUsage);
  if (!KINDS.includes(kind as Kind)) throw new UsageError(`no provider kind ${kind}; the kinds are ${KINDS.join(", ")}`, providerServeUsage);
  void ctx;
  const { main } = await MAINS[kind as Kind]();
  await main(rest);
  // A verb sets process.exitCode itself; --serve keeps running until it is stopped.
  return (process.exitCode as number | undefined) ?? 0;
}

export const serverGroups = {
  server: "run Hangar: the broker, with its gateway",
  gateway: "run a gateway on its own",
};

export const serverCommands: Command[] = [
  { path: ["server", "start"], section: "Administration", summary: "run the broker and gateway (--local: here)", usage: serverStartUsage, run: serverStart },
  { path: ["gateway", "start"], section: "Administration", summary: "run a gateway on its own", usage: gatewayStartUsage, run: gatewayStart },
  { path: ["provider", "serve"], args: "<kind>", section: "Administration", summary: "run a built-in provider on its own", usage: providerServeUsage, run: providerServe },
];
