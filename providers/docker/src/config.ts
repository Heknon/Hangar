import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Arch, HangarError, Region } from "@hangar/protocol";

export const DockerConfig = z.strictObject({
  /** Prefix for containers, volumes and built images, so several providers can share a daemon. */
  namePrefix: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/).default("hangar"),
  /** `docker` or `podman`; both take the same flags. */
  bin: z.string().default("docker"),
  /** A bundle directory on the docker host, bind-mounted read-only at /opt/hangar. */
  bundleDir: z.string().optional(),
  /** An image containing the bundle at /opt/hangar, copied once into a shared volume. */
  bundleImage: z.string().optional(),
  /** Host interface runtime ports are published on. */
  publishHost: z.string().default("127.0.0.1"),
  /** Network profile name → docker network; "none" means no network. */
  networks: z.record(z.string(), z.string()).default({}),
  pullPolicy: z.enum(["missing", "always", "never"]).default("missing"),
  /** Directory on the docker host that `build.context` is resolved against. Without it, `build` is refused. */
  buildRoot: z.string().optional(),
  /** runArgs flags a spec may use, e.g. ["--shm-size"]. Empty refuses runArgs. */
  allowRunArgs: z.array(z.string()).default([]),
  stopTimeoutSec: z.number().int().nonnegative().default(10),
  /** Compose zones: a network per zone, apps as compose projects. Policy still decides who gets one. */
  zones: z.boolean().default(true),
  pullTimeoutMs: z.number().int().positive().default(15 * 60_000),
  /** Long-lived (HTTP) providers provision in the background so create returns at once. */
  background: z.boolean().default(false),
  /** Where the docker host is, as a portable region (`eu-de`): environments asking for another region are refused. */
  region: Region.optional(),
  /** The host's architecture; detected from the daemon when unset. */
  arch: Arch.optional(),
  /**
   * Environment networks (next.md section 19): the name of the private network its containers share (their
   * bridge), so the broker lets two environments on this daemon (or on another provider naming the same network)
   * dial each other's control runtime at its container address instead of through the gateway. Unset: always
   * relayed. Name it per daemon (`docker-host-1`): containers on two daemons cannot reach each other's addresses.
   */
  directNetwork: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/).optional(),
  /**
   * Where each environment's disk is on the docker host, instead of named volumes: `<volumeRoot>/<envId>/workspace`
   * and `.../home` are bind-mounted, and must exist. The caller owns that disk (a cloud provider's data volume), so
   * delete never removes it. Unset: named volumes, removed on delete unless keepDisk.
   */
  volumeRoot: z.string().regex(/^\/[A-Za-z0-9_./-]*$/).optional(),
});
export type DockerConfig = z.output<typeof DockerConfig>;
export type DockerConfigInput = z.input<typeof DockerConfig>;

export function parseConfig(input: unknown): DockerConfig {
  const parsed = DockerConfig.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HangarError("invalid_spec", `docker provider config: ${issue.path.join(".")}: ${issue.message}`);
  }
  if (parsed.data.bundleDir && parsed.data.bundleImage) {
    throw new HangarError("invalid_spec", "docker provider config: set bundleDir or bundleImage, not both");
  }
  return parsed.data;
}

const json = (name: string, value: string | undefined): unknown => {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new HangarError("invalid_spec", `${name} is not valid JSON`);
  }
};

const list = (value: string | undefined) => (value === undefined ? undefined : value.trim().startsWith("[") ? json("allow-run-args", value) : value.split(",").map((s) => s.trim()).filter(Boolean));

/** Flags win over environment variables. Returns the remaining positionals (the verb) and serve options. */
export function configFromArgs(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      bin: { type: "string" },
      "name-prefix": { type: "string" },
      "bundle-dir": { type: "string" },
      "bundle-image": { type: "string" },
      "publish-host": { type: "string" },
      networks: { type: "string" },
      "pull-policy": { type: "string" },
      "build-root": { type: "string" },
      "allow-run-args": { type: "string" },
      region: { type: "string" },
      "direct-network": { type: "string" },
      serve: { type: "string" },
      host: { type: "string" },
      token: { type: "string" },
    },
  });
  const pick = (flag: string | undefined, name: string) => flag ?? (env[name] || undefined);
  const serve = values.serve === undefined ? undefined : Number(values.serve);
  const config = parseConfig({
    bin: pick(values.bin, "HANGAR_DOCKER_BIN"),
    namePrefix: pick(values["name-prefix"], "HANGAR_DOCKER_NAME_PREFIX"),
    bundleDir: pick(values["bundle-dir"], "HANGAR_DOCKER_BUNDLE_DIR") ?? (pick(values["bundle-image"], "HANGAR_DOCKER_BUNDLE_IMAGE") ? undefined : localBundle()),
    bundleImage: pick(values["bundle-image"], "HANGAR_DOCKER_BUNDLE_IMAGE"),
    publishHost: pick(values["publish-host"], "HANGAR_DOCKER_PUBLISH_HOST"),
    networks: json("networks", pick(values.networks, "HANGAR_DOCKER_NETWORKS")),
    pullPolicy: pick(values["pull-policy"], "HANGAR_DOCKER_PULL_POLICY"),
    buildRoot: pick(values["build-root"], "HANGAR_DOCKER_BUILD_ROOT"),
    allowRunArgs: list(pick(values["allow-run-args"], "HANGAR_DOCKER_ALLOW_RUN_ARGS")),
    region: pick(values.region, "HANGAR_DOCKER_REGION"),
    directNetwork: pick(values["direct-network"], "HANGAR_DOCKER_DIRECT_NETWORK"),
    background: serve !== undefined,
  });
  return {
    config,
    positionals,
    serve: serve === undefined ? undefined : { port: serve, host: values.host ?? "127.0.0.1", token: pick(values.token, "HANGAR_DOCKER_TOKEN") },
  };
}

/** In a source checkout, default to the bundle built by `bun packages/bundle/src/build.ts`. */
function localBundle(): string | undefined {
  const dir = resolve(import.meta.dirname, "../../../packages/bundle/dist/opt/hangar");
  return existsSync(resolve(dir, "bin/hangar")) ? dir : undefined;
}
