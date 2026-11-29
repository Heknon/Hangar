import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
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

const Entry = InstanceEntry.loose();

/**
 * The file. Fields this CLI does not know are kept as they are (a newer CLI's, or the user's own) and written
 * back on save; an entry keeps its unknown fields too. `servers` is what earlier CLIs called `instances`: each
 * valid entry is read as an instance and written back as one, merged under an `instances` entry of the same name
 * (whose fields win, so a token only `servers` has is kept). An entry that is not one stays under `servers`,
 * as it was, and `loadConfig` warns about it.
 */
export const Config = z
  .looseObject({
    current: z.string().optional(),
    instances: z.record(z.string(), Entry).default({}),
  })
  .transform(({ servers, ...rest }) => {
    if (servers === undefined) return rest;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return { ...rest, servers };
    const instances = { ...rest.instances };
    const invalid: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(servers)) {
      const entry = Entry.safeParse(value);
      if (entry.success) instances[name] = { ...entry.data, ...rest.instances[name] };
      else invalid[name] = value;
    }
    return { ...rest, instances, ...(Object.keys(invalid).length ? { servers: invalid } : {}) };
  });
export type Config = z.infer<typeof Config>;

export function configPath(env: Record<string, string | undefined>): string {
  if (env.HANGAR_CONFIG) return env.HANGAR_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "hangar", "config.json");
}

/** Read the file. `warn` hears about what is kept but not used (an old `servers` entry that is not an instance). */
export function loadConfig(path: string, warn: (message: string) => void = (message) => void process.stderr.write(`warning: ${message}\n`)): Config {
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
  const config = parseOrThrow(Config, value, path);
  const kept = (config as { servers?: unknown }).servers;
  if (kept && typeof kept === "object") {
    for (const name of Object.keys(kept)) warn(`${path}: servers.${name} is not an instance entry (it needs a url); it is kept in the file and not used`);
  }
  return config;
}

let saves = 0;

/** Written atomically with mode 0600: the file holds bearer and refresh tokens. Changes go through updateConfig. */
export function saveConfig(path: string, config: Config): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${++saves}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Read, change and write the file under `<path>.lock`, so two CLIs saving at once (a login, a token refresh)
 * both keep their change. The lock is created exclusively; one older than 10s is a crashed CLI's, and is taken.
 */
export function updateConfig<T>(path: string, change: (config: Config) => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  for (let waited = 0; ; waited += 10) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (age > 10_000) rmSync(lock, { force: true });
      else if (waited > 15_000) throw new HangarError("conflict", `${path} is locked by another hangar (${lock}); try again`);
      else pause(10);
    }
  }
  try {
    const config = loadConfig(path);
    const result = change(config);
    saveConfig(path, config);
    return result;
  } finally {
    rmSync(lock, { force: true });
  }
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
      updateConfig(path, (fresh) => {
        fresh.instances[selected] = next;
      });
    },
  };
}
