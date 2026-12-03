import { z } from "zod";

/**
 * Plans and billing (docs/design/billing.md). Only the hosted service (`cloud` mode) has any of this: a
 * self-hosted broker answers none of these routes and allows every feature.
 */

/** Personal is free for one person; Team is per seat; Enterprise is set by the operator. */
export const PlanName = z.enum(["personal", "team", "enterprise"]);
export type PlanName = z.infer<typeof PlanName>;

/** What Hangar gates on a plan: each is checked at the action, never only in a client. */
export const PlanFeature = z.enum(["shared_envs", "shared_templates", "zones", "team_costs", "budgets", "webhooks", "sso", "audit_export", "scim", "siem", "custom_zone_plugins"]);
export type PlanFeature = z.infer<typeof PlanFeature>;

/** Limits a plan sets; unlimited is `null` on the wire. */
export const PlanQuota = z.enum(["webhook_endpoints", "hosted_storage_bytes"]);
export type PlanQuota = z.infer<typeof PlanQuota>;

export const BillingInterval = z.enum(["month", "year"]);
export type BillingInterval = z.infer<typeof BillingInterval>;

/**
 * Where an org stands:
 * - `beta`: no payment provider is configured, so every account has Team for free;
 * - `notice`: payments are on, and Team needs a subscription from `requiredFrom`, not yet;
 * - `active`: subscribed and paid (or trialing);
 * - `grace`: the last payment failed, and Team keeps working until `graceUntil`;
 * - `lapsed`: grace ran out, so Team features are read-only until a payment goes through;
 * - `canceled`: the subscription ended, so Team features are read-only;
 * - `paused`: the subscription is paused at the payment provider, so Team features are read-only until it resumes;
 * - `none`: payments are required and the org has never subscribed;
 * - `enterprise`: set by the operator.
 */
export const BillingStatus = z.enum(["beta", "notice", "active", "grace", "lapsed", "canceled", "paused", "none", "enterprise"]);
export type BillingStatus = z.infer<typeof BillingStatus>;

/** GET /v1/orgs/{slug}/billing: for the org's owners and admins, in cloud mode only. */
export const BillingView = z.object({
  org: z.string(),
  /** `none`: the free beta, with nothing to buy. */
  payments: z.enum(["none", "paddle"]),
  /** The plan in effect now. */
  plan: PlanName,
  status: BillingStatus,
  /** Prices per seat, in `currency`, as decimal strings (`"5.00"`). */
  price: z.object({ currency: z.string(), monthly: z.string(), yearlyPerMonth: z.string() }),
  /** Who counts as a seat: every member of the org, whatever their role. */
  seats: z.object({ members: z.number().int().nonnegative(), billed: z.number().int().nonnegative().optional() }),
  subscription: z
    .object({
      interval: BillingInterval,
      /** When the current period ends: the next invoice, or the end of a canceled one. */
      currentPeriodEnd: z.string().optional(),
      cancelAtPeriodEnd: z.boolean(),
      graceUntil: z.string().optional(),
    })
    .optional(),
  /**
   * The subscription's last payment failed and has not gone through since. Shown whatever the status: during the
   * notice period Team stays on regardless, but the owners should still fix the card.
   */
  paymentFailed: z.boolean().optional(),
  /** With payments on: the day Team needs a subscription (owners get at least 30 days' notice). */
  requiredFrom: z.string().optional(),
  quotas: z.object({ hostedStorageBytes: z.number().nullable(), webhookEndpoints: z.number().nullable() }),
  /** What the console may offer: a checkout (subscribe), the provider's portal (payment method, invoices, cancel). */
  actions: z.object({ checkout: z.boolean(), portal: z.boolean() }),
});
export type BillingView = z.infer<typeof BillingView>;

/** POST /v1/orgs/{slug}/billing:checkout. The quantity is the org's members, at least one. */
export const CheckoutRequest = z.object({ interval: BillingInterval.default("year") });
export type CheckoutRequest = z.input<typeof CheckoutRequest>;

/** The answer to a checkout or a portal request: a page of the payment provider's to send the browser to. */
export const BillingRedirect = z.object({ url: z.url() });
export type BillingRedirect = z.infer<typeof BillingRedirect>;

/** GET /v1/orgs/{slug}/billing/invoices: the org's invoices, newest first. */
export const BillingInvoice = z.object({
  id: z.string(),
  billedAt: z.string(),
  /** The total with tax, as a decimal string in `currency`. */
  total: z.string(),
  currency: z.string(),
  status: z.enum(["paid", "due", "past_due", "canceled", "refunded"]),
});
export type BillingInvoice = z.infer<typeof BillingInvoice>;

/**
 * GET /v1/billing/conflicts (operator admins): what a payment provider said that Hangar's records refused, for an
 * operator to look into. `org` is the slug when the org is known and still exists.
 */
export const BillingConflict = z.object({
  id: z.string(),
  kind: z.enum(["unbound", "custom-data-mismatch", "second-subscription", "deleted-org", "unknown-status", "price-mismatch"]),
  subscription: z.string(),
  org: z.string().optional(),
  detail: z.string(),
  at: z.string(),
  /** For a deleted org's purchase: the refund at the provider, or why it was refused (support follows it up). */
  refund: z.string().optional(),
  resolvedAt: z.string().optional(),
  resolvedBy: z.string().optional(),
});
export type BillingConflict = z.infer<typeof BillingConflict>;

/** POST /v1/billing/subscriptions/{id}:bind (operator admins): the org a subscription made outside Hangar's checkout is for. */
export const BindSubscriptionRequest = z.object({ org: z.string().min(1).max(39) });
export type BindSubscriptionRequest = z.input<typeof BindSubscriptionRequest>;
