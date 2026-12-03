import { randomBytes } from "node:crypto";
import { BlockList } from "node:net";
import { BillingView, CheckoutRequest, HangarError, type BillingInvoice, type BillingRedirect, type PlanFeature, type PlanQuota } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { addPersonal, withContext, type Logger } from "@hangar/telemetry";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "../broker/audit.ts";
import type { Principal } from "../broker/auth.ts";
import type { Db, Queryable } from "../broker/db.ts";
import type { BillingService, Decision, Entitlements, Subject } from "../broker/entitlements.ts";
import { allowList } from "../broker/outbound.ts";
import { decide, quota, standing, type Payments, type Standing, type Subscription } from "./plans.ts";
import { PADDLE_API, paddleProvider } from "./paddle.ts";
import type { PaymentEvent, PaymentProvider, SubscriptionState } from "./provider.ts";

/**
 * Billing (billing.md): plans, entitlements, the free beta and payments. Loaded only in `cloud` mode, by
 * createBroker's `import()`; a self-hosted broker never evaluates this module (offline.test.ts checks the marker).
 *
 * Seats: an org's seats are its members, every role counted once (owner, admin, member). Orgs add people who have
 * signed in (there are no pending org invites to leave out), operators count only if they are members, and a
 * person with no org has no seat. A checkout asks for that many, at least one; afterwards a change of members
 * moves the subscription's quantity, prorated, once `seatSyncDelaySeconds` have passed since the last change.
 *
 * Which org a subscription is for: the checkout Hangar opened for that org (recorded by the provider's transaction
 * id), never the subscription's custom data, which the buyer can set. Once recorded, a subscription stays with its
 * org; a second live subscription for an org, one no checkout of Hangar's made, or one for a deleted org is
 * recorded in `billing_conflicts` for an operator and changes nothing.
 */
(globalThis as Record<symbol, unknown>)[Symbol.for("hangar.billing.loaded")] = true;

const DAY = 86_400_000;
/** How long an org's plan is reused before it is read again; a webhook or a seat change clears it at once. */
const CACHE_MS = 5_000;
/** An unpaid checkout older than this is closed at the provider when the org next checks out or is deleted. */
const CHECKOUT_TTL_MS = DAY;

interface SubRow {
  orgId: string;
  provider: string;
  customerRef: string | undefined;
  subscriptionRef: string | undefined;
  status: Subscription["status"];
  seats: number;
  interval: "month" | "year";
  currentPeriodEnd: Date | undefined;
  cancelAtPeriodEnd: boolean;
  graceUntil: Date | undefined;
  stateAt: Date;
  paymentAt: Date | undefined;
}

interface CheckoutRow {
  transactionRef: string;
  orgId: string;
  interval: "month" | "year";
  url: string;
  createdAt: Date;
  subscriptionRef: string | undefined;
}

type Conflict = "unbound" | "custom-data-mismatch" | "second-subscription" | "deleted-org" | "unknown-status";

const date = (value: unknown) => (value === null || value === undefined ? undefined : new Date(value as string));

function subRow(row: Record<string, unknown>): SubRow {
  return {
    orgId: row.org_id as string,
    provider: row.payment_provider as string,
    customerRef: (row.customer_ref as string | null) ?? undefined,
    subscriptionRef: (row.subscription_ref as string | null) ?? undefined,
    status: row.status as SubRow["status"],
    seats: Number(row.seats),
    interval: row.interval as SubRow["interval"],
    currentPeriodEnd: date(row.current_period_end),
    cancelAtPeriodEnd: !!row.cancel_at_period_end,
    graceUntil: date(row.grace_until),
    stateAt: new Date(row.state_at as string),
    paymentAt: date(row.payment_at),
  };
}

function checkoutRow(row: Record<string, unknown>): CheckoutRow {
  return {
    transactionRef: row.transaction_ref as string,
    orgId: row.org_id as string,
    interval: row.interval as CheckoutRow["interval"],
    url: row.url as string,
    createdAt: new Date(row.created_at as string),
    subscriptionRef: (row.subscription_ref as string | null) ?? undefined,
  };
}

export interface BillingOptions {
  config: BrokerConfig;
  db: Db;
  /** Throws unless the caller has at least `role` in the org (not found when outside it). */
  requireOrgRole: (user: Principal, slug: string, role: "admin") => Promise<void>;
  audited: Audited;
  logger: Logger;
  env: NodeJS.ProcessEnv;
  now: () => number;
  /** Replaces the configured provider (tests). */
  provider?: PaymentProvider;
}

