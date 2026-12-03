import { HangarError, type BillingConflict, type BillingInvoice, type BillingRedirect, type BillingView, type PlanFeature, type PlanQuota } from "@hangar/protocol";
import type { Principal } from "./auth.ts";

/**
 * Entitlements (billing.md): the one checker every gated code path calls. This file is all a self-hosted
 * broker has of billing: `allowAll`, which allows every feature and sets no quota, without touching the
 * database or the network. `cloud` mode loads `../billing/` (import()ed by createBroker, never statically)
 * and binds its plan-based checker instead.
 */

/** Who an action is for: a person, and the org (its slug) whose plan covers it, if any. */
export interface Subject {
  userId: string;
  org?: string | undefined;
}

export type Decision = { allowed: true } | { allowed: false; reason: "plan" | "grace_expired"; upgradeUrl?: string };

export interface Entitlements {
  check(subject: Subject, feature: PlanFeature): Promise<Decision>;
  /** `Infinity` when unlimited. */
  limit(subject: Subject, quota: PlanQuota): Promise<number>;
}

/** Self-hosted: everything, always, with no I/O. */
export const allowAll: Entitlements = Object.freeze({
  check: async () => ({ allowed: true }) as const,
  limit: async () => Infinity,
});

/** How each feature is named to a person ("Zones are part of Team"). */
const FEATURE_WORDS: Record<PlanFeature, string> = {
  shared_envs: "Sharing environments is",
  shared_templates: "Shared templates are",
  zones: "Zones are",
  team_costs: "Team cost dashboards are",
  budgets: "Budgets are",
  webhooks: "Webhook delivery is",
  sso: "Single sign-on is",
  audit_export: "Audit log export is",
  scim: "SCIM is",
  siem: "SIEM streaming is",
  custom_zone_plugins: "Custom zone plugins are",
};

const ENTERPRISE_ONLY: ReadonlySet<PlanFeature> = new Set(["scim", "siem", "custom_zone_plugins"]);

/** The `plan_required` refusal for a denied decision, naming the feature and where to subscribe. */
export function planRequired(feature: PlanFeature, decision: Exclude<Decision, { allowed: true }>, subject: Subject): HangarError {
  const plan = ENTERPRISE_ONLY.has(feature) ? "Enterprise" : "Team";
  const what = `${FEATURE_WORDS[feature]} part of ${plan}`;
  const why =
    decision.reason === "grace_expired"
      ? `${subject.org ? `${subject.org}'s` : "Your"} last payment did not go through and its grace period has ended, so ${plan} features are read-only until it does`
      : subject.org
        ? `${subject.org} is not on ${plan}`
        : `you are on Personal; ${plan} is per org, so create one or use an org you are in`;
  const next = decision.upgradeUrl ? `. An owner or admin of ${subject.org} can subscribe at ${decision.upgradeUrl}` : "";
  return new HangarError("plan_required", `${what}: ${why}${next}`);
}

/** Throws `plan_required` unless `subject` may use `feature`. */
export async function requireFeature(entitlements: Entitlements, subject: Subject, feature: PlanFeature): Promise<void> {
  const decision = await entitlements.check(subject, feature);
  if (!decision.allowed) throw planRequired(feature, decision, subject);
}

/** What the broker asks of the billing module, which exists only in cloud mode. */
export interface BillingService {
  readonly entitlements: Entitlements;
  /** `none` (the free beta) or the payment provider's kind. */
  readonly payments: "none" | "paddle";
  view(user: Principal, slug: string): Promise<BillingView>;
  checkout(user: Principal, slug: string, body: unknown): Promise<BillingRedirect>;
  portal(user: Principal, slug: string): Promise<BillingRedirect>;
  invoices(user: Principal, slug: string): Promise<BillingInvoice[]>;
  invoice(user: Principal, slug: string, id: string): Promise<BillingRedirect>;
  /** A provider's webhook: verified, recorded once by its event id, applied in order. Not found for any provider but the configured one. */
  webhook(provider: string, headers: Record<string, string | string[] | undefined>, body: Uint8Array): Promise<{ ok: true; duplicate?: boolean }>;
  /** The org's members changed: its subscription's quantity follows after the debounce. */
  seatsChanged(slug: string): Promise<void>;
  /** `users`' role in the org changed, or they left it: a checkout one of them opened goes once they are not an admin. */
  rolesChanged(slug: string, users: readonly string[]): Promise<void>;
  /** Operator admins: what the provider said that Hangar's records refused, newest first (open ones unless `all`). */
  conflicts(user: Principal, all: boolean): Promise<BillingConflict[]>;
  /** Operator admins: marks a conflict looked into. */
  resolveConflict(user: Principal, id: string): Promise<BillingConflict>;
  /** Operator admins: binds a subscription made outside Hangar's checkout to an org, once checked at the provider. */
  bind(user: Principal, subscriptionRef: string, body: unknown): Promise<{ org: string; subscription: string; status: string }>;
  /** Refuses deleting an org with a subscription still running; cancels its unpaid checkout. */
  beforeOrgDelete(slug: string): Promise<void>;
  /** The payment provider's checkout page (Paddle's default payment link), with its own content security policy. */
  payPage(): { html: string; csp: string };
  /** The `billing-sync` job: seats, then the reconcile. Absent without a payment provider. */
  readonly sync?: { everyMs: number; run(batch: number, cursor: string | undefined): Promise<{ counts: Record<string, number>; next: string }> } | undefined;
}
