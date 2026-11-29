import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { HangarError, Region } from "@hangar/protocol";

export const SshHost = z.strictObject({
  /** Short name encoded in envIds (`env-<name>-<hex>`), so it must stay stable while environments exist. */
  name: z.string().regex(/^[a-z0-9]{1,20}$/, "host names are 1-20 lowercase letters or digits"),
  address: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1),
  identityFile: z.string().optional(),
  bin: z.enum(["docker", "podman"]).default("podman"),
  /** Address the broker can reach this host's published ports on; also where they are published. */
  publishHost: z.string().min(1),
  maxEnvs: z.number().int().positive().optional(),
});
export type SshHost = z.output<typeof SshHost>;

export const SshConfig = z.strictObject({
  hosts: z
    .array(SshHost)
    .min(1)
    .refine((hosts) => new Set(hosts.map((h) => h.name)).size === hosts.length, "host names must be unique"),
  /** Bundle directory, at the same path on every host. */
  bundleDir: z.string().optional(),
  bundleImage: z.string().optional(),
  /** Host keys of every host; connections use StrictHostKeyChecking=yes against this file only. */
  knownHostsFile: z.string().min(1),
  connectTimeoutSec: z.number().int().positive().default(10),
  /** Where ControlMaster sockets live. Keep it short: socket paths are limited to ~100 bytes. */
  controlDir: z.string().default(join(tmpdir(), `hangar-ssh-${process.getuid?.() ?? "u"}`)),
  controlPersistSec: z.number().int().nonnegative().default(300),
  sshBin: z.string().default("ssh"),
  /** SSH user CA private key (unencrypted). Enables `ssh` endpoints for the sshd runtime. */
  caKey: z.string().optional(),
  namePrefix: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/).default("hangar"),
  networks: z.record(z.string(), z.string()).default({}),
  pullPolicy: z.enum(["missing", "always", "never"]).default("missing"),
  background: z.boolean().default(false),
  /** Where the hosts are, as a portable region (`eu-de`); environments asking for another are refused. */
  region: Region.optional(),
});
export type SshConfig = z.output<typeof SshConfig>;
export type SshConfigInput = z.input<typeof SshConfig>;

export function parseConfig(input: unknown): SshConfig {
  const parsed = SshConfig.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HangarError("invalid_spec", `ssh provider config: ${issue.path.join(".")}: ${issue.message}`);
  }
  if (Boolean(parsed.data.bundleDir) === Boolean(parsed.data.bundleImage)) {
    throw new HangarError("invalid_spec", "ssh provider config: set exactly one of bundleDir or bundleImage");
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

function readConfigFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new HangarError("invalid_spec", `cannot read ssh provider config ${path}: ${String(error)}`);
  }
  const value: unknown = /\.json$/i.test(path) ? json(path, text) : parseYaml(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HangarError("invalid_spec", `${path} must contain an object`);
  return value as Record<string, unknown>;
}

/** `--config` (JSON or YAML) is the base; flags win over env vars, which win over the file. */
export function configFromArgs(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      hosts: { type: "string" },
      "bundle-dir": { type: "string" },
      "bundle-image": { type: "string" },
      "known-hosts": { type: "string" },
      "ca-key": { type: "string" },
      "control-dir": { type: "string" },
      "name-prefix": { type: "string" },
      serve: { type: "string" },
      host: { type: "string" },
      token: { type: "string" },
    },
  });
  const pick = (flag: string | undefined, name: string) => flag ?? (env[name] || undefined);
  const file = pick(values.config, "HANGAR_SSH_CONFIG");
  const serve = values.serve === undefined ? undefined : Number(values.serve);
  const overrides = {
    hosts: json("hosts", pick(values.hosts, "HANGAR_SSH_HOSTS")),
    bundleDir: pick(values["bundle-dir"], "HANGAR_SSH_BUNDLE_DIR"),
    bundleImage: pick(values["bundle-image"], "HANGAR_SSH_BUNDLE_IMAGE"),
    knownHostsFile: pick(values["known-hosts"], "HANGAR_SSH_KNOWN_HOSTS"),
    caKey: pick(values["ca-key"], "HANGAR_SSH_CA_KEY"),
    controlDir: pick(values["control-dir"], "HANGAR_SSH_CONTROL_DIR"),
    namePrefix: pick(values["name-prefix"], "HANGAR_SSH_NAME_PREFIX"),
    ...(serve === undefined ? {} : { background: true }),
  };
  const config = parseConfig({
    ...(file ? readConfigFile(file) : {}),
    ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
  });
  return {
    config,
    positionals,
    serve: serve === undefined ? undefined : { port: serve, host: values.host ?? "127.0.0.1", token: pick(values.token, "HANGAR_SSH_TOKEN") },
  };
}
