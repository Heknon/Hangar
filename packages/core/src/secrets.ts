import { readFileSync } from "node:fs";
import { HangarError, type Policy } from "@hangar/protocol";

/** Per-user credentials (e.g. a GitLab token) stored by the broker, looked up by provider name. */
export type UserCredentialLookup = (user: string, provider: string) => Promise<string | undefined>;

export interface SecretResolverOptions {
  env?: NodeJS.ProcessEnv;
  userCredential?: UserCredentialLookup;
  fetch?: typeof fetch;
}

/**
 * Resolve secret values at create (and start) time from the backend refs policy names:
 * `env:NAME`, `file:/path`, `user:<provider>` (per-user, so environments act as the user) and
 * `vault:<mount>/<path>#<key>` (KV v2, via VAULT_ADDR and VAULT_TOKEN).
 */
export async function resolveSecrets(
  names: readonly string[],
  policy: Policy,
  user: string,
  options: SecretResolverOptions = {},
): Promise<Record<string, string>> {
  const env = options.env ?? process.env;
  const out: Record<string, string> = {};
  for (const name of names) {
    const ref = policy.secrets[name]?.from;
    if (!ref) throw new HangarError("policy_denied", `secret ${name} is not defined by policy`);
    const [scheme, ...rest] = ref.split(":");
    const target = rest.join(":");
    let value: string | undefined;
    if (scheme === "env") value = env[target];
    else if (scheme === "file") value = readFileSync(target, "utf8").trim();
    else if (scheme === "user") value = await options.userCredential?.(user, target);
    else if (scheme === "vault") value = await readVault(target, env, options.fetch ?? fetch);
    else throw new HangarError("invalid_spec", `secret ${name} has an unknown backend ${scheme}`);
    if (value === undefined || value === "") {
      throw new HangarError("forbidden", `secret ${name} has no value for user ${user} (${scheme}:${target})`);
    }
    out[name] = value;
  }
  return out;
}

async function readVault(target: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<string | undefined> {
  const [path, key] = target.split("#");
  const addr = env.VAULT_ADDR;
  if (!addr || !env.VAULT_TOKEN || !path || !key) {
    throw new HangarError("backend_unavailable", `vault secret ${target} needs VAULT_ADDR, VAULT_TOKEN and a path#key ref`);
  }
  const [mount, ...secretPath] = path.split("/");
  const response = await fetchImpl(`${addr.replace(/\/$/, "")}/v1/${mount}/data/${secretPath.join("/")}`, {
    headers: { "X-Vault-Token": env.VAULT_TOKEN },
  });
  if (!response.ok) throw new HangarError("backend_unavailable", `vault returned ${response.status} for ${path}`);
  const body = (await response.json()) as { data?: { data?: Record<string, string> } };
  return body.data?.data?.[key];
}

/** Replace `${secret:name}` with its value. Used only when writing files inside the environment. */
export function expandSecrets(value: string, secrets: Record<string, string>): string {
  return value.replace(/\$\{secret:([A-Za-z0-9_.-]+)\}/g, (_, name: string) => {
    const secret = secrets[name];
    if (secret === undefined) throw new HangarError("invalid_spec", `secret ${name} has no value`);
    return secret;
  });
}
