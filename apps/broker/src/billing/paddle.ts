import { createHmac, timingSafeEqual } from "node:crypto";
import type { BlockList } from "node:net";
import { HangarError, type BillingInterval, type BillingInvoice } from "@hangar/protocol";
import { addPersonal } from "@hangar/telemetry";
import { checkedRequest, OutboundRefused } from "../broker/outbound.ts";
import type { PaymentEvent, PaymentProvider, RefundOutcome, SubscriptionState, SubscriptionStatus } from "./provider.ts";

/**
 * Paddle Billing (API v2, `Paddle-Version: 1`): a merchant of record, so it sells to the customer and handles VAT
 * and sales tax. Hangar uses customers only through the hosted checkout (which collects the buyer's email and
 * address itself: Hangar never sends or stores them), subscriptions, transactions (checkouts and invoices),
 * customer portal sessions, and webhooks signed with `Paddle-Signature`.
 *
 * Privacy: Paddle's ids and its error `detail` can name a customer. Every Paddle id a call carries is registered as
 * personal data for that call, so an error that repeats it is scrubbed from logs and spans; Paddle's `detail` text,
 * which may hold a customer's name or address, is never put in an error at all.
 */

export const PADDLE_API = { sandbox: "https://sandbox-api.paddle.com", live: "https://api.paddle.com" } as const;

/** Custom data Hangar sets on a checkout, which Paddle copies to the subscription it creates. */
export const ORG_KEY = "hangar_org";

export interface PaddleOptions {
  apiUrl: string;
  apiKey: () => string;
  /** The variable apiKey reads, to name in errors. */
  apiKeyEnv: string;
  webhookSecret: () => string;
  prices: Record<BillingInterval, string>;
  toleranceSeconds: number;
  /** Addresses the API may resolve to though they are not public (a fake in tests). */
  allow: BlockList;
  now?: () => number;
  timeoutMs?: number;
}

/** Paddle's subscription entity: the fields Hangar reads. */
interface PaddleSubscription {
  id: string;
  status: string;
  customer_id: string;
  custom_data?: Record<string, unknown> | null;
  /** In subscription.created: the checkout's transaction. */
  transaction_id?: string | null;
  updated_at?: string;
  current_billing_period?: { starts_at: string; ends_at: string } | null;
  billing_cycle?: { interval: string; frequency: number } | null;
  scheduled_change?: { action: string; effective_at: string } | null;
  items?: { quantity: number; price?: { id: string } | null }[];
}

interface PaddleTransaction {
  id: string;
  status: string;
  subscription_id?: string | null;
  customer_id?: string | null;
  billed_at?: string | null;
  created_at: string;
  currency_code?: string;
  details?: { totals?: { grand_total?: string; total?: string } } | null;
  checkout?: { url?: string | null } | null;
}

const STATUSES: ReadonlySet<SubscriptionStatus> = new Set(["active", "trialing", "past_due", "paused", "canceled"]);

/** Paddle's amounts are strings in the currency's smallest unit (cents): "4800" is 48.00. */
const decimal = (minor: string | undefined) => {
  const value = Number.parseInt(minor ?? "0", 10) || 0;
  return (value / 100).toFixed(2);
};

const header = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

/** Every Paddle id (and anything else a payload names a person by) in a value, to scrub from this call's telemetry. */
export function paddlePersonal(value: unknown, depth = 0): string[] {
  if (depth > 8 || value === null || value === undefined) return [];
  if (typeof value === "string") return /^(ctm|sub|txn|add|biz|pay|ntf|cpls|adj|pri|pro|dsc)_[a-z0-9]+$/i.test(value) && !value.startsWith("pri_") && !value.startsWith("pro_") ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((each) => paddlePersonal(each, depth + 1));
  if (typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, each]) => {
    // What a person or a business is called, and where they are: their names, emails, addresses, tax and card details.
    if (typeof each === "string" && /name|email|first_line|second_line|city|region|postal|tax_identifier|cardholder|last4|company|phone/i.test(key)) return [each];
    return paddlePersonal(each, depth + 1);
  });
}

