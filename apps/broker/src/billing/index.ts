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
 */
(globalThis as Record<symbol, unknown>)[Symbol.for("hangar.billing.loaded")] = true;

const DAY = 86_400_000;
/** How long an org's plan is reused before it is read again; a webhook or a seat change clears it at once. */
const CACHE_MS = 5_000;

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
function configuredProvider(config: BrokerConfig, env: NodeJS.ProcessEnv, now: () => number): PaymentProvider | undefined {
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
   * With a payment provider: when this deployment first saw it on, kept, and the day Team needs a subscription,
   * never sooner than `noticeDays` after that (the owners' notice, billing.md "Free beta").
   */
  async init(): Promise<void> {
    if (!this.#provider) return;
    const { db, config } = this.#o;
    await db.query("insert into billing_switches (payment_provider, first_seen_at) values ($1, $2) on conflict do nothing", [this.payments, new Date(this.#o.now()).toISOString()]);
    const { rows } = await db.query("select first_seen_at from billing_switches where payment_provider = $1", [this.payments]);
    const firstSeen = new Date(rows[0]!.first_seen_at as string).getTime();
    const earliest = firstSeen + config.billing.noticeDays * DAY;
    const configured = config.billing.requireSubscriptionFrom ? Date.parse(config.billing.requireSubscriptionFrom) : earliest;
    this.#requiredFrom = new Date(Math.max(earliest, configured));
    if (configured < earliest) this.#o.logger.warn("billing.requireSubscriptionFrom is sooner than the owners' notice allows, so Team needs a subscription only from the end of the notice", { required_from: this.#requiredFrom.toISOString() });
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

  async #sub(orgId: string, db: Queryable = this.#o.db): Promise<SubRow | undefined> {
    const { rows } = await db.query("select * from subscriptions where org_id = $1", [orgId]);
    return rows[0] ? subRow(rows[0]) : undefined;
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
      ...(this.#requiredFrom ? { requiredFrom: this.#requiredFrom.toISOString() } : {}),
      quotas: { hostedStorageBytes: limit("hosted_storage_bytes"), webhookEndpoints: limit("webhook_endpoints") },
      actions: { checkout: canCheckout, portal: !!this.#provider && !!sub?.customerRef },
    });
  }

  async checkout(user: Principal, slug: string, body: unknown): Promise<BillingRedirect> {
    const request = parseOrThrow(CheckoutRequest, body ?? {}, "checkout");
    return this.#o.audited(user.id, `orgs.billing.checkout:${slug}`, async () => {
      const org = await this.#manage(user, slug);
      if (!this.#provider) throw new HangarError("conflict", "Hangar is free during the beta: there is nothing to buy, and Team features are already on");
      if (this.#o.config.billing.enterpriseOrgs.includes(slug)) throw new HangarError("conflict", `${slug} is on an Enterprise agreement, billed outside the console`);
      const sub = await this.#sub(org.id);
      if (sub && sub.status !== "canceled") throw new HangarError("conflict", `${slug} already has a subscription; change it under Manage billing`);
      const seats = Math.max(1, await this.#members(org.id));
      return { url: await this.#provider.checkoutUrl({ id: org.id, customerRef: sub?.customerRef }, "team", seats, request.interval) };
    }, () => `org:${slug}`);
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
    // Recorded and applied in one transaction: a failure leaves no record, so the provider's retry applies it.
    const outcome = await this.#o.db.transaction(async (tx) => {
      const { rows } = await tx.query(
        "insert into billing_webhook_events (payment_provider, event_id, type, occurred_at) values ($1, $2, $3, $4) on conflict do nothing returning event_id",
        [this.payments, event.id, event.type === "ignored" ? event.providerType : event.type, event.occurredAt.toISOString()],
      );
      if (!rows.length) return { duplicate: true, applied: "duplicate" };
      const applied = await this.#apply(tx, event);
      await tx.query("update billing_webhook_events set processed_at = now(), error = $3 where payment_provider = $1 and event_id = $2", [this.payments, event.id, applied.error ?? null]);
      return { duplicate: false, applied: applied.result };
    });
    this.#cache.clear();
    this.#o.logger.info("Payment webhook received", { provider: this.payments, event_type: event.type, result: outcome.applied });
    return { ok: true, ...(outcome.duplicate ? { duplicate: true } : {}) };
  }

  /** One event, in order: state only from a newer statement than the one recorded, payments likewise. */
  async #apply(tx: Queryable, event: PaymentEvent): Promise<{ result: string; error?: string }> {
    if (event.type === "ignored") return { result: "ignored" };
    if (event.type === "payment.failed" || event.type === "payment.succeeded") {
      const { rows } = await tx.query("select * from subscriptions where subscription_ref = $1", [event.subscriptionRef]);
      if (!rows[0]) return { result: "unknown-subscription", error: `no subscription ${event.subscriptionRef} recorded yet` };
      const sub = subRow(rows[0]);
      if (sub.paymentAt && event.occurredAt < sub.paymentAt) return { result: "older" };
      const at = event.occurredAt.toISOString();
      if (event.type === "payment.failed") {
        // The first failure starts grace; another one during it does not extend it.
        const until = sub.graceUntil ?? new Date(event.occurredAt.getTime() + this.#o.config.billing.graceDays * DAY);
        await tx.query("update subscriptions set grace_until = $2, payment_at = $3, updated_at = now() where org_id = $1", [sub.orgId, until.toISOString(), at]);
        return { result: "grace" };
      }
      await tx.query("update subscriptions set grace_until = null, payment_at = $2, updated_at = now() where org_id = $1", [sub.orgId, at]);
      return { result: "paid" };
    }
    if (!("state" in event)) return { result: "ignored" };
    return this.#applyState(tx, event.state, event.occurredAt);
  }

  /** A subscription's state as of `at` (a webhook's occurred_at, or the reconcile's updated_at). */
  async #applyState(tx: Queryable, state: SubscriptionState, at: Date, options: { newerOnly?: boolean } = {}): Promise<{ result: string; error?: string }> {
    let orgId = state.orgId;
    const { rows: byRef } = await tx.query("select org_id from subscriptions where subscription_ref = $1", [state.subscriptionRef]);
    orgId ??= byRef[0]?.org_id as string | undefined;
    if (!orgId) return { result: "unknown-org", error: `subscription ${state.subscriptionRef} carries no hangar_org and is not recorded` };
    const { rows: orgs } = await tx.query("select id from orgs where id = $1", [orgId]);
    if (!orgs.length) return { result: "unknown-org", error: `subscription ${state.subscriptionRef} names org ${orgId}, which this Hangar does not have` };
    const current = await this.#sub(orgId, tx);
    if (current) {
      if (at < current.stateAt || (options.newerOnly && at <= current.stateAt)) return { result: "older" };
      // Another subscription's news never replaces a live one: only once the recorded one has ended, or for a new one starting.
      if (current.subscriptionRef && current.subscriptionRef !== state.subscriptionRef && current.status !== "canceled" && state.status === "canceled") return { result: "other-subscription" };
    }
    const same = !!current && current.subscriptionRef === state.subscriptionRef;
    const paidAgain = (state.status === "active" || state.status === "trialing") && (!current?.paymentAt || at > current.paymentAt);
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
        state.subscriptionRef,
        state.status,
        state.seats,
        state.interval,
        state.currentPeriodEnd?.toISOString() ?? null,
        state.cancelAtPeriodEnd,
        keepGrace?.toISOString() ?? null,
        at.toISOString(),
        same ? (current!.paymentAt?.toISOString() ?? null) : null,
      ],
    );
    // A new subscription's quantity is checked against the members at the next sync.
    if (!same) await tx.query("update subscriptions set seats_dirty_at = $2 where org_id = $1", [orgId, new Date(0).toISOString()]);
    return { result: state.status };
  }

  async seatsChanged(slug: string): Promise<void> {
    this.#cache.delete(slug);
    if (!this.#provider) return;
    const org = await this.#orgBySlug(slug);
    if (org) await this.#o.db.query("update subscriptions set seats_dirty_at = $2 where org_id = $1 and status <> 'canceled'", [org.id, this.#now().toISOString()]);
  }

  async beforeOrgDelete(slug: string): Promise<void> {
    const org = await this.#orgBySlug(slug);
    const sub = org ? await this.#sub(org.id) : undefined;
    if (sub && sub.status !== "canceled") throw new HangarError("conflict", `${slug} still has a subscription; cancel it under Billing, Manage billing, then delete the org once it has ended`);
  }

  /**
   * `billing-sync`: subscriptions whose members changed more than the debounce ago take the new quantity
   * (prorated); then every subscription the provider changed since the last pass, in case a webhook was lost.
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
        const applied = await db.transaction((tx) => this.#applyState(tx, state, state.updatedAt, { newerOnly: true }));
        if (applied.result !== "older") reconciled++;
      }
      this.#cache.clear();
    } catch (error) {
      failed++;
      logger.warn("The billing reconcile could not list subscriptions; the next billing sync tries again", { provider: this.payments, error });
      return { counts: { seats, reconciled, failed }, next: since.toISOString() };
    }
    return { counts: { seats, reconciled, ...(failed ? { failed } : {}) }, next: started.toISOString() };
  }
}
