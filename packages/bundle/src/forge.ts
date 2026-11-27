import { chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { EnvironmentCredentials, EnvironmentForgeTokens, type EnvironmentArtifactory, type EnvironmentForgeToken, type HangarAccess } from "@hangar/protocol";
import type { Owner } from "./materialize/fsutil.ts";

/** Refetch this often, and this long before the earliest token expires. */
export const REFRESH_MS = 5 * 60_000;
export const EXPIRY_LEAD_MS = 2 * 60_000;
const MIN_DELAY_MS = 15_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;

/**
 * A git credential helper that answers `get` for the forge hosts the agent wrote, over https only.
 * Lines in the token file: `<host>\t<username>\t<token>`.
 */
export const GIT_CREDENTIAL_HELPER = `#!/bin/sh
[ "$1" = get ] || { cat >/dev/null; exit 0; }
file="\${HANGAR_FORGE_CREDENTIALS:-/run/hangar/forge/git-credentials}"
protocol= host=
while IFS= read -r line && [ -n "$line" ]; do
  case "$line" in
    protocol=*) protocol=\${line#protocol=} ;;
    host=*) host=\${line#host=} ;;
  esac
done
[ "$protocol" = https ] && [ -r "$file" ] || exit 0
tab=$(printf '\\t')
while IFS="$tab" read -r h user token; do
  if [ "$h" = "$host" ]; then
    printf 'username=%s\\npassword=%s\\n' "$user" "$token"
    exit 0
  fi
done < "$file"
exit 0
`;

export function forgePaths(dir: string) {
  return {
    dir,
    gh: join(dir, "gh"),
    glab: join(dir, "glab"),
    credentials: join(dir, "git-credentials"),
    gitconfig: join(dir, "gitconfig"),
  };
}
export type ForgePaths = ReturnType<typeof forgePaths>;

const q = (value: string) => JSON.stringify(value);
const github = (items: readonly EnvironmentForgeToken[]) => items.filter((item) => item.kind === "github");
const gitlab = (items: readonly EnvironmentForgeToken[]) => items.filter((item) => item.kind === "gitlab");

/** gh's multi-account hosts.yml, with the legacy top-level fields gh still reads. */
export function ghHosts(items: readonly EnvironmentForgeToken[]): string {
  return github(items)
    .map((item) => {
      const user = item.account ?? item.username;
      return `${q(item.host)}:\n    users:\n        ${q(user)}:\n            oauth_token: ${q(item.token)}\n    git_protocol: https\n    oauth_token: ${q(item.token)}\n    user: ${q(user)}\n`;
    })
    .join("");
}

/** glab's config.yml. `is_oauth2` makes glab send `Authorization: Bearer`, which GitLab takes for OAuth and personal tokens alike. */
export function glabConfig(items: readonly EnvironmentForgeToken[]): string {
  const hosts = gitlab(items).map((item) =>
    [
      `    ${q(item.host)}:`,
      `        token: ${q(item.token)}`,
      `        api_host: ${q(item.apiHost ?? item.host)}`,
      `        git_protocol: https`,
      `        api_protocol: https`,
      `        is_oauth2: "true"`,
      ...(item.account ? [`        user: ${q(item.account)}`] : []),
    ].join("\n"),
  );
  return `check_update: false\ngit_protocol: https\nhosts:${hosts.length ? `\n${hosts.join("\n")}\n` : " {}\n"}`;
}

export function gitCredentials(items: readonly EnvironmentForgeToken[]): string {
  return items.map((item) => `${item.host}\t${item.username}\t${item.token}\n`).join("");
}

export function gitconfigFor(hosts: readonly string[], helper: string): string {
  return hosts.map((host) => `[credential "https://${host}"]\n\thelper = ${helper}\n`).join("");
}

/**
 * Env for runtimes and hooks: gh and glab read the agent's files, and git asks the helper for the
 * hosts known at start (per host) and for any connected later (the include the agent rewrites).
 * Never GH_TOKEN or GITLAB_TOKEN: they would override per-host settings and cover one host only.
 */
export function forgeEnv(base: Record<string, string>, paths: ForgePaths, helper: string, hosts: readonly string[]): Record<string, string> {
  const entries: [string, string][] = [...hosts.map((host): [string, string] => [`credential.https://${host}.helper`, helper]), ["include.path", paths.gitconfig]];
  const inherited = Number.parseInt(base.GIT_CONFIG_COUNT ?? "0", 10);
  const start = Number.isFinite(inherited) && inherited > 0 ? inherited : 0;
  const out: Record<string, string> = { GH_CONFIG_DIR: paths.gh, GLAB_CONFIG_DIR: paths.glab, GIT_CONFIG_COUNT: String(start + entries.length) };
  entries.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  return out;
}

function writeAtomic(path: string, content: string, owner: Owner | undefined): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  if (owner) chownSync(tmp, owner.uid, owner.gid);
  renameSync(tmp, path);
}

function ensureDir(path: string, owner: Owner | undefined): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (owner) chownSync(path, owner.uid, owner.gid);
}

/** Writes every file from one token list; each file is replaced atomically, so readers never see half of one. */
export function writeForgeFiles(paths: ForgePaths, items: readonly EnvironmentForgeToken[], helper: string, owner: Owner | undefined): void {
  for (const dir of [paths.dir, paths.gh, paths.glab]) ensureDir(dir, owner);
  writeAtomic(join(paths.gh, "hosts.yml"), ghHosts(items), owner);
  if (!existsSync(join(paths.gh, "config.yml"))) writeAtomic(join(paths.gh, "config.yml"), `version: "1"\ngit_protocol: https\n`, owner);
  writeAtomic(join(paths.glab, "config.yml"), glabConfig(items), owner);
  writeAtomic(paths.credentials, gitCredentials(items), owner);
  writeAtomic(paths.gitconfig, gitconfigFor(items.map((item) => item.host), helper), owner);
}