/** Paddle refused a request (a 4xx but 401, 403 and 404, or a 5xx): its error code, for a caller that can act on one. */
export class PaddleRefused extends HangarError {
  readonly paddleCode: string;
  readonly status: number;

  constructor(paddleCode: string, message: string, status: number) {
    super("backend_unavailable", message);
    this.paddleCode = paddleCode;
    this.status = status;
  }

  /** An outage or a rate limit, not a decision: the same request may well succeed later. */
  get transient(): boolean {
    return this.status >= 500 || this.status === 429;
  }
}

export function paddleProvider(options: PaddleOptions): PaymentProvider {
  const now = options.now ?? Date.now;
  const base = options.apiUrl.replace(/\/$/, "");

  /** One API call. Its ids are personal for this call; a failure names Paddle's code, never its detail. */
  async function api<T>(method: string, path: string, body?: unknown, ids: string[] = []): Promise<T> {
    addPersonal(ids, { idShaped: true });
    const url = new URL(`${base}${path}`);
    let answer: { status: number; body: string };
    try {
      answer = await checkedRequest(url, {
        method,
        headers: {
          authorization: `Bearer ${options.apiKey()}`,
          accept: "application/json",
          "paddle-version": "1",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        allow: options.allow,
        timeoutMs: options.timeoutMs ?? 15_000,
      });
    } catch (cause) {
      const why = cause instanceof OutboundRefused ? cause.message : "the connection failed";
      throw new HangarError("backend_unavailable", `Paddle could not be reached (${why}); try again shortly`, { cause });
    }
    let json: { data?: unknown; meta?: { request_id?: string; pagination?: { next?: string; has_more?: boolean } }; error?: { code?: string; type?: string; detail?: string } } = {};
    try {
      json = answer.body ? JSON.parse(answer.body) : {};
    } catch {
      throw new HangarError("backend_unavailable", `Paddle answered ${answer.status} with something that is not JSON`);
    }
    addPersonal(paddlePersonal(json.data), { idShaped: true });
    if (answer.status >= 400) {
      const code = typeof json.error?.code === "string" && /^[a-z_]{1,64}$/.test(json.error.code) ? json.error.code : "unknown";
      const subject = ids.length ? ` for ${ids.join(", ")}` : "";
      const request = json.meta?.request_id ? `, request ${json.meta.request_id}` : "";
      if (answer.status === 401 || answer.status === 403) throw new HangarError("backend_unavailable", `Paddle refused the API key (${answer.status} ${code}${request}): check ${options.apiKeyEnv} in the broker's environment`);
      if (answer.status === 404) throw new HangarError("not_found", `Paddle has no such record${subject} (${code}${request})`);
      throw new PaddleRefused(code, `Paddle answered ${answer.status} ${code}${subject}${request}`, answer.status);
    }
    return json as T;
  }

  /** Every transaction of a subscription, oldest first (the checkout's is the first), page after page. */
  async function transactionsOf(subscriptionRef: string, statuses?: string): Promise<PaddleTransaction[]> {
    const out: PaddleTransaction[] = [];
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const list = await api<{ data: PaddleTransaction[]; meta?: { pagination?: { has_more?: boolean } } }>(
        "GET",
        `/transactions?subscription_id=${encodeURIComponent(subscriptionRef)}${statuses ? `&status=${statuses}` : ""}&order_by=created_at[ASC]&per_page=30${after ? `&after=${encodeURIComponent(after)}` : ""}`,
        undefined,
        [subscriptionRef],
      );
      out.push(...list.data);
      if (!list.meta?.pagination?.has_more || !list.data.length) break;
      after = list.data[list.data.length - 1]!.id;
    }
    return out;
  }

  /** Hangar's terms for a subscription; `fallbackAt` dates one that says nothing of when it changed. */
  const state = (sub: PaddleSubscription, fallbackAt?: Date): SubscriptionState => {
    const ours = new Set(Object.values(options.prices));
    const items = sub.items ?? [];
    const counted = items.filter((item) => item.price?.id && ours.has(item.price.id));
    const seats = (counted.length ? counted : items).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
    const teamPrice = counted.length > 0;
    const org = sub.custom_data?.[ORG_KEY];
    const known = STATUSES.has(sub.status as SubscriptionStatus);
    const updated = typeof sub.updated_at === "string" ? new Date(sub.updated_at) : undefined;
    return {
      subscriptionRef: sub.id,
      customerRef: sub.customer_id,
      orgId: typeof org === "string" ? org : undefined,
      ...(typeof sub.transaction_id === "string" ? { transactionRef: sub.transaction_id } : {}),
      status: known ? (sub.status as SubscriptionStatus) : undefined,
      ...(known ? {} : { providerStatus: typeof sub.status === "string" && /^[a-z_]{1,32}$/.test(sub.status) ? sub.status : "other" }),
      interval: sub.billing_cycle?.interval === "year" ? "year" : "month",
      teamPrice,
      seats: Math.max(1, seats),
      currentPeriodEnd: sub.current_billing_period?.ends_at ? new Date(sub.current_billing_period.ends_at) : undefined,
      cancelAtPeriodEnd: sub.scheduled_change?.action === "cancel",
      updatedAt: updated && !Number.isNaN(updated.getTime()) ? updated : (fallbackAt ?? new Date(0)),
    };
  };

  const invoiceStatus = (status: string): BillingInvoice["status"] => (status === "completed" || status === "paid" ? "paid" : status === "past_due" ? "past_due" : status === "canceled" ? "canceled" : "due");

  return {
    kind: "paddle",

    async checkout(org, _plan, seats, interval) {
      const created = await api<{ data: PaddleTransaction }>(
        "POST",
        "/transactions",
        {
          items: [{ price_id: options.prices[interval], quantity: Math.max(1, seats) }],
          custom_data: { [ORG_KEY]: org.id },
          collection_mode: "automatic",
          ...(org.customerRef ? { customer_id: org.customerRef } : {}),
        },
        org.customerRef ? [org.customerRef] : [],
      );
      const url = created.data.checkout?.url;
      if (!url) throw new HangarError("backend_unavailable", "Paddle made the checkout but gave no checkout link: set the default payment link in Paddle (Checkout settings) to this Hangar's /v1/billing/paddle/pay");
      return { url, transactionRef: created.data.id };
    },

    async closeCheckout(transactionRef) {
      const txn = await api<{ data: PaddleTransaction }>("GET", `/transactions/${encodeURIComponent(transactionRef)}`, undefined, [transactionRef]);
      if (txn.data.status === "canceled") return true;
      // Only a draft or ready transaction can be canceled; a billed, paid or completed one has been paid for.
      if (txn.data.status !== "draft" && txn.data.status !== "ready") return false;
      try {
        await api("PATCH", `/transactions/${encodeURIComponent(transactionRef)}`, { status: "canceled" }, [transactionRef]);
      } catch (error) {
        // Paid between the read and the cancel: Paddle no longer lets it change.
        if (error instanceof PaddleRefused && error.paddleCode === "transaction_immutable") return false;
        throw error;
      }
      return true;
    },

    async cancelNow(subscriptionRef) {
      try {
        await api("POST", `/subscriptions/${encodeURIComponent(subscriptionRef)}/cancel`, { effective_from: "immediately" }, [subscriptionRef]);
      } catch (error) {
        // Canceled already (an event retried after the cancel went through): done.
        if (!(error instanceof PaddleRefused && error.paddleCode === "subscription_locked_canceled")) throw error;
      }
    },

    async refundAll(subscriptionRef, refusedBefore = []) {
      const outcome: RefundOutcome = { refunded: [], requested: [], rejected: [], partly: [], refused: [] };
      // Paddle refunds only completed transactions (a billed one is not paid yet).
      for (const txn of await transactionsOf(subscriptionRef, "completed")) {
        // Asked before (an earlier try, whose answer was lost, say): never twice, only read. Paddle approves a refund,
        // or rejects it, after it is asked (adjustment.updated); a rejected one is not asked again: support decides.
        const made = await api<{ data: { action?: string; type?: string; status?: string }[] }>("GET", `/adjustments?transaction_id=${encodeURIComponent(txn.id)}&action=refund`, undefined, [txn.id]);
        const refunds = made.data.filter((adjustment) => adjustment.action === "refund");
        const live = refunds.filter((adjustment) => adjustment.status === "pending_approval" || adjustment.status === "approved");
        const full = live.filter((adjustment) => adjustment.type !== "partial");
        const stands = full.some((adjustment) => adjustment.status === "approved")
          ? outcome.refunded
          : full.length
            ? outcome.requested
            : // Part of it refunded already (support, in Paddle's dashboard): Paddle takes no full refund after that.
              live.length
              ? outcome.partly
              : refunds.some((adjustment) => adjustment.type !== "partial")
                ? outcome.rejected
                : undefined;
        if (stands) {
          stands.push(txn.id);
          continue;
        }
        // Refused before: a decision, kept as it was.
        const refused = refusedBefore.find((each) => each.transaction === txn.id);
        if (refused) {
          outcome.refused.push(refused);
          continue;
        }
        try {
          // A full refund: no items to list. Paddle approves it (or not) on its own; the adjustment is its record.
          await api("POST", "/adjustments", { action: "refund", type: "full", transaction_id: txn.id, reason: "Bought for a Hangar org that had been deleted; canceled and refunded in full." }, [txn.id]);
          outcome.requested.push(txn.id);
        } catch (error) {
          // A decision about this transaction: kept, and the others go on. An outage throws, to be tried again.
          if (error instanceof PaddleRefused && !error.transient) outcome.refused.push({ transaction: txn.id, code: error.paddleCode });
          else throw error;
        }
      }
      return outcome;
    },

    async subscription(subscriptionRef) {
      const sub = await api<{ data: PaddleSubscription }>("GET", `/subscriptions/${encodeURIComponent(subscriptionRef)}`, undefined, [subscriptionRef]);
      return state(sub.data);
    },

    async transactionsOf(subscriptionRef) {
      return (await transactionsOf(subscriptionRef)).map((txn) => txn.id);
    },

    async portalUrl(customerRef, subscriptionRef) {
      const session = await api<{ data: { urls: { general: { overview: string } } } }>(
        "POST",
        `/customers/${encodeURIComponent(customerRef)}/portal-sessions`,
        subscriptionRef ? { subscription_ids: [subscriptionRef] } : {},
        [customerRef, ...(subscriptionRef ? [subscriptionRef] : [])],
      );
      return session.data.urls.general.overview;
    },

    async setSeats(sub, seats) {
      await api(
        "PATCH",
        `/subscriptions/${encodeURIComponent(sub.subscriptionRef)}`,
        { items: [{ price_id: options.prices[sub.interval], quantity: Math.max(1, seats) }], proration_billing_mode: "prorated_immediately" },
        [sub.subscriptionRef],
      );
    },

    async verifyWebhook(headers, body) {
      const refused = (why: string) => new HangarError("unauthorized", `the Paddle webhook was refused: ${why}`);
      const signature = header(headers, "paddle-signature");
      if (!signature) throw refused("it has no Paddle-Signature header");
      const parts = signature.split(";").map((part) => part.trim().split("="));
      const ts = parts.find(([key]) => key === "ts")?.[1];
      const given = parts.filter(([key]) => key === "h1").map(([, value]) => value ?? "");
      if (!ts || !/^\d{1,12}$/.test(ts) || !given.length) throw refused("its Paddle-Signature header is not ts=...;h1=...");
      const age = Math.abs(now() / 1000 - Number(ts));
      if (age > options.toleranceSeconds) throw refused(`its signature is ${Math.round(age)} s from this broker's clock, more than the ${options.toleranceSeconds} s allowed`);
      const expected = createHmac("sha256", options.webhookSecret()).update(`${ts}:`).update(body).digest();
      // Each h1 (two while a secret is rotated), compared in constant time.
      const matches = given.some((hex) => {
        const presented = /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, "hex") : Buffer.alloc(0);
        return presented.length === expected.length && timingSafeEqual(presented, expected);
      });
      if (!matches) throw refused("its signature does not match the endpoint's secret key");
      let event: { event_id?: unknown; event_type?: unknown; occurred_at?: unknown; data?: unknown };
      try {
        event = JSON.parse(Buffer.from(body).toString("utf8"));
      } catch {
        throw new HangarError("invalid_spec", "the Paddle webhook's body is not JSON");
      }
      addPersonal(paddlePersonal(event.data), { idShaped: true });
      const id = typeof event.event_id === "string" ? event.event_id : "";
      const type = typeof event.event_type === "string" ? event.event_type : "";
      const occurredAt = new Date(typeof event.occurred_at === "string" ? event.occurred_at : NaN);
      if (!/^evt_[a-z0-9]+$/i.test(id) || !type || Number.isNaN(occurredAt.getTime())) throw new HangarError("invalid_spec", "the Paddle webhook has no event_id, event_type or occurred_at");
      const data = (event.data ?? {}) as Record<string, unknown>;
      if (type.startsWith("subscription.")) {
        const sub = state(data as unknown as PaddleSubscription, occurredAt);
        if (type === "subscription.canceled") return { type: "subscription.canceled", id, occurredAt, state: sub };
        if (type === "subscription.created" || type === "subscription.activated" || type === "subscription.trialing") return { type: "subscription.active", id, occurredAt, state: sub };
        return { type: "subscription.updated", id, occurredAt, state: sub };
      }
      const subscriptionRef = typeof data.subscription_id === "string" ? data.subscription_id : undefined;
      if (subscriptionRef && type === "transaction.payment_failed") return { type: "payment.failed", id, occurredAt, subscriptionRef };
      if (subscriptionRef && (type === "transaction.completed" || type === "transaction.paid")) return { type: "payment.succeeded", id, occurredAt, subscriptionRef };
      // A refund approved or rejected after it was asked (adjustment.created only says it was asked).
      if (subscriptionRef && type === "adjustment.updated" && data.action === "refund") return { type: "refund.updated", id, occurredAt, subscriptionRef };
      return { type: "ignored", id, occurredAt, providerType: /^[a-z_.]{1,64}$/.test(type) ? type : "other" };
    },

    async listChangedSince(since) {
      const out: SubscriptionState[] = [];
      let after: string | undefined;
      // Every page (Paddle lists by id), keeping what changed since: a lost webhook's subscription is in it.
      for (let page = 0; page < 1000; page++) {
        const list = await api<{ data: PaddleSubscription[]; meta?: { pagination?: { has_more?: boolean } } }>("GET", `/subscriptions?per_page=200${after ? `&after=${encodeURIComponent(after)}` : ""}`);
        for (const sub of list.data) {
          const each = state(sub);
          if (each.updatedAt >= since) out.push(each);
        }
        if (!list.meta?.pagination?.has_more || !list.data.length) break;
        after = list.data[list.data.length - 1]!.id;
      }
      return out;
    },

    async invoices(subscriptionRef) {
      const list = await api<{ data: PaddleTransaction[] }>("GET", `/transactions?subscription_id=${encodeURIComponent(subscriptionRef)}&status=billed,paid,completed,past_due,canceled&order_by=billed_at[DESC]&per_page=24`, undefined, [subscriptionRef]);
      return list.data.map((txn) => ({
        id: txn.id,
        billedAt: txn.billed_at ?? txn.created_at,
        total: decimal(txn.details?.totals?.grand_total ?? txn.details?.totals?.total),
        currency: txn.currency_code ?? "USD",
        status: invoiceStatus(txn.status),
      }));
    },

    async invoiceUrl(subscriptionRef, invoiceId) {
      if (!/^txn_[a-z0-9]+$/i.test(invoiceId)) throw new HangarError("not_found", "no such invoice");
      const txn = await api<{ data: PaddleTransaction }>("GET", `/transactions/${encodeURIComponent(invoiceId)}`, undefined, [subscriptionRef, invoiceId]);
      if (txn.data.subscription_id !== subscriptionRef) throw new HangarError("not_found", "no such invoice");
      const pdf = await api<{ data: { url: string } }>("GET", `/transactions/${encodeURIComponent(invoiceId)}/invoice`, undefined, [invoiceId]);
      return pdf.data.url;
    },
  };
}
