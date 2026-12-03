import { HangarError, ProbeResult, type Capabilities, type DiskMethod, type ProbeCheck, type ProbeScope } from "@hangar/protocol";
import { redactSecrets } from "@hangar/telemetry";
import type { Db, Row } from "./db.ts";
import type { ProviderScope } from "./store.ts";

/**
 * Stored probe results (next.md section 6): what works for one provider in one scope, checked when the
 * provider is hooked up, daily, when its config changes, the first time a scope is used, on demand, and soon
 * after the provider answered `unsupported` for something its last probe said worked. The broker picks a fork
 * method from these alone, so a user's request never tries a method that is known not to work.
 *
 * Kept apart from the environment store: this is the provider's state, not an environment's.
 */

/** Which provider: a shared one by its name, or a user's own by owner and name. */
export interface ProbeKey {
  providerScope: ProviderScope;
  providerOwner: string;
  provider: string;
}

export interface StoredProbe extends ProbeResult {
  /** The provider contradicted it since (`unsupported`): a re-probe is due. */
  stale: boolean;
}

/** One scope's key: its entries sorted, so `{a, b}` and `{b, a}` are one scope. */
export const scopeKey = (scope: ProbeScope): string => JSON.stringify(Object.entries(scope).sort(([a], [b]) => a.localeCompare(b)));

/** How old a result may get before the reaper checks the scope again. */
export const PROBE_MAX_AGE_MS = 24 * 3600_000;

const fromRow = (row: Row): StoredProbe => ({
  checkedAt: new Date(row.checked_at as string | Date).toISOString(),
  scope: row.scope as ProbeScope,
  results: row.results as Record<string, ProbeCheck>,
  stale: row.stale === true,
});

export class ProbeStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** The result stored for `scope` (the provider's default scope when empty). */
  async get(key: ProbeKey, scope: ProbeScope = {}): Promise<StoredProbe | undefined> {
    const { rows } = await this.#db.query("select * from probe_results where provider_scope = $1 and provider_owner = $2 and provider = $3 and request_scope = $4", [key.providerScope, key.providerOwner, key.provider, scopeKey(scope)]);
    return rows[0] && fromRow(rows[0]);
  }

  /** Every scope's result for a provider, newest first. */
  async list(key: ProbeKey): Promise<StoredProbe[]> {
    const { rows } = await this.#db.query("select * from probe_results where provider_scope = $1 and provider_owner = $2 and provider = $3 order by checked_at desc", [key.providerScope, key.providerOwner, key.provider]);
    return rows.map(fromRow);
  }

  /** Stores what a probe of `requested` found (the provider fills in its defaults in `result.scope`). */
  async put(key: ProbeKey, requested: ProbeScope, result: ProbeResult): Promise<void> {
    const parsed = withoutSecrets(ProbeResult.parse(result));
    await this.#db.query(
      `insert into probe_results (provider_scope, provider_owner, provider, request_scope, scope, checked_at, results, stale) values ($1, $2, $3, $4, $5, $6, $7, false)
       on conflict (provider_scope, provider_owner, provider, request_scope) do update set scope = excluded.scope, checked_at = excluded.checked_at, results = excluded.results, stale = false`,
      [key.providerScope, key.providerOwner, key.provider, scopeKey(requested), JSON.stringify(parsed.scope), parsed.checkedAt, JSON.stringify(parsed.results)],
    );
  }

  /**
   * The provider said `unsupported` for `capability`: it is unavailable from now on, with the provider's
   * reason, and the scope is due for a re-probe.
   */
  async markUnavailable(key: ProbeKey, requested: ProbeScope, capability: string, reason: string): Promise<void> {
    await this.#db.query(
      `update probe_results set results = jsonb_set(results, array[$5::text], $6::jsonb, true), stale = true
       where provider_scope = $1 and provider_owner = $2 and provider = $3 and request_scope = $4`,
      [key.providerScope, key.providerOwner, key.provider, scopeKey(requested), capability, JSON.stringify({ available: false, reason: redactSecrets(reason) })],
    );
  }

  /** Results the reaper should check again: contradicted since, or older than `before`. */
  async due(before: string): Promise<(ProbeKey & { scope: ProbeScope })[]> {
    const { rows } = await this.#db.query("select provider_scope, provider_owner, provider, request_scope from probe_results where stale or checked_at < $1 order by checked_at limit 50", [before]);
    return rows.map((row) => ({
      providerScope: row.provider_scope as ProviderScope,
      providerOwner: String(row.provider_owner),
      provider: String(row.provider),
      scope: Object.fromEntries(JSON.parse(String(row.request_scope)) as [string, string][]),
    }));
  }

  /** A provider removed, or its config changed: what was found about it no longer holds. */
  async forget(key: ProbeKey): Promise<void> {
    await this.#db.query("delete from probe_results where provider_scope = $1 and provider_owner = $2 and provider = $3", [key.providerScope, key.providerOwner, key.provider]);
  }
}

/**
 * A probe's results are the provider's own words, shown to users as they are and stored: a careless provider
 * that repeats a credential in a reason must not have it stored or shown.
 */
export function withoutSecrets(result: ProbeResult): ProbeResult {
  const results = Object.fromEntries(Object.entries(result.results).map(([name, check]) => [name, Object.fromEntries(Object.entries(check).map(([k, v]) => [k, typeof v === "string" ? redactSecrets(v) : v]))]));
  return { ...result, results: results as ProbeResult["results"] };
}

/** Whether the provider says anything a probe can check: disk snapshots or a disk fork method. */
export const probes = (capabilities: Capabilities): boolean => !!capabilities.snapshots?.disk || (capabilities.fork?.methods.length ?? 0) > 0;

/** The capability name a probe reports for a fork method. */
export const forkCapability = (method: DiskMethod) => `fork.${method}`;

/**
 * The disk methods worth trying, best first, from what the provider advertises and what its probe found:
 * each one the probe did not find available is skipped, with its reason. No probe result means none of them.
 */
export function usableMethods(capabilities: Capabilities, probe: ProbeResult | undefined): { usable: DiskMethod[]; skipped: { method: DiskMethod; reason: string }[] } {
  const usable: DiskMethod[] = [];
  const skipped: { method: DiskMethod; reason: string }[] = [];
  for (const method of capabilities.fork?.methods ?? []) {
    const check = probe?.results[forkCapability(method)];
    if (check?.available) usable.push(method);
    else skipped.push({ method, reason: check?.reason ?? (probe ? "the provider's probe did not report it" : "the provider has not been probed") });
  }
  return { usable, skipped };
}

/** What a probe that could not run says about every capability it was asked to check. */
export function failedProbe(capabilities: Capabilities, scope: ProbeScope, error: unknown, now: number): ProbeResult {
  const reason = error instanceof HangarError && error.code === "unsupported" ? "the provider has no probe, so this cannot be checked" : `the probe could not run: ${error instanceof Error ? error.message : String(error)}`;
  const names = [...(capabilities.fork?.methods ?? []).map(forkCapability), ...(capabilities.snapshots?.disk ? ["snapshots.disk"] : [])];
  return { checkedAt: new Date(now).toISOString(), scope, results: Object.fromEntries(names.map((name) => [name, { available: false, reason }])) };
}
