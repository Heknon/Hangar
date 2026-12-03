import { HangarError, RetentionSettings, type Policy, type RetentionView } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { Audited } from "./audit.ts";
import type { Store } from "./store.ts";

export type RetentionKind = keyof RetentionView["effective"];
export const RETENTION_KINDS: readonly RetentionKind[] = ["deletedDays", "costLedgerDays", "auditDays"];

/** A kind's bounds in days: policy's floor and ceiling (1 and 3650 when unset) and the default for owners who chose nothing. */
export interface RetentionRule {
  min: number;
  max: number;
  default: number;
}

const DAY_MS = 86_400_000;

/**
 * Retention is the owner's choice (next.md section 17): a user for what they own, an org (its admins) for
 * the org's. Policy sets a floor and a ceiling; a choice outside them is refused when made, and clamped
 * when policy changes later. Pruning happens in Postgres, per owner, in one statement per kind (see Store).
 */
export class Retention {
  readonly #store: Store;
  readonly #policy: () => Policy;
  readonly #audited: Audited;
  readonly #deletedDefault: number | undefined;
  readonly #now: () => number;

  constructor(options: { store: Store; policy: () => Policy; audited: Audited; now: () => number; deletedDaysDefault?: number | undefined }) {
    this.#store = options.store;
    this.#policy = options.policy;
    this.#audited = options.audited;
    this.#now = options.now;
    this.#deletedDefault = options.deletedDaysDefault;
  }

  rule(kind: RetentionKind): RetentionRule {
    const bounds = this.#policy().retention[kind];
    const min = bounds.min ?? 1;
    const max = bounds.max ?? 3650;
    // broker.yaml's older `retention.deletedDays` still sets the default when policy leaves it at its own.
    const fallback = kind === "deletedDays" && this.#deletedDefault !== undefined ? this.#deletedDefault : bounds.default;
    return { min, max, default: Math.min(max, Math.max(min, fallback)) };
  }

  rules(): Record<RetentionKind, RetentionRule> {
    return Object.fromEntries(RETENTION_KINDS.map((kind) => [kind, this.rule(kind)])) as Record<RetentionKind, RetentionRule>;
  }

  async view(owner: string): Promise<RetentionView> {
    const settings = (await this.#store.getRetention(owner)) ?? {};
    const effective = Object.fromEntries(
      RETENTION_KINDS.map((kind) => {
        const rule = this.rule(kind);
        return [kind, Math.min(rule.max, Math.max(rule.min, settings[kind] ?? rule.default))];
      }),
    ) as RetentionView["effective"];
    const bounds = Object.fromEntries(
      RETENTION_KINDS.map((kind) => {
        const set = this.#policy().retention[kind];
        return [kind, { ...(set.min ? { min: set.min } : {}), ...(set.max ? { max: set.max } : {}), default: this.rule(kind).default }];
      }),
    ) as RetentionView["bounds"];
    return { settings, effective, bounds };
  }

  /** Replaces the owner's choices (a kind left out goes back to the default). `actor` is who chose, for the audit. */
  async put(actor: string, owner: string, body: unknown): Promise<RetentionView> {
    const settings = parseOrThrow(RetentionSettings.strict(), body, "retention");
    return this.#audited(actor, "retention.set", async () => {
      for (const kind of RETENTION_KINDS) {
        const days = settings[kind];
        if (days === undefined) continue;
        const { min, max } = this.rule(kind);
        if (days < min || days > max) throw new HangarError("policy_denied", `policy keeps ${kind} between ${min} and ${max} days (retention.${kind})`, { path: kind });
      }
      await this.#store.putRetention(owner, settings, actor);
      return this.view(owner);
    }, () => owner);
  }

  /** When something of `owner`'s deleted at `deletedAt` stops being resumable. */
  async deletedUntil(owner: string, deletedAt: string): Promise<number> {
    return Date.parse(deletedAt) + (await this.view(owner)).effective.deletedDays * DAY_MS;
  }

  /** Forgets, per owner, deleted environments and audit entries past what that owner keeps. */
  async prune(): Promise<{ environments: number; audit: number }> {
    const now = new Date(this.#now()).toISOString();
    const pruned = { environments: await this.#store.pruneDeleted(now, this.rule("deletedDays")), audit: await this.#store.pruneAudit(now, this.rule("auditDays")) };
    // A deleted org's slug comes free once nothing is kept under it.
    await this.#store.purgeOrgTombstones();
    return pruned;
  }
}
