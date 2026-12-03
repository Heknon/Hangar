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
  /** Hangar's org id, from the custom data the checkout set; unknown for a subscription made elsewhere. */
  orgId: string | undefined;
  status: SubscriptionStatus;
  interval: BillingInterval;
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
  /** Verified, recorded, and of no consequence (a customer's details changed, an adjustment). */
  | { type: "ignored"; id: string; occurredAt: Date; providerType: string };

export interface PaymentProvider {
  readonly kind: "paddle";
  /** A hosted checkout page for `seats` seats of `plan`, billed every `interval`. */
  checkoutUrl(org: OrgRef, plan: "team", seats: number, interval: BillingInterval): Promise<string>;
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
