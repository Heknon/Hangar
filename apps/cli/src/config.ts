import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { HangarError } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";

/** One Hangar instance this CLI knows: its URL and, while signed in, its tokens. */
export const InstanceEntry = z.object({
  url: z.string(),
  /** Absent after `hangar logout`: the instance stays known, signed out. */
  token: z.string().optional(),
  refreshToken: z.string().optional(),
  /** ISO time the access token expires; refreshed shortly before. */
  expiresAt: z.string().optional(),
  /** OIDC issuer and client used to refresh `token`. */
  issuer: z.string().optional(),
  clientId: z.string().optional(),
});
export type InstanceEntry = z.infer<typeof InstanceEntry>;

/**
 * The file. Fields this CLI does not know are kept as they are (a newer CLI's, or the user's own) and written
 * back on save; an entry keeps its unknown fields too. `servers` is what earlier CLIs called `instances`: it is
 * read as instances, and written back as instances.
 */
export const Config = z
  .looseObject({
    current: z.string().optional(),
    instances: z.record(z.string(), InstanceEntry.loose()).default({}),
  })
  .transform(({ servers, ...rest }) => {
    if (servers === undefined) return rest;
    const old = z.record(z.string(), InstanceEntry.loose()).safeParse(servers);
    if (!old.success) return { ...rest, servers };
    return { ...rest, instances: { ...old.data, ...rest.instances } };
  });
export type Config = z.infer<typeof Config>;

export function configPath(env: Record<string, string | undefined>): string {
  if (env.HANGAR_CONFIG) return env.HANGAR_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "hangar", "config.json");
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { instances: {} };
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HangarError("invalid_spec", `${path} is not valid JSON`);
  }
  return parseOrThrow(Config, value, path);
}

/** Written atomically with mode 0600: the file holds bearer and refresh tokens. */
export function saveConfig(path: string, config: Config): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export interface SelectedInstance {
  name: string;
  entry: InstanceEntry;
  /** Persist a changed entry (after a token refresh); a no-op for instances given by variables. */
  save(entry: InstanceEntry): void;
}

/**
 * `--instance` names an instance from the config file and always wins. Without it, `HANGAR_URL` and
 * `HANGAR_TOKEN`, both set, bypass the file (CI); otherwise `HANGAR_INSTANCE`, then `current`.
 * `HANGAR_URL` alone does not: every environment sets it (the contract), and a user signed in there
 * keeps their config.
 */
export function selectInstance(env: Record<string, string | undefined>, name: string | undefined): SelectedInstance {
  if (name === undefined && env.HANGAR_URL && env.HANGAR_TOKEN) {
    return { name: "env", entry: { url: env.HANGAR_URL, token: env.HANGAR_TOKEN }, save: () => {} };
  }
  const path = configPath(env);
  const config = loadConfig(path);
  const selected = name ?? env.HANGAR_INSTANCE ?? config.current;
  const entry = selected === undefined ? undefined : config.instances[selected];
  if (!selected || !entry) {
    throw new HangarError(
      "unauthorized",
      selected ? `this CLI knows no instance named ${selected}; hangar instance list shows the ones it knows` : "not signed in to any Hangar instance; run hangar login <url>",
    );
  }
  if (!entry.token) throw new HangarError("unauthorized", `signed out of ${selected}; run hangar login to sign in again`);
  return {
    name: selected,
    entry,
    save(next) {
      const fresh = loadConfig(path);
      fresh.instances[selected] = next;
      saveConfig(path, fresh);
    },
  };
}
