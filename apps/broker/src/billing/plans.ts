import type { BillingStatus, PlanFeature, PlanName, PlanQuota } from "@hangar/protocol";
import type { Decision } from "../broker/entitlements.ts";
import type { SubscriptionStatus } from "./provider.ts";

/**
 * The entitlement matrix (billing.md, "Plans" and "Grace and downgrade"), as pure functions of an org's
 * subscription, the deployment's payment settings and the time: no I/O, so every cell is a unit test.
 */

/**
 * What Personal lacks and Team has. Webhooks are not here: Personal has them too, up to its `webhook_endpoints`
 * quota (billing.md), so they are limited by `quota`, not refused by `decide`.
 */
export const TEAM_FEATURES: ReadonlySet<PlanFeature> = new Set(["shared_envs", "shared_templates", "zones", "team_costs", "budgets", "sso", "audit_export"]);
/** Every plan has these, up to its quota. */
export const EVERY_PLAN: ReadonlySet<PlanFeature> = new Set(["webhooks"]);
/** Enterprise only. */
export const ENTERPRISE_FEATURES: ReadonlySet<PlanFeature> = new Set(["scim", "siem", "custom_zone_plugins"]);

/** An org's subscription as the billing tables keep it. */
export interface Subscription {
  status: SubscriptionStatus;
  /** Set by a failed payment, cleared by one that goes through. */
  graceUntil: Date | undefined;
  /** When the provider last said what it is: a past_due one with no failed payment seen gets its grace from then. */
  stateAt: Date;
}

export interface Payments {
  /** `none`: the free beta. */
  provider: "none" | "paddle";
  /** With a provider: the day Team needs a subscription. */
  requiredFrom: Date | undefined;
  graceDays: number;
}

export interface Standing {
  plan: PlanName;
  status: BillingStatus;
  graceUntil?: Date | undefined;
}

const DAY = 86_400_000;

/**
 * Where an org (or a person with no org: `subscription` undefined) stands now. In order: an Enterprise agreement;
 * the beta; a subscription that is paid, or in its grace; the notice period, during which nothing changes for
 * anyone; then read-only Team (lapsed, canceled) or Personal.
 */
export function standing(input: { payments: Payments; now: Date; enterprise: boolean; subscription: Subscription | undefined }): Standing {
  const { payments, now, subscription } = input;
  if (input.enterprise) return { plan: "enterprise", status: "enterprise" };
  if (payments.provider === "none") return { plan: "team", status: "beta" };
  const grace = subscription && subscription.status !== "canceled" && subscription.status !== "paused" ? (subscription.graceUntil ?? (subscription.status === "past_due" ? new Date(subscription.stateAt.getTime() + payments.graceDays * DAY) : undefined)) : undefined;
  if (subscription && grace && now < grace) return { plan: "team", status: "grace", graceUntil: grace };
  if (subscription && !grace && (subscription.status === "active" || subscription.status === "trialing")) return { plan: "team", status: "active" };
  if (payments.requiredFrom && now < payments.requiredFrom) return { plan: "team", status: "notice" };
  if (subscription && grace) return { plan: "personal", status: "lapsed", graceUntil: grace };
  if (subscription?.status === "paused") return { plan: "personal", status: "paused" };
  if (subscription) return { plan: "personal", status: "canceled" };
  return { plan: "personal", status: "none" };
}

/** Whether a plan in this standing has `feature`; a denial says why (`grace_expired` once grace has run out). */
export function decide(state: Standing, feature: PlanFeature): Decision {
  const has = state.plan === "enterprise" || EVERY_PLAN.has(feature) || (state.plan === "team" && TEAM_FEATURES.has(feature));
  if (has) return { allowed: true };
  return { allowed: false, reason: state.status === "lapsed" ? "grace_expired" : "plan" };
}

export interface PlanQuotas {
  team: { hostedStorageGbPerSeat: number };
  personal: { hostedStorageGb: number; webhookEndpoints: number };
}

const GB = 1024 ** 3;

/** A quota in this standing, for an org of `seats` members (a person alone: 1). `Infinity` is unlimited. */
export function quota(state: Standing, which: PlanQuota, seats: number, plans: PlanQuotas): number {
  if (state.plan === "enterprise") return Infinity;
  if (state.plan === "team") return which === "webhook_endpoints" ? Infinity : plans.team.hostedStorageGbPerSeat * Math.max(1, seats) * GB;
  return which === "webhook_endpoints" ? plans.personal.webhookEndpoints : plans.personal.hostedStorageGb * GB;
}