/** The provider broker.yaml configures, with its secrets from the environment, read when used. */
export function configuredProvider(config: BrokerConfig, env: NodeJS.ProcessEnv, now: () => number): PaymentProvider | undefined {
  const payments = config.billing.payments;
  if (payments.provider === "none") return undefined;
  const paddle = payments.paddle;
  const required = (name: string) => () => {
    const value = env[name];
    if (!value) throw new HangarError("backend_unavailable", `billing.payments is paddle, but ${name} is not set in the broker's environment`);
    return value;
  };
  return paddleProvider({
    apiUrl: paddle.apiUrl ?? PADDLE_API[paddle.environment],
    apiKey: required(paddle.apiKeyEnv),
    apiKeyEnv: paddle.apiKeyEnv,
    webhookSecret: required(paddle.webhookSecretEnv),
    prices: paddle.prices,
    toleranceSeconds: paddle.toleranceSeconds,
    allow: paddle.allowPrivate.length ? allowList(paddle.allowPrivate) : new BlockList(),
    now,
  });
}

export async function loadBilling(options: BillingOptions): Promise<BillingService> {
  const billing = new Billing(options);
  await billing.init();
  return billing;
}

class Billing implements BillingService {
  readonly #o: BillingOptions;
  readonly #provider: PaymentProvider | undefined;
  readonly payments: "none" | "paddle";
  #requiredFrom: Date | undefined;
  readonly #cache = new Map<string, { at: number; standing: Standing; members: number }>();
  readonly entitlements: Entitlements;
  readonly sync: BillingService["sync"];

  constructor(options: BillingOptions) {
    this.#o = options;
    this.payments = options.config.billing.payments.provider;
    this.#provider = this.payments === "none" ? undefined : (options.provider ?? configuredProvider(options.config, options.env, options.now));
    this.entitlements = {
      check: (subject, feature) => this.#check(subject, feature),
      limit: (subject, which) => this.#limit(subject, which),
    };
    this.sync = this.#provider ? { everyMs: options.config.billing.syncSeconds * 1000, run: (batch, cursor) => this.#sync(batch, cursor) } : undefined;
  }

  /**
   * The owners' notice (billing.md "Free beta"): Team needs a subscription from `requiredFrom`, which is never
   * sooner than `noticeDays` after this deployment saw payments on (again, after they were off: the notice starts
   * over), and never sooner than a day already announced, whatever the config says later.
   */
  async init(): Promise<void> {
    const { db, config } = this.#o;
    const now = this.#now();
    if (!this.#provider) {
      // The beta again: once payments are back on, every owner gets their notice afresh.
      await db.query("update billing_switches set off_at = coalesce(off_at, $1)", [now.toISOString()]);
      return;
    }
    await db.query("insert into billing_switches (payment_provider, first_seen_at) values ($1, $2) on conflict do nothing", [this.payments, now.toISOString()]);
    await db.query("update billing_switches set first_seen_at = $2, off_at = null where payment_provider = $1 and off_at is not null", [this.payments, now.toISOString()]);
    const { rows } = await db.query("select first_seen_at, announced_required_from from billing_switches where payment_provider = $1", [this.payments]);
    const firstSeen = new Date(rows[0]!.first_seen_at as string).getTime();
    const announced = rows[0]!.announced_required_from ? new Date(rows[0]!.announced_required_from as string).getTime() : 0;
    const floor = Math.max(firstSeen + config.billing.noticeDays * DAY, announced);
    const configured = config.billing.requireSubscriptionFrom ? Date.parse(config.billing.requireSubscriptionFrom) : floor;
    this.#requiredFrom = new Date(Math.max(floor, configured));
    await db.query("update billing_switches set announced_required_from = $2 where payment_provider = $1", [this.payments, this.#requiredFrom.toISOString()]);
    if (configured < floor) this.#o.logger.warn("billing.requireSubscriptionFrom is sooner than the owners' notice or a day already announced to them, so Team needs a subscription only from that later day", { setting: "billing.requireSubscriptionFrom" });
  }

  get #payments(): Payments {
    return { provider: this.payments, requiredFrom: this.#requiredFrom, graceDays: this.#o.config.billing.graceDays };
  }

  #now(): Date {
    return new Date(this.#o.now());
  }

  async #orgBySlug(slug: string): Promise<{ id: string; slug: string } | undefined> {
    const { rows } = await this.#o.db.query("select id, slug from orgs where slug = $1 and deleted_at is null", [slug]);
    return rows[0] ? { id: rows[0].id as string, slug: rows[0].slug as string } : undefined;
  }

  async #members(orgId: string, db: Queryable = this.#o.db): Promise<number> {
    const { rows } = await db.query("select count(*)::int as n from org_members where org_id = $1", [orgId]);
    return Number(rows[0]?.n ?? 0);
  }

