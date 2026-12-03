import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ErrorBody, HangarError, IDENTITY_DEFAULT_AUDIENCE, IdentityAudience, IdentityTokenResponse } from "@hangar/protocol";
import { bundlePaths } from "./paths.ts";

/**
 * `hangar network hosts` and `hangar identity token` inside an environment (next.md section 19): the peers'
 * names and addresses, for platforms where they could not be written to /etc/hosts, and workload identity
 * tokens, from the file the control runtime keeps fresh or, for another audience, from the broker.
 */

export class NetworkUsageError extends Error {
  override name = "UsageError";
}

interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  env?: Record<string, string | undefined>;
}

/** `127.77.0.2 api.staging.hangar api` lines: the address, then the names. */
export function parseHosts(text: string): { address: string; names: string[] }[] {
  return text
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean)
    .map((line) => {
      const [address, ...names] = line.split(/\s+/);
      return { address: address!, names };
    });
}

function hosts(argv: string[], io: Io): number {
  const { values } = parseArgs({ args: argv, options: { json: { type: "boolean" } }, allowPositionals: false });
  const env = io.env ?? process.env;
  const file = env.HANGAR_PEERS ?? join(bundlePaths(env).network, "hosts");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new HangarError("not_found", `no peers' names at ${file}: this environment is in no network yet, or its control runtime has not joined (hangar network add <network> <env>)`);
  }
  const entries = parseHosts(text);
  if (values.json) io.out(`${JSON.stringify(entries, null, 2)}\n`);
  else if (!entries.length) io.err("this environment's networks have no other members yet\n");
  else io.out(text.endsWith("\n") ? text : `${text}\n`);
  return 0;
}

/** When a JWT expires (ms since the epoch), from its `exp`; 0 when it does not say. */
function expiresAt(jwt: string): number {
  try {
    const exp = (JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

const BY_STATUS = { 400: "invalid_spec", 401: "unauthorized", 403: "forbidden", 404: "not_found", 429: "quota_exceeded" } as const;

async function token(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { audience: { type: "string" }, json: { type: "boolean" } }, allowPositionals: false });
  const env = io.env ?? process.env;
  const audience = values.audience ?? IDENTITY_DEFAULT_AUDIENCE;
  const parsed = IdentityAudience.safeParse(audience);
  if (!parsed.success) throw new NetworkUsageError(`--audience: ${parsed.error.issues[0]!.message}`);
  // The default audience's token is kept fresh in a file by the control runtime; others come from the broker.
  if (audience === IDENTITY_DEFAULT_AUDIENCE && !values.json) {
    const file = env.HANGAR_IDENTITY_TOKEN_FILE ?? join(bundlePaths(env).identity, "token");
    try {
      const kept = readFileSync(file, "utf8").trim();
      // Only while it has a minute left: a runtime that stopped refreshing it leaves an expired one behind.
      if (kept && expiresAt(kept) > Date.now() + 60_000) {
        io.out(`${kept}\n`);
        return 0;
      }
    } catch {
      // Not written yet: ask the broker.
    }
  }
  const accessFile = env.HANGAR_ACCESS_FILE ?? "/run/hangar/hangar-access.json";
  let access: { url: string; token: string };
  try {
    access = JSON.parse(readFileSync(accessFile, "utf8")) as { url: string; token: string };
  } catch {
    throw new HangarError("unauthorized", `no broker credential at ${accessFile}: workload identity is not available in this environment`);
  }
  let response: Response;
  try {
    response = await fetch(`${access.url.replace(/\/$/, "")}/v1/environment/identity-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
      body: JSON.stringify({ audience }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new HangarError("backend_unavailable", `cannot reach Hangar at ${access.url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  if (!response.ok) {
    const error = ErrorBody.safeParse(body.error);
    if (error.success) throw HangarError.from(error.data);
    throw new HangarError(BY_STATUS[response.status as keyof typeof BY_STATUS] ?? (response.status >= 500 ? "backend_unavailable" : "internal"), `the broker answered HTTP ${response.status}`);
  }
  const answer = IdentityTokenResponse.parse(body);
  io.out(values.json ? `${JSON.stringify({ ...answer, audience }, null, 2)}\n` : `${answer.token}\n`);
  return 0;
}

/** `hosts` or `token`, with their arguments. */
export async function main(argv: string[], io: Io): Promise<number> {
  const [verb, ...rest] = argv;
  try {
    if (verb === "hosts") return hosts(rest, io);
    if (verb === "token") return await token(rest, io);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) throw new NetworkUsageError((error as Error).message);
    throw error;
  }
  throw new NetworkUsageError(`unknown command ${verb ?? ""}`);
}