/** As root, every git on the machine (docker exec, ssh sessions) includes the agent's helper config. */
export function includeInSystemGitconfig(path: string, include: string): void {
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (current.includes(`path = ${include}`)) return;
  writeFileSync(path, `${current}${current && !current.endsWith("\n") ? "\n" : ""}# Added by hangar-init: forge credentials from the credential agent.\n[include]\n\tpath = ${include}\n`, { mode: 0o644 });
}

async function getJson(access: HangarAccess, path: string, fetchImpl: typeof fetch): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetchImpl(`${access.url.replace(/\/$/, "")}${path}`, {
      headers: { authorization: `Bearer ${access.token}`, accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`cannot reach the broker at ${access.url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok && response.status !== 404) {
    const message = (body as { error?: { message?: string } } | undefined)?.error?.message;
    throw new Error(`the broker answered ${response.status}${message ? `: ${message}` : ""}`);
  }
  return { status: response.status, body };
}

/** Everything the agent writes, in one fetch; a broker without /v1/environment/credentials still serves forge tokens. */
export async function fetchCredentials(access: HangarAccess, fetchImpl: typeof fetch = fetch): Promise<EnvironmentCredentials> {
  const current = await getJson(access, "/v1/environment/credentials", fetchImpl);
  if (current.status !== 404) {
    const parsed = EnvironmentCredentials.safeParse(current.body);
    if (!parsed.success) throw new Error("the broker sent credentials in an unexpected shape");
    return parsed.data;
  }
  const legacy = await getJson(access, "/v1/environment/forge-tokens", fetchImpl);
  const parsed = EnvironmentForgeTokens.safeParse(legacy.body);
  if (legacy.status === 404 || !parsed.success) throw new Error("the broker sent forge tokens in an unexpected shape");
  return { forges: parsed.data.items };
}

/** When to fetch next after a success: every REFRESH_MS, sooner when a token expires before that. */
export function nextDelay(items: readonly { expiresAt?: string | undefined }[], now: number): number {
  const expiries = items.map((item) => Date.parse(item.expiresAt ?? "")).filter((at) => Number.isFinite(at));
  const soonest = expiries.length ? Math.min(...expiries) - EXPIRY_LEAD_MS - now : REFRESH_MS;
  return Math.max(MIN_DELAY_MS, Math.min(REFRESH_MS, soonest));
}

export interface CredentialAgentOptions {
  access: HangarAccess;
  paths: ForgePaths;
  helper: string;
  owner: Owner | undefined;
  onReport: (forge: { lastRefreshAt?: string; hosts: string[]; error?: string }) => void;
  log: (line: string) => void;
  /** After each successful fetch: the owner's Artifactory credential, or undefined when there is none. */
  onArtifactory?: (artifactory: EnvironmentArtifactory | undefined) => void | Promise<void>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Retries before `start` resolves without tokens (the bootstrap clone falls back to askpass). */
  initialAttempts?: number;
  initialRetryMs?: number;
}

/**
 * Keeps the forge files fresh for the life of the environment. A broker outage keeps the last good
 * files and retries with backoff; it never fails bootstrap.
 */
export function credentialAgent(options: CredentialAgentOptions) {
  const now = options.now ?? Date.now;
  let items: EnvironmentForgeToken[] = [];
  let artifactory: EnvironmentArtifactory | undefined;
  let lastRefreshAt: string | undefined;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const attempt = async (): Promise<boolean> => {
    try {
      const credentials = await fetchCredentials(options.access, options.fetch);
      items = credentials.forges;
      artifactory = credentials.artifactory;
      writeForgeFiles(options.paths, items, options.helper, options.owner);
      await options.onArtifactory?.(artifactory);
      lastRefreshAt = new Date(now()).toISOString();
      failures = 0;
      options.onReport({ lastRefreshAt, hosts: items.map((item) => item.host) });
      return true;
    } catch (error) {
      failures++;
      const message = error instanceof Error ? error.message : String(error);
      options.log(`forge tokens: ${message}`);
      options.onReport({ ...(lastRefreshAt ? { lastRefreshAt } : {}), hosts: items.map((item) => item.host), error: message });
      return false;
    }
  };

  const schedule = (ok: boolean) => {
    if (stopped) return;
    const delay = ok ? nextDelay([...items, ...(artifactory ? [artifactory] : [])], now()) : Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** Math.min(failures - 1, 6));
    timer = setTimeout(() => void attempt().then(schedule), delay);
    timer.unref?.();
  };

  return {
    get items(): readonly EnvironmentForgeToken[] {
      return items;
    },
    get artifactory(): EnvironmentArtifactory | undefined {
      return artifactory;
    },
    /** Resolves once tokens are written, or after a few quick retries without them. */
    async start(): Promise<readonly EnvironmentForgeToken[]> {
      const attempts = options.initialAttempts ?? 4;
      let ok = false;
      for (let i = 0; i < attempts && !ok && !stopped; i++) {
        if (i > 0) await sleep((options.initialRetryMs ?? 1000) * i);
        ok = await attempt();
      }
      schedule(ok);
      return items;
    },
    /** Fetch now, outside the schedule (tests, and a future signal). */
    refresh: () => attempt(),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
export type CredentialAgent = ReturnType<typeof credentialAgent>;