  /** The org's subscription; `lock` holds its row until the transaction ends, so concurrent events apply one by one. */
  async #sub(orgId: string, db: Queryable = this.#o.db, lock = false): Promise<SubRow | undefined> {
    const { rows } = await db.query(`select * from subscriptions where org_id = $1${lock ? " for update" : ""}`, [orgId]);
    return rows[0] ? subRow(rows[0]) : undefined;
  }

  async #openCheckouts(orgId: string, db: Queryable): Promise<CheckoutRow[]> {
    const { rows } = await db.query("select * from billing_checkouts where payment_provider = $1 and org_id = $2 and closed_at is null order by created_at desc", [this.payments, orgId]);
    return rows.map(checkoutRow);
  }

  /** Where an org (by slug) or a person with none stands, and how many seats it has; cached briefly per org. */
  async #standing(subject: Subject): Promise<{ standing: Standing; members: number }> {
    const enterprise = (slug: string | undefined) => !!slug && this.#o.config.billing.enterpriseOrgs.includes(slug);
    if (!subject.org) return { standing: standing({ payments: this.#payments, now: this.#now(), enterprise: false, subscription: undefined }), members: 1 };
    const cached = this.#cache.get(subject.org);
    if (cached && this.#o.now() - cached.at < CACHE_MS) return cached;
    const org = await this.#orgBySlug(subject.org);
    const sub = org ? await this.#sub(org.id) : undefined;
    const members = org ? await this.#members(org.id) : 1;
    const out = { at: this.#o.now(), standing: standing({ payments: this.#payments, now: this.#now(), enterprise: enterprise(subject.org), subscription: sub }), members };
    this.#cache.set(subject.org, out);
    return out;
  }

  async #check(subject: Subject, feature: PlanFeature): Promise<Decision> {
    const decision = decide((await this.#standing(subject)).standing, feature);
    if (decision.allowed || !subject.org || this.payments === "none") return decision;
    return { ...decision, upgradeUrl: this.#billingUrl(subject.org) };
  }

  async #limit(subject: Subject, which: PlanQuota): Promise<number> {
    const { standing: state, members } = await this.#standing(subject);
    return quota(state, which, members, this.#o.config.billing.plans);
  }

  #billingUrl(slug: string): string {
    return `${this.#o.config.publicUrl.replace(/\/$/, "")}/orgs/${encodeURIComponent(slug)}/billing`;
  }

  /** The org, for its owners and admins; anyone else is refused as the org routes refuse them. */
  async #manage(user: Principal, slug: string): Promise<{ id: string; slug: string }> {
    await this.#o.requireOrgRole(user, slug, "admin");
    const org = await this.#orgBySlug(slug);
    if (!org) throw new HangarError("not_found", `no org ${slug}`);
    return org;
  }

  async view(user: Principal, slug: string): Promise<BillingView> {
    const org = await this.#manage(user, slug);
    const sub = await this.#sub(org.id);
    this.#cache.delete(slug);
    const { standing: state, members } = await this.#standing({ userId: user.id, org: slug });
    const plans = this.#o.config.billing.plans;
    const limit = (which: PlanQuota) => {
      const value = quota(state, which, members, plans);
      return Number.isFinite(value) ? value : null;
    };
    const subscribed = !!sub && sub.status !== "canceled";
    const canCheckout = !!this.#provider && !subscribed && state.status !== "enterprise";
    // A failure not yet paid: during grace, after it, and during the notice period (when Team stays on regardless).
    const paymentFailed = !!this.#provider && subscribed && (!!sub.graceUntil || sub.status === "past_due");
    return BillingView.parse({
      org: slug,
      payments: this.payments,
      plan: state.plan,
      status: state.status,
      price: { currency: plans.currency, monthly: plans.team.monthly, yearlyPerMonth: plans.team.yearlyPerMonth },
      seats: { members, ...(subscribed ? { billed: sub.seats } : {}) },
      ...(sub && this.#provider
        ? {
            subscription: {
              interval: sub.interval,
              ...(sub.currentPeriodEnd ? { currentPeriodEnd: sub.currentPeriodEnd.toISOString() } : {}),
              cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
              ...(state.graceUntil ? { graceUntil: state.graceUntil.toISOString() } : {}),
            },
          }
        : {}),
      ...(paymentFailed ? { paymentFailed: true } : {}),
      ...(this.#requiredFrom ? { requiredFrom: this.#requiredFrom.toISOString() } : {}),
      quotas: { hostedStorageBytes: limit("hosted_storage_bytes"), webhookEndpoints: limit("webhook_endpoints") },
      actions: { checkout: canCheckout, portal: !!this.#provider && !!sub?.customerRef },
    });
  }

  /**
   * A checkout for the org's members. One at a time per org: the open one is reused for the same period; for the
   * other period, it is canceled at the provider first, so two can never both be paid.
   */
  async checkout(user: Principal, slug: string, body: unknown): Promise<BillingRedirect> {
    const request = parseOrThrow(CheckoutRequest, body ?? {}, "checkout");
    return this.#o.audited(user.id, `orgs.billing.checkout:${slug}`, async () => {
      const org = await this.#manage(user, slug);
      const provider = this.#provider;
      if (!provider) throw new HangarError("conflict", "Hangar is free during the beta: there is nothing to buy, and Team features are already on");
      if (this.#o.config.billing.enterpriseOrgs.includes(slug)) throw new HangarError("conflict", `${slug} is on an Enterprise agreement, billed outside the console`);
      return this.#o.db.transaction(async (tx) => {
        // One checkout decision per org at a time.
        await tx.query("select id from orgs where id = $1 for update", [org.id]);
        const sub = await this.#sub(org.id, tx);
        if (sub && sub.status !== "canceled") throw new HangarError("conflict", `${slug} already has a subscription; change it under Manage billing`);
        for (const open of await this.#openCheckouts(org.id, tx)) {
          if (open.interval === request.interval && this.#o.now() - open.createdAt.getTime() < CHECKOUT_TTL_MS) return { url: open.url };
          await this.#closeCheckout(tx, open, slug);
        }
        const seats = Math.max(1, await this.#members(org.id, tx));
        const made = await provider.checkout({ id: org.id, customerRef: sub?.customerRef }, "team", seats, request.interval);
        await tx.query("insert into billing_checkouts (payment_provider, transaction_ref, org_id, interval, url, created_at) values ($1, $2, $3, $4, $5, $6)", [
          this.payments,
          made.transactionRef,
          org.id,
          request.interval,
          made.url,
          this.#now().toISOString(),
        ]);
        return { url: made.url };
      });
    }, () => `org:${slug}`);
  }

  /** Cancels an unpaid checkout at the provider and records it closed; refuses when it has been paid meanwhile. */
  async #closeCheckout(tx: Queryable, open: CheckoutRow, slug: string): Promise<void> {
    const closed = await this.#provider!.closeCheckout(open.transactionRef);
    if (!closed) throw new HangarError("conflict", `a checkout for ${slug} has just been paid; its subscription shows here within a minute, then change it under Manage billing`, { retryable: true });
    await tx.query("update billing_checkouts set closed_at = $3 where payment_provider = $1 and transaction_ref = $2", [this.payments, open.transactionRef, this.#now().toISOString()]);
  }

  async portal(user: Principal, slug: string): Promise<BillingRedirect> {
    return this.#o.audited(user.id, `orgs.billing.portal:${slug}`, async () => {
      const org = await this.#manage(user, slug);
      const sub = await this.#sub(org.id);
      if (!this.#provider || !sub?.customerRef) throw new HangarError("conflict", `${slug} has no subscription yet, so there is nothing to manage; subscribe first`);
      return { url: await this.#provider.portalUrl(sub.customerRef, sub.subscriptionRef) };
    }, () => `org:${slug}`);
  }

  async invoices(user: Principal, slug: string): Promise<BillingInvoice[]> {
    const org = await this.#manage(user, slug);
    const sub = await this.#sub(org.id);
    if (!this.#provider || !sub?.subscriptionRef) return [];
    return this.#provider.invoices(sub.subscriptionRef);
  }

  async invoice(user: Principal, slug: string, id: string): Promise<BillingRedirect> {
    const org = await this.#manage(user, slug);
    const sub = await this.#sub(org.id);
    if (!this.#provider || !sub?.subscriptionRef) throw new HangarError("not_found", "no such invoice");
    return { url: await this.#provider.invoiceUrl(sub.subscriptionRef, id) };
  }

  async webhook(provider: string, headers: Record<string, string | string[] | undefined>, body: Uint8Array): Promise<{ ok: true; duplicate?: boolean }> {
    if (!this.#provider || provider !== this.payments) throw new HangarError("not_found", `no route POST /v1/billing/${provider}`);
    const event = await this.#provider.verifyWebhook(headers, body);
    let outcome: { duplicate: boolean; applied: string };
    try {
      // Recorded and applied in one transaction: a failure leaves no record, so the provider's retry applies it.
      outcome = await this.#o.db.transaction(async (tx) => {
        const { rows } = await tx.query(
          "insert into billing_webhook_events (payment_provider, event_id, type, occurred_at) values ($1, $2, $3, $4) on conflict do nothing returning event_id",
          [this.payments, event.id, event.type === "ignored" ? event.providerType : event.type, event.occurredAt.toISOString()],
        );
        if (!rows.length) return { duplicate: true, applied: "duplicate" };
        const applied = await this.#apply(tx, event);
        await tx.query("update billing_webhook_events set processed_at = now(), error = $3, pending = $4, subscription_ref = $5 where payment_provider = $1 and event_id = $2", [
          this.payments,
          event.id,
          applied.error ?? null,
          !!applied.pending,
          applied.pending ? applied.pending : null,
        ]);
        return { duplicate: false, applied: applied.result };
      });
    } catch (error) {
      this.#o.logger.warn("A payment webhook could not be applied; the provider sends it again", { provider: this.payments, kind: event.type, error });
      throw error;
    } finally {
      this.#cache.clear();
    }
    this.#o.logger.info("Payment webhook received", { provider: this.payments, kind: event.type, result: outcome.applied });
    return { ok: true, ...(outcome.duplicate ? { duplicate: true } : {}) };
  }

  /** One event, in order: state only from a newer statement than the one recorded, payments likewise. */
  async #apply(tx: Queryable, event: PaymentEvent): Promise<{ result: string; error?: string; pending?: string }> {
    if (event.type === "ignored") return { result: "ignored" };
    if ("subscriptionRef" in event) return this.#applyPayment(tx, event.type, event.subscriptionRef, event.occurredAt);
    return this.#applyState(tx, event.state, event.occurredAt);
  }

  /**
   * A payment of a subscription, under its row's lock (a concurrent past_due state waits for it, and the other way
   * round). The first failure starts grace; later ones never move it. One for a subscription not recorded yet is
   * kept pending, and the reconcile applies it once the subscription is.
   */
  async #applyPayment(tx: Queryable, type: "payment.failed" | "payment.succeeded", subscriptionRef: string, occurredAt: Date): Promise<{ result: string; error?: string; pending?: string }> {
    const { rows } = await tx.query("select * from subscriptions where subscription_ref = $1 for update", [subscriptionRef]);
    if (!rows[0]) return { result: "pending", error: "its subscription is not recorded yet; the reconcile applies it once it is", pending: subscriptionRef };
    const sub = subRow(rows[0]);
    if (sub.paymentAt && occurredAt < sub.paymentAt) return { result: "older" };
    const at = occurredAt.toISOString();
    if (type === "payment.failed") {
      const until = new Date(occurredAt.getTime() + this.#o.config.billing.graceDays * DAY).toISOString();
      await tx.query("update subscriptions set grace_until = coalesce(grace_until, $2), payment_at = $3, updated_at = now() where org_id = $1", [sub.orgId, until, at]);
      return { result: "grace" };
    }
    await tx.query("update subscriptions set grace_until = null, payment_at = $2, updated_at = now() where org_id = $1", [sub.orgId, at]);
    return { result: "paid" };
  }

  /** What the provider said that Hangar's records refuse: kept for an operator; the log names only the kind. */
  async #conflict(tx: Queryable, kind: Conflict, orgId: string | undefined, subscriptionRef: string, detail: string): Promise<void> {
    // Once per subscription and kind: its later events, and the reconcile, say the same again.
    const { rows } = await tx.query(
      "insert into billing_conflicts (payment_provider, kind, org_id, subscription_ref, detail, at) select $1::text, $2::text, $3::text, $4::text, $5::text, $6::timestamptz where not exists (select 1 from billing_conflicts where payment_provider = $1 and kind = $2 and subscription_ref = $4) returning id",
      [this.payments, kind, orgId ?? null, subscriptionRef, detail, this.#now().toISOString()],
    );
    if (rows.length) this.#o.logger.warn("A payment provider's subscription does not match Hangar's records; it is kept in billing_conflicts for an operator, and changes nothing", { provider: this.payments, reason: kind });
  }

  /**
   * The checkout of Hangar's that made this subscription: by its created event's transaction, or else (an event that
   * does not name it, or the reconcile) by asking the provider for the subscription's transactions.
   */
  async #checkoutOf(tx: Queryable, state: SubscriptionState): Promise<CheckoutRow | undefined> {
    const find = async (ref: string) => {
      const { rows } = await tx.query("select * from billing_checkouts where payment_provider = $1 and transaction_ref = $2", [this.payments, ref]);
      return rows[0] ? checkoutRow(rows[0]) : undefined;
    };
    if (state.transactionRef) return find(state.transactionRef);
    // Only for a subscription that claims a Hangar org: the provider's account may sell other things.
    if (!state.orgId) return undefined;
    for (const ref of await this.#provider!.transactionsOf(state.subscriptionRef)) {
      const found = await find(ref);
      if (found) return found;
    }
    return undefined;
  }

  /** A subscription's state as of `at` (a webhook's occurred_at, or the reconcile's updated_at). */
  async #applyState(tx: Queryable, state: SubscriptionState, at: Date, options: { reconcile?: boolean } = {}): Promise<{ result: string; error?: string }> {
    const ref = state.subscriptionRef;
    // Which org: the one it is recorded for, else the one whose checkout made it. Custom data only cross-checks.
    const { rows: byRef } = await tx.query("select org_id from subscriptions where subscription_ref = $1 for update", [ref]);
    let orgId = byRef[0]?.org_id as string | undefined;
    let checkout: CheckoutRow | undefined;
    if (!orgId) {
      checkout = await this.#checkoutOf(tx, state);
      if (!checkout) {
        if (state.orgId) await this.#conflict(tx, "unbound", undefined, ref, `subscription ${ref} names org ${state.orgId} in its custom data, but no checkout Hangar opened made it`);
        return { result: state.orgId ? "conflict" : "not-ours" };
      }
      orgId = checkout.orgId;
    }
    if (state.orgId && state.orgId !== orgId) await this.#conflict(tx, "custom-data-mismatch", orgId, ref, `subscription ${ref} names org ${state.orgId} in its custom data; it stays with org ${orgId}, which it was bought for`);
    const { rows: orgs } = await tx.query("select id from orgs where id = $1 and deleted_at is null", [orgId]);
    if (!orgs.length) {
      // Bought for an org deleted since: nobody gets it, and it is canceled at once so nobody pays for it.
      // (Once: its checkout then names it, and a later event or the reconcile changes nothing.)
      if (!byRef.length && checkout?.subscriptionRef !== ref) {
        await this.#conflict(tx, "deleted-org", orgId, ref, `subscription ${ref} was bought for org ${orgId}, which has been deleted; canceled at the provider`);
        if (state.status !== "canceled") await this.#provider!.cancelNow(ref);
        await this.#closed(tx, checkout, ref, at);
      }
      return { result: "deleted-org" };
    }
    const current = await this.#sub(orgId, tx, true);
    const same = !!current && current.subscriptionRef === ref;
    if (same && (at < current!.stateAt || (options.reconcile && at <= current!.stateAt))) return { result: "older" };
    // A live subscription is never replaced by another: only once it has ended does a new one take its place.
    if (current && !same && current.status !== "canceled") {
      if (state.status !== "canceled") await this.#conflict(tx, "second-subscription", orgId, ref, `subscription ${ref} is a second one for org ${orgId}, which has ${current.subscriptionRef ?? "one"} already; the recorded one stands`);
      return { result: "other-subscription" };
    }
    let status = state.status;
    if (!status) {
      await this.#conflict(tx, "unknown-status", orgId, ref, `subscription ${ref} has status ${state.providerStatus ?? "other"}, which Hangar does not know; its recorded status stands`);
      if (!same) return { result: "unknown-status" };
      status = current!.status;
    }
    const paidAgain = (status === "active" || status === "trialing") && (!current?.paymentAt || at > current.paymentAt);
    // Grace belongs to one subscription: it goes when the provider says that one is paid again, or a new one starts.
    const keepGrace = same && !paidAgain ? current!.graceUntil : undefined;
    await tx.query(
      `insert into subscriptions (org_id, payment_provider, customer_ref, subscription_ref, status, seats, interval, current_period_end, cancel_at_period_end, grace_until, state_at, payment_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       on conflict (org_id) do update set payment_provider = $2, customer_ref = $3, subscription_ref = $4, status = $5, seats = $6, interval = $7,
         current_period_end = $8, cancel_at_period_end = $9, grace_until = $10, state_at = $11, payment_at = $12, updated_at = now()`,
      [
        orgId,
        this.payments,
        state.customerRef,
        ref,
        status,
        state.seats,
        state.interval,
        state.currentPeriodEnd?.toISOString() ?? null,
        state.cancelAtPeriodEnd,
        keepGrace?.toISOString() ?? null,
        at.toISOString(),
        same ? (current!.paymentAt?.toISOString() ?? null) : null,
      ],
    );
    await this.#closed(tx, checkout, ref, at);
    // A new subscription's quantity is checked against the members at the next sync.
    if (!same) await tx.query("update subscriptions set seats_dirty_at = $2 where org_id = $1", [orgId, new Date(0).toISOString()]);
    return { result: status };
  }

  /** The checkout that made `ref`, closed: it has been paid. */
  async #closed(tx: Queryable, checkout: CheckoutRow | undefined, ref: string, at: Date): Promise<void> {
    if (!checkout) return;
    await tx.query("update billing_checkouts set closed_at = coalesce(closed_at, $3), subscription_ref = $4 where payment_provider = $1 and transaction_ref = $2", [this.payments, checkout.transactionRef, at.toISOString(), ref]);
  }

  async seatsChanged(slug: string): Promise<void> {
    this.#cache.delete(slug);
    if (!this.#provider) return;
    const org = await this.#orgBySlug(slug);
    if (org) await this.#o.db.query("update subscriptions set seats_dirty_at = $2 where org_id = $1 and status <> 'canceled'", [org.id, this.#now().toISOString()]);
  }

  /**
   * Refuses deleting an org with a subscription still running. An open checkout is canceled at the provider first,
   * so it can no longer be paid for an org that is gone; one paid meanwhile refuses the delete.
   */
  async beforeOrgDelete(slug: string): Promise<void> {
    const org = await this.#orgBySlug(slug);
    if (!org) return;
    const sub = await this.#sub(org.id);
    if (sub && sub.status !== "canceled") throw new HangarError("conflict", `${slug} still has a subscription; cancel it under Billing, Manage billing, then delete the org once it has ended`);
    if (!this.#provider) return;
    await this.#o.db.transaction(async (tx) => {
      await tx.query("select id from orgs where id = $1 for update", [org.id]);
      for (const open of await this.#openCheckouts(org.id, tx)) await this.#closeCheckout(tx, open, slug);
    });
  }

  /**
   * The payment link page (S3, billing.md "Turning payments on"): Paddle opens the checkout of the `_ptxn` in its
   * URL here, with Paddle.js from Paddle's CDN. Its own content security policy allows exactly that; the console's
   * stays as strict as it is.
   */
  payPage(): { html: string; csp: string } {
    const payments = this.#o.config.billing.payments;
    if (payments.provider !== "paddle") throw new HangarError("not_found", "no route GET /v1/billing/paddle/pay");
    const nonce = randomBytes(16).toString("base64");
    const token = payments.paddle.clientToken;
    const sandbox = payments.paddle.environment === "sandbox";
    const script = token
      ? `<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
<script nonce="${nonce}">
(function () {
  var say = function (text) { document.getElementById("status").textContent = text; };
  if (!new URLSearchParams(location.search).get("_ptxn")) return say("This page opens a checkout started from an org's Billing page. Start one there.");
  if (typeof Paddle === "undefined") return say("Paddle's checkout did not load. Check the connection, or allow cdn.paddle.com if a blocker stopped it, then reload this page.");
  ${sandbox ? 'Paddle.Environment.set("sandbox");' : ""}
  Paddle.Initialize({
    token: ${JSON.stringify(token)},
    eventCallback: function (event) {
      if (event.name === "checkout.completed") say("Paid. The subscription shows on the org's Billing page within a minute.");
      if (event.name === "checkout.closed") say("The checkout was closed without paying. Reload this page to open it again, or go back to the org's Billing page.");
    },
  });
})();
</script>`
      : "";
    const status = token ? "Opening Paddle's checkout…" : "The checkout cannot open here: this Hangar's operator has not set billing.payments.paddle.clientToken.";
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout · Hangar</title>
<style>
:root { color-scheme: light dark; --bg: #f7f7f5; --fg: #1b1b1a; --muted: #5f5f5a; --accent: #b7410e; }
@media (prefers-color-scheme: dark) { :root { --bg: #131416; --fg: #ececea; --muted: #a2a29c; --accent: #f08a4b; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 34rem; margin: 0 auto; padding: 48px 16px; }
h1 { font-size: 20px; margin: 0 0 8px; }
p { margin: 0 0 12px; }
.muted { color: var(--muted); font-size: 13.5px; }
a { color: var(--accent); }
</style>
</head>
<body>
<main>
<h1>Checkout</h1>
<p id="status" role="status">${status}</p>
<p class="muted">Paddle is the seller: it takes the payment and handles tax and receipts. Hangar never sees the card.</p>
<p><a href="/orgs">Back to your orgs</a></p>
</main>
${script}
</body>
</html>
`;
    const paddle = sandbox ? "https://sandbox-buy.paddle.com" : "https://buy.paddle.com";
    const csp = `default-src 'none'; script-src 'nonce-${nonce}' https://cdn.paddle.com; frame-src ${paddle}; connect-src https://*.paddle.com; img-src 'self' data: https://*.paddle.com; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    return { html, csp };
  }

  /**
   * `billing-sync`: subscriptions whose members changed more than the debounce ago take the new quantity
   * (prorated); then every subscription the provider changed since the last pass, in case a webhook was lost; then
   * payments that came before their subscription was recorded.
   */
  async #sync(batch: number, cursor: string | undefined): Promise<{ counts: Record<string, number>; next: string }> {
    const provider = this.#provider!;
    const { db, config, logger } = this.#o;
    const started = this.#now();
    const due = new Date(started.getTime() - config.billing.seatSyncDelaySeconds * 1000).toISOString();
    const { rows } = await db.query("select * from subscriptions where seats_dirty_at is not null and seats_dirty_at <= $1 and status <> 'canceled' order by seats_dirty_at limit $2", [due, batch]);
    let seats = 0;
    let failed = 0;
    for (const row of rows.map(subRow)) {
      // Each subscription in a context of its own, so its ids stay out of telemetry if the provider repeats them.
      await withContext({}, async () => {
        try {
          addPersonal([row.subscriptionRef, row.customerRef], { idShaped: true });
          const members = Math.max(1, await this.#members(row.orgId));
          if (members !== row.seats && row.subscriptionRef) {
            await provider.setSeats({ subscriptionRef: row.subscriptionRef, interval: row.interval }, members);
            seats++;
          }
          await db.query("update subscriptions set seats = $2, seats_dirty_at = null, updated_at = now() where org_id = $1 and seats_dirty_at <= $3", [row.orgId, members, due]);
        } catch (error) {
          failed++;
          logger.warn("A subscription's seats could not be updated; the next billing sync tries again", { provider: this.payments, error });
        }
      });
    }
    const since = cursor && !Number.isNaN(Date.parse(cursor)) ? new Date(cursor) : new Date(started.getTime() - DAY);
    let reconciled = 0;
    try {
      const changed = await withContext({}, () => provider.listChangedSince(since));
      for (const state of changed) {
        const applied = await withContext({}, async () => {
          addPersonal([state.subscriptionRef, state.customerRef], { idShaped: true });
          return db.transaction((tx) => this.#applyState(tx, state, state.updatedAt, { reconcile: true }));
        });
        if (applied.result !== "older" && applied.result !== "not-ours") reconciled++;
      }
    } catch (error) {
      failed++;
      logger.warn("The billing reconcile could not list subscriptions; the next billing sync tries again", { provider: this.payments, error });
      this.#cache.clear();
      return { counts: { seats, reconciled, failed }, next: since.toISOString() };
    }
    const retried = await this.#retryPending(batch);
    this.#cache.clear();
    return { counts: { seats, reconciled, ...(retried ? { retried } : {}), ...(failed ? { failed } : {}) }, next: started.toISOString() };
  }

  /** Payments recorded before their subscription was, applied in order now that it is. */
  async #retryPending(batch: number): Promise<number> {
    const { rows } = await this.#o.db.query(
      "select e.event_id, e.type, e.subscription_ref, e.occurred_at from billing_webhook_events e join subscriptions s on s.subscription_ref = e.subscription_ref where e.payment_provider = $1 and e.pending order by e.occurred_at limit $2",
      [this.payments, batch],
    );
    for (const row of rows) {
      await this.#o.db.transaction(async (tx) => {
        await this.#applyPayment(tx, row.type as "payment.failed" | "payment.succeeded", row.subscription_ref as string, new Date(row.occurred_at as string));
        await tx.query("update billing_webhook_events set pending = false, error = null, processed_at = now() where payment_provider = $1 and event_id = $2", [this.payments, row.event_id]);
      });
    }
    return rows.length;
  }
}
