import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { HangarError } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";

export const ServerEntry = z.object({
  url: z.string(),
  token: z.string(),
  refreshToken: z.string().optional(),
  /** ISO time the access token expires; refreshed shortly before. */
  expiresAt: z.string().optional(),
  /** OIDC issuer and client used to refresh `token`. */
  issuer: z.string().optional(),
  clientId: z.string().optional(),
});
export type ServerEntry = z.infer<typeof ServerEntry>;

export const Config = z.object({
  current: z.string().optional(),
  servers: z.record(z.string(), ServerEntry).default({}),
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
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: {} };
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

export interface SelectedServer {
  name: string;
  entry: ServerEntry;
  /** Persist a changed entry (after a token refresh); a no-op for env-provided servers. */
  save(entry: ServerEntry): void;
}

/**
 * `--server` names a server from the config file and always wins. Without it, `HANGAR_URL` and
 * `HANGAR_TOKEN`, both set, bypass the file (CI); otherwise `HANGAR_SERVER`, then `current`.
 * `HANGAR_URL` alone does not: every environment sets it (the contract), and a user logged in
 * there keeps their config.
 */
export function selectServer(env: Record<string, string | undefined>, name: string | undefined): SelectedServer {
  if (name === undefined && env.HANGAR_URL && env.HANGAR_TOKEN) {
    return { name: "env", entry: { url: env.HANGAR_URL, token: env.HANGAR_TOKEN }, save: () => {} };
  }
  const path = configPath(env);
  const config = loadConfig(path);
  const selected = name ?? env.HANGAR_SERVER ?? config.current;
  const entry = selected === undefined ? undefined : config.servers[selected];
  if (!selected || !entry) {
    throw new HangarError(
      "unauthorized",
      selected ? `no server named ${selected} in ${path}; run hangar login <url>` : "not logged in; run hangar login <url>",
    );
  }
  return {
    name: selected,
    entry,
    save(next) {
      const fresh = loadConfig(path);
      fresh.servers[selected] = next;
      saveConfig(path, fresh);
    },
  };
}
