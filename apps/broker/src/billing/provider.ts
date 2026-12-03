import type { BillingInterval, BillingInvoice } from "@hangar/protocol";

/**
 * The payment provider interface (billing.md, "Payment providers"). Everything outside an adapter works with
 * `PaymentEvent` and `SubscriptionState` only, so entitlements, grace, seats and the console are the same code
 * for every provider. The provider's own ids (`customerRef`, `subscriptionRef`) are opaque strings: nothing
 * outside the adapter reads them, and they are never telemetry.
 */

/** The org a checkout or portal is for: Hangar's own id (carried through the provider as custom data). */
export interface OrgRef {
  id: string;
  customerRef?: string | undefined;
}

export interface SubscriptionRef {
  subscriptionRef: string;
  interval: BillingInterval;
}

export type SubscriptionStatus = "active" | "trialing" | "past_due" | "paused" | "canceled";

export interface SubscriptionState {
  subscriptionRef: string;
  customerRef: string;
  /**
   * The org id in the subscription's custom data. Only a hint: the buyer can set custom data, so a subscription is
   * bound to an org by `transactionRef` (a checkout Hangar opened), never by this.
   */
  orgId: string | undefined;
  /** The checkout transaction that created the subscription, when the provider says (its created event). */
  transactionRef?: string | undefined;
  /** Undefined for a status Hangar does not know (`providerStatus`): the recorded status stands. */
  status: SubscriptionStatus | undefined;
  /** The provider's word for the status, when Hangar does not know it. */
  providerStatus?: string | undefined;
  interval: BillingInterval;
  /**
   * At least one of its items is at a configured Team price (monthly or yearly). A buyer can change a checkout's
   * items before paying (Paddle.js), so one without is never bound to an org.
   */
  teamPrice: boolean;
  seats: number;
  currentPeriodEnd: Date | undefined;
  /** Canceled at the end of the current period, still running until then. */
  cancelAtPeriodEnd: boolean;
  updatedAt: Date;
}

/** One verified webhook, in Hangar's terms. `occurredAt` orders them: an older one never undoes a newer one. */
export type PaymentEvent =
  | { type: "subscription.active" | "subscription.updated" | "subscription.canceled"; id: string; occurredAt: Date; state: SubscriptionState }
  | { type: "payment.failed" | "payment.succeeded"; id: string; occurredAt: Date; subscriptionRef: string }
  /** A refund of one of the subscription's payments was approved or rejected (or otherwise changed). */
  | { type: "refund.updated"; id: string; occurredAt: Date; subscriptionRef: string }
  /** Verified, recorded, and of no consequence (a customer's details changed, an adjustment). */
  | { type: "ignored"; id: string; occurredAt: Date; providerType: string };

/**
 * Where the refund of each of a subscription's payments stands (the provider's transaction ids: kept for support,
 * never logged). A refund asked is not a refund made: the provider approves or rejects it later.
 */
export interface RefundOutcome {
  /** Approved by the provider: refunded in full. */
  refunded: string[];
  /** Asked (now, or by an earlier try), and awaiting the provider's approval. */
  requested: string[];
  /** Asked, and rejected (or reversed) by the provider: not asked again, support refunds it by hand. */
  rejected: string[];
  /** Refunded in part before (support, in the provider's dashboard): a full refund cannot follow, support refunds the rest. */
  partly: string[];
  /** The provider refused the request itself, with its reason code. */
  refused: { transaction: string; code: string }[];
}

export interface PaymentProvider {
  readonly kind: "paddle";
  /** A hosted checkout page for `seats` seats of `plan`, billed every `interval`, and its transaction's id. */
  checkout(org: OrgRef, plan: "team", seats: number, interval: BillingInterval): Promise<{ url: string; transactionRef: string }>;
  /** Cancels a checkout nobody has paid, so it can no longer be; false when it already was paid (or is being). */
  closeCheckout(transactionRef: string): Promise<boolean>;
  /** Cancels a subscription at once, with no further charge (one for an org that no longer exists). */
  cancelNow(subscriptionRef: string): Promise<void>;
  /**
   * Asks a full refund of every completed payment a subscription took (one bought for an org that no longer exists),
   * each transaction once, and says where each stands: one asked before (an earlier try) is not asked again, only
   * looked at. A refusal of one is kept with its reason code and the rest go on; an outage (5xx, 429, no answer)
   * throws, for billing-sync to try again. Calling it again is how a pending refund's outcome is read; `refusedBefore`
   * (an earlier call's `refused`) are not asked again, and stay refused.
   */
  refundAll(subscriptionRef: string, refusedBefore?: RefundOutcome["refused"]): Promise<RefundOutcome>;
  /** One subscription as the provider has it now (an operator binding one to an org). */
  subscription(subscriptionRef: string): Promise<SubscriptionState>;
  /** The transactions of a subscription: the reconcile finds the checkout that made one it has not seen. */
  transactionsOf(subscriptionRef: string): Promise<string[]>;
  /** The provider's customer portal: payment method, invoices, cancellation. */
  portalUrl(customerRef: string, subscriptionRef: string | undefined): Promise<string>;
  /** Changes the quantity, prorated. */
  setSeats(sub: SubscriptionRef, seats: number): Promise<void>;
  /** Verifies the signature and the timestamp, and maps the event; throws `unauthorized` when either fails. */
  verifyWebhook(headers: Record<string, string | string[] | undefined>, body: Uint8Array): Promise<PaymentEvent>;
  /** Subscriptions changed since `since`: the reconcile, in case a webhook was lost. */
  listChangedSince(since: Date): Promise<SubscriptionState[]>;
  /** The subscription's invoices, newest first. */
  invoices(subscriptionRef: string): Promise<BillingInvoice[]>;
  /** A short-lived link to one invoice's PDF; not found unless it belongs to the subscription. */
  invoiceUrl(subscriptionRef: string, invoiceId: string): Promise<string>;
}
