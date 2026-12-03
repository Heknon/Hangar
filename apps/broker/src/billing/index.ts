import { randomBytes } from "node:crypto";
import { BlockList } from "node:net";
import { BillingView, BindSubscriptionRequest, CheckoutRequest, HangarError, type BillingConflict, type BillingInvoice, type BillingRedirect, type PlanFeature, type PlanQuota } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { addPersonal, pseudonym, withContext, type Logger } from "@hangar/telemetry";
import type { BrokerConfig } from "../config.ts";
import type { Audited } from "../broker/audit.ts";
import type { Principal } from "../broker/auth.ts";
import type { Db, Queryable } from "../broker/db.ts";
import type { BillingService, Decision, Entitlements, Subject } from "../broker/entitlements.ts";
import { allowList } from "../broker/outbound.ts";
import { decide, quota, standing, type Payments, type Standing, type Subscription } from "./plans.ts";
import { PADDLE_API, paddleProvider } from "./paddle.ts";
import type { PaymentEvent, PaymentProvider, RefundOutcome, SubscriptionState } from "./provider.ts";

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
/** An unpaid checkout older than this is closed at the provider (billing-sync, or the org's next checkout or delete). */
export const CHECKOUT_TTL_MS = DAY;
/** An org's checkout lock older than this was left by a broker that stopped mid-call, and is taken over. */
const CHECKOUT_LOCK_STALE_MS = 60_000;
/** How long a checkout waits for another of the same org's to finish at the provider before saying try again. */
const CHECKOUT_LOCK_WAIT_MS = 10_000;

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
  openedBy: string;
  interval: "month" | "year";
  url: string;
  createdAt: Date;
  subscriptionRef: string | undefined;
}

type Conflict = BillingConflict["kind"];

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
    openedBy: row.opened_by as string,
    interval: row.interval as CheckoutRow["interval"],
    url: row.url as string,
    createdAt: new Date(row.created_at as string),
    subscriptionRef: (row.subscription_ref as string | null) ?? undefined,
  };
}

function conflictView(row: Record<string, unknown>): BillingConflict {
  const iso = (value: unknown) => new Date(value as string).toISOString();
  return {
    id: String(row.id),
    kind: row.kind as BillingConflict["kind"],
    subscription: row.subscription_ref as string,
    ...(row.slug ? { org: row.slug as string } : {}),
    detail: row.detail as string,
    at: iso(row.at),
    ...(row.refund ? { refund: row.refund as string } : {}),
    ...(row.resolved_at ? { resolvedAt: iso(row.resolved_at) } : {}),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by as string } : {}),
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
  /**
   * An org has just lost Team (lapsed, ended): billing-sync calls this once per lapse, and the broker cuts what
   * anyone but each environment's maker opened of it (broker.cutTeamAccess).
   */
  onTeamLost?: (slug: string) => Promise<unknown>;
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
  /** Checkout locks dated ahead of this broker's clock: which holder, and when this broker first saw it (#holding). */
  readonly #aheadSeen = new Map<string, { holder: string; since: number }>();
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

  async #openCheckouts(orgId: string, db: Queryable = this.#o.db): Promise<CheckoutRow[]> {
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
   * A checkout for the org's members. One at a time per org, and each is the admin's it was opened for: their own
   * open one is reused for the same period; any other (another admin's, the other period, or one past its TTL) is
   * canceled at the provider first, so two can never both be paid and one admin's link is never handed to another.
   */
  async checkout(user: Principal, slug: string, body: unknown): Promise<BillingRedirect> {
    const request = parseOrThrow(CheckoutRequest, body ?? {}, "checkout");
    return this.#o.audited(user.id, `orgs.billing.checkout:${slug}`, async () => {
      const org = await this.#manage(user, slug);
      const provider = this.#provider;
      if (!provider) throw new HangarError("conflict", "Hangar is free during the beta: there is nothing to buy, and Team features are already on");
      if (this.#o.config.billing.enterpriseOrgs.includes(slug)) throw new HangarError("conflict", `${slug} is on an Enterprise agreement, billed outside the console`);
      // Reserved, then the provider's calls, then recorded: no database lock is held while the provider answers.
      return this.#holding(org.id, async () => {
        const sub = await this.#sub(org.id);
        if (sub && sub.status !== "canceled") throw new HangarError("conflict", `${slug} already has a subscription; change it under Manage billing`);
        for (const open of await this.#openCheckouts(org.id)) {
          if (open.openedBy === user.id && open.interval === request.interval && this.#o.now() - open.createdAt.getTime() < CHECKOUT_TTL_MS) return { url: open.url };
          await this.#closeCheckout(open, `a checkout for ${slug} has just been paid; its subscription shows here within a minute, then change it under Manage billing`);
        }
        const seats = Math.max(1, await this.#members(org.id));
        const made = await provider.checkout({ id: org.id, customerRef: sub?.customerRef }, "team", seats, request.interval);
        await this.#o.db.query("insert into billing_checkouts (payment_provider, transaction_ref, org_id, opened_by, interval, url, created_at) values ($1, $2, $3, $4, $5, $6, $7)", [
          this.payments,
          made.transactionRef,
          org.id,
          user.id,
          request.interval,
          made.url,
          this.#now().toISOString(),
        ]);
        // Their role, again now that the checkout is recorded: one removed (or made a member) while the provider
        // answered was not seen by rolesChanged, which found no checkout of theirs yet. Theirs is closed, not handed out.
        if (!(await this.#admins(org.id)).has(user.id)) {
          const [mine] = (await this.#openCheckouts(org.id)).filter((open) => open.transactionRef === made.transactionRef);
          if (mine) await this.#closeCheckout(mine, `a checkout for ${slug} has just been paid`);
          throw new HangarError("forbidden", `you are no longer an owner or admin of ${slug}, so you cannot open its checkout`);
        }
        return { url: made.url };
      });
    }, () => `org:${slug}`);
  }

  /**
   * Runs `fn` holding the org's checkout lock (billing_checkout_locks): one opening or closing of its checkouts at a
   * time, without a database lock across the provider's calls. Waits a little for another holder, then says try again.
   */
  async #holding<T>(orgId: string, fn: () => Promise<T>, waitMs = CHECKOUT_LOCK_WAIT_MS): Promise<T> {
    const { db } = this.#o;
    const deadline = Date.now() + waitMs;
    // This holding's own token: only it releases the lock, whatever the clocks say.
    const holder = randomBytes(12).toString("hex");
    for (;;) {
      const now = this.#o.now();
      const stale = new Date(now - CHECKOUT_LOCK_STALE_MS).toISOString();
      const { rows } = await db.query(
        "insert into billing_checkout_locks (org_id, at, holder) values ($1, $2, $3) on conflict (org_id) do update set at = excluded.at, holder = excluded.holder where billing_checkout_locks.at < $4 returning org_id",
        [orgId, new Date(now).toISOString(), holder, stale],
      );
      if (rows.length) break;
      // A lock dated ahead of this clock (another broker's runs fast) counts as taken when first seen here, so it goes
      // stale a minute later at most; the row is left as it is, for its holder to release.
      const { rows: held } = await db.query("select at, holder from billing_checkout_locks where org_id = $1", [orgId]);
      const other = held[0] ? { at: new Date(held[0].at as string).getTime(), holder: held[0].holder as string } : undefined;
      if (other && other.at > now) {
        const seen = this.#aheadSeen.get(orgId);
        if (seen?.holder !== other.holder) this.#aheadSeen.set(orgId, { holder: other.holder, since: now });
        else if (seen.since < now - CHECKOUT_LOCK_STALE_MS) {
          const { rows: taken } = await db.query("update billing_checkout_locks set at = $3, holder = $4 where org_id = $1 and holder = $2 returning org_id", [orgId, other.holder, new Date(now).toISOString(), holder]);
          if (taken.length) break;
        }
      }
      if (Date.now() > deadline) throw new HangarError("conflict", "this org's checkout is being opened or closed right now; try again in a moment", { retryable: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.#aheadSeen.delete(orgId);
    try {
      return await fn();
    } finally {
      await db.query("delete from billing_checkout_locks where org_id = $1 and holder = $2", [orgId, holder]);
    }
  }

  /** Cancels an unpaid checkout at the provider and records it closed; refuses with `paid` when it has been paid meanwhile. */
  async #closeCheckout(open: CheckoutRow, paid: string, db: Queryable = this.#o.db): Promise<void> {
    const closed = await this.#provider!.closeCheckout(open.transactionRef);
    if (!closed) throw new HangarError("conflict", paid, { retryable: true });
    await db.query("update billing_checkouts set closed_at = $3 where payment_provider = $1 and transaction_ref = $2 and closed_at is null", [this.payments, open.transactionRef, this.#now().toISOString()]);
  }

  /** Closes open checkouts of an org that `keep` refuses; one paid meanwhile is left for its webhook. How many closed. */
  async #closeOpen(orgId: string, keep: (open: CheckoutRow) => boolean, waitMs?: number): Promise<number> {
    return this.#holding(orgId, async () => {
      let closed = 0;
      for (const open of await this.#openCheckouts(orgId)) {
        if (keep(open)) continue;
        try {
          await this.#closeCheckout(open, "paid");
          closed++;
        } catch (error) {
          if (!(error instanceof HangarError && error.code === "conflict")) throw error;
        }
      }
      return closed;
    }, waitMs);
  }

  /**
   * Members' roles changed (or they left): a checkout an admin opened goes once they are no longer an owner or
   * admin of the org, so a link they kept cannot buy for it.
   */
  async rolesChanged(slug: string, users: readonly string[]): Promise<void> {
    if (!this.#provider || !users.length) return;
    // After the change is made: it never fails it. Whatever is not closed here, billing-sync closes.
    try {
      const org = await this.#orgBySlug(slug);
      if (!org) return;
      const admins = await this.#admins(org.id);
      const gone = new Set(users.filter((user) => !admins.has(user)));
      if (!(await this.#openCheckouts(org.id)).some((open) => gone.has(open.openedBy))) return;
      await this.#closeOpen(org.id, (open) => !gone.has(open.openedBy), 0);
    } catch (error) {
      this.#o.logger.warn("A checkout of someone who is no longer an org's admin could not be closed yet; billing-sync closes it", { provider: this.payments, error });
    }
  }

  async #admins(orgId: string): Promise<Set<string>> {
    const { rows } = await this.#o.db.query("select user_id from org_members where org_id = $1 and role in ('owner', 'admin')", [orgId]);
    return new Set(rows.map((row) => row.user_id as string));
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
    if (event.type === "refund.updated") return this.#refundUpdated(tx, event.subscriptionRef);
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
  async #conflict(tx: Queryable, kind: Conflict, orgId: string | undefined, subscriptionRef: string, detail: string): Promise<boolean> {
    // Once per subscription and kind: its later events, and the reconcile, say the same again.
    const { rows } = await tx.query(
      "insert into billing_conflicts (payment_provider, kind, org_id, subscription_ref, detail, at) values ($1, $2, $3, $4, $5, $6) on conflict (payment_provider, kind, subscription_ref) do nothing returning id",
      [this.payments, kind, orgId ?? null, subscriptionRef, detail, this.#now().toISOString()],
    );
    if (rows.length) this.#o.logger.warn("A payment provider's subscription does not match Hangar's records; it is kept in billing_conflicts for an operator, and changes nothing", { provider: this.payments, reason: kind });
    return rows.length > 0;
  }

  /**
   * The checkout of Hangar's that made this subscription: by its created event's transaction, or else (an event that
   * does not name it, or the reconcile) by asking the provider for the subscription's transactions. Only for one that
   * claims a Hangar org or is at a Team price: the provider's account may sell other things.
   */
  async #checkoutOf(tx: Queryable, state: SubscriptionState): Promise<CheckoutRow | undefined> {
    const find = async (ref: string) => {
      const { rows } = await tx.query("select * from billing_checkouts where payment_provider = $1 and transaction_ref = $2", [this.payments, ref]);
      return rows[0] ? checkoutRow(rows[0]) : undefined;
    };
    if (state.transactionRef) return find(state.transactionRef);
    if (!state.orgId && !state.teamPrice) return undefined;
    for (const ref of await this.#provider!.transactionsOf(state.subscriptionRef)) {
      const found = await find(ref);
      if (found) return found;
    }
    return undefined;
  }

  /** A subscription's state as of `at` (a webhook's occurred_at, or the reconcile's updated_at). */
  async #applyState(tx: Queryable, state: SubscriptionState, at: Date, options: { reconcile?: boolean; bindTo?: string } = {}): Promise<{ result: string; error?: string }> {
    const ref = state.subscriptionRef;
    // Which org: the one it is recorded for, else the one whose checkout made it (or an operator binds it to).
    // Custom data only cross-checks.
    const { rows: byRef } = await tx.query("select org_id, status from subscriptions where subscription_ref = $1 for update", [ref]);
    let orgId = byRef[0]?.org_id as string | undefined;
    let checkout: CheckoutRow | undefined;
    if (!orgId) {
      checkout = await this.#checkoutOf(tx, state);
      if (options.bindTo) {
        // An operator's binding (bind() refuses one whose Hangar checkout was for another org): its checkout, if
        // Hangar made one for this org, is closed with it.
        if (checkout && checkout.orgId !== options.bindTo) checkout = undefined;
        orgId = options.bindTo;
      } else if (!checkout) {
        if (state.orgId) await this.#conflict(tx, "unbound", undefined, ref, `subscription ${ref} names org ${state.orgId} in its custom data, but no checkout Hangar opened made it`);
        return { result: state.orgId ? "conflict" : "not-ours" };
      } else {
        orgId = checkout.orgId;
      }
    }
    if (state.orgId && state.orgId !== orgId) await this.#conflict(tx, "custom-data-mismatch", orgId, ref, `subscription ${ref} names org ${state.orgId} in its custom data; it stays with org ${orgId}, which it was bought for`);
    const { rows: orgs } = await tx.query("select id from orgs where id = $1 and deleted_at is null", [orgId]);
    if (!orgs.length) {
      // Bought for an org deleted since, or bound to one in the moment it was being deleted (its payment raced the
      // delete): nobody gets it, and it is canceled at once and refunded so nobody pays for it. Once: its checkout
      // then names it, its row says canceled, and a later event or the reconcile changes nothing.
      const live = byRef.length ? byRef[0]!.status !== "canceled" : checkout?.subscriptionRef !== ref;
      if (live) {
        const first = await this.#conflict(tx, "deleted-org", orgId, ref, `subscription ${ref} was bought for org ${orgId}, which has been deleted; canceled and refunded at the provider`);
        if (state.status !== "canceled") await this.#provider!.cancelNow(ref);
        if (first) await this.#refund(tx, ref);
        await this.#closed(tx, checkout, ref, at);
        if (byRef.length) await tx.query("update subscriptions set status = 'canceled', cancel_at_period_end = false, seats_dirty_at = null, updated_at = now() where subscription_ref = $1", [ref]);
      }
      return { result: "deleted-org" };
    }
    // A new binding takes only a subscription at a Team price: the buyer can change a checkout's items before paying.
    if (!byRef.length && !state.teamPrice) {
      await this.#conflict(tx, "price-mismatch", orgId, ref, `subscription ${ref} came from a checkout for org ${orgId}, but none of its items is at a Team price (billing.payments.paddle.prices); it gives the org nothing`);
      await this.#closed(tx, checkout, ref, at);
      return { result: "price-mismatch" };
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

  /**
   * A deleted org's purchase, canceled: a full refund of every payment it took asked at the provider, and where each
   * stands kept on its conflict for support. "Requested" until the provider approves it: its adjustment.updated
   * webhook, or billing-sync for a week, reads it again. One with nothing billed yet, or a provider that could not be
   * reached, is left for billing-sync to try again; a refusal or a rejection is final, and support follows it up.
   */
  async #refund(db: Queryable, ref: string): Promise<void> {
    let outcome: RefundOutcome;
    try {
      const { rows } = await db.query("select refund_refused from billing_conflicts where payment_provider = $1 and kind = 'deleted-org' and subscription_ref = $2", [this.payments, ref]);
      const before = rows[0]?.refund_refused ? (JSON.parse(rows[0].refund_refused as string) as RefundOutcome["refused"]) : [];
      outcome = await this.#provider!.refundAll(ref, before);
    } catch (error) {
      this.#o.logger.warn("A deleted org's purchase could not be refunded yet; billing-sync tries again", { provider: this.payments, error });
      return;
    }
    const by = (ids: string[]) => `${ids.length} payment${ids.length === 1 ? "" : "s"} (${ids.join(", ")})`;
    const them = (ids: unknown[]) => (ids.length === 1 ? "it" : "them");
    const note = [
      ...(outcome.refunded.length ? [`refunded in full: ${by(outcome.refunded)}`] : []),
      ...(outcome.requested.length ? [`refund requested, awaiting the provider's approval: ${by(outcome.requested)}`] : []),
      ...(outcome.rejected.length ? [`refund rejected by the provider: ${by(outcome.rejected)}; refund ${them(outcome.rejected)} by hand`] : []),
      ...(outcome.partly.length ? [`partly refunded by support before: ${by(outcome.partly)}; refund the rest by hand`] : []),
      ...(outcome.refused.length ? [`refused by the provider: ${outcome.refused.map((each) => `${each.transaction} (${each.code})`).join(", ")}; refund ${them(outcome.refused)} by hand`] : []),
    ].join("; ");
    // Nothing paid yet: billing-sync looks again.
    if (!note) return;
    await db.query("update billing_conflicts set refund = $3, refund_open = $4, refund_refused = $5 where payment_provider = $1 and kind = 'deleted-org' and subscription_ref = $2", [
      this.payments,
      ref,
      note,
      outcome.requested.length > 0,
      outcome.refused.length ? JSON.stringify(outcome.refused) : null,
    ]);
  }

  /** The provider approved or rejected a refund: a deleted org's purchase's is read again (others are support's own). */
  async #refundUpdated(tx: Queryable, ref: string): Promise<{ result: string }> {
    const { rows } = await tx.query("select 1 from billing_conflicts where payment_provider = $1 and kind = 'deleted-org' and subscription_ref = $2 and refund_open", [this.payments, ref]);
    if (!rows.length) return { result: "ignored" };
    await this.#refund(tx, ref);
    return { result: "refund" };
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
    const paid = `${slug}'s checkout has just been paid; its subscription shows on the Billing page within a minute: cancel it under Manage billing, then delete ${slug} once it has ended`;
    await this.#holding(org.id, async () => {
      for (const open of await this.#openCheckouts(org.id)) await this.#closeCheckout(open, paid);
      // Read again now that nothing can be paid any more: a payment whose webhook bound it while the checkouts were
      // read (its checkout then closed, so not in the list) refuses the delete too. One whose webhook comes after the
      // delete is canceled and refunded as a deleted org's (#applyState, and billing-sync's sweep).
      const now = await this.#sub(org.id);
      if (now && now.status !== "canceled") throw new HangarError("conflict", paid, { retryable: true });
    });
  }

  #operator(user: Principal): void {
    if (!user.admin) throw new HangarError("forbidden", "billing conflicts are for this Hangar's operator admins");
  }

  /** GET /v1/billing/conflicts: newest first, those not resolved yet unless `all`. */
  async conflicts(user: Principal, all: boolean): Promise<BillingConflict[]> {
    this.#operator(user);
    const { rows } = await this.#o.db.query(
      `select c.*, o.slug from billing_conflicts c left join orgs o on o.id = c.org_id and o.deleted_at is null
       where c.payment_provider = $1 ${all ? "" : "and c.resolved_at is null"} order by c.id desc limit 500`,
      [this.payments],
    );
    return rows.map(conflictView);
  }

  /** POST /v1/billing/conflicts/{id}:resolve: an operator looked into it (and bound, refunded or left it). */
  async resolveConflict(user: Principal, id: string): Promise<BillingConflict> {
    this.#operator(user);
    if (!/^[0-9]{1,18}$/.test(id)) throw new HangarError("not_found", `no billing conflict ${id}`);
    return this.#o.audited(user.id, `billing.conflicts.resolve:${id}`, async () => {
      const { db } = this.#o;
      await db.query("update billing_conflicts set resolved_at = $3, resolved_by = $4 where payment_provider = $1 and id = $2 and resolved_at is null", [this.payments, id, this.#now().toISOString(), user.id]);
      const { rows } = await db.query("select c.*, o.slug from billing_conflicts c left join orgs o on o.id = c.org_id and o.deleted_at is null where c.payment_provider = $1 and c.id = $2", [this.payments, id]);
      if (!rows[0]) throw new HangarError("not_found", `no billing conflict ${id}`);
      return conflictView(rows[0]);
    });
  }

  /**
   * POST /v1/billing/subscriptions/{id}:bind: an operator binds a subscription made outside Hangar's checkout (one
   * support made in the provider's dashboard, say) to an org, after reading it at the provider: live, at a Team
   * price, bound to no other org, and the org with no live one of its own. Its conflicts are marked resolved.
   */
  async bind(user: Principal, subscriptionRef: string, body: unknown): Promise<{ org: string; subscription: string; status: string }> {
    this.#operator(user);
    const request = parseOrThrow(BindSubscriptionRequest, body ?? {}, "bind");
    const provider = this.#provider;
    if (!provider) throw new HangarError("conflict", "payments are off (the free beta): there is nothing to bind");
    if (!/^[A-Za-z0-9_]{1,64}$/.test(subscriptionRef)) throw new HangarError("not_found", "no such subscription at the payment provider");
    // The audit names the subscription by an opaque id of Hangar's, never the provider's.
    return this.#o.audited(user.id, `billing.bind:${request.org}:sub-${pseudonym(`subscription\0${subscriptionRef}`)}`, async () => {
      const org = await this.#orgBySlug(request.org);
      if (!org) throw new HangarError("not_found", `no org ${request.org}`, { path: "org" });
      const state = await provider.subscription(subscriptionRef);
      if (!state.status || state.status === "canceled") throw new HangarError("conflict", `the subscription is ${state.status ?? state.providerStatus ?? "in a state Hangar does not know"} at the provider: there is nothing to bind`);
      if (!state.teamPrice) throw new HangarError("conflict", "none of the subscription's items is at a Team price (billing.payments.paddle.prices), so it cannot give an org Team");
      // Under the org's checkout lock, and in one transaction: what the checks read is what is bound, and the org's
      // own open checkouts are closed with it (once bound the org has its subscription, and a checkout left open
      // could still be paid for a second one). One paid meanwhile refuses the bind.
      const result = await this.#holding(org.id, () =>
        this.#o.db.transaction(async (tx) => {
          const { rows } = await tx.query("select org_id from subscriptions where subscription_ref = $1", [subscriptionRef]);
          if (rows[0] && rows[0].org_id !== org.id) throw new HangarError("conflict", "the subscription is bound to another org already");
          // Another org's by what Hangar knows: a checkout Hangar opened for it (its webhooks may be late), or custom
          // data naming another org that exists. Those are not an operator's to move.
          const checkout = rows[0] ? undefined : await this.#checkoutOf(tx, state);
          if (checkout && checkout.orgId !== org.id) throw new HangarError("conflict", "the subscription came from a checkout Hangar opened for another org: it is that org's, and binds to it when its webhook arrives (or at the next billing sync)");
          if (state.orgId && state.orgId !== org.id) {
            const { rows: named } = await tx.query("select 1 from orgs where id = $1 and deleted_at is null", [state.orgId]);
            if (named.length) throw new HangarError("conflict", "the subscription's custom data names another org of this Hangar's; bind it to that org, or have support correct its custom data at the provider first");
          }
          const current = await this.#sub(org.id, tx, true);
          if (current && current.subscriptionRef !== subscriptionRef && current.status !== "canceled") throw new HangarError("conflict", `${org.slug} has a live subscription of its own; it ends first (or cancel it under Manage billing)`);
          for (const open of await this.#openCheckouts(org.id, tx)) {
            if (open.transactionRef === checkout?.transactionRef) continue;
            await this.#closeCheckout(open, `${org.slug}'s own checkout has just been paid; its subscription shows within a minute, so there is nothing to bind`, tx);
          }
          const applied = await this.#applyState(tx, state, state.updatedAt, { bindTo: org.id });
          await tx.query("update billing_conflicts set resolved_at = $3, resolved_by = $4 where payment_provider = $1 and subscription_ref = $2 and resolved_at is null", [this.payments, subscriptionRef, this.#now().toISOString(), user.id]);
          return applied.result;
        }),
      );
      this.#cache.clear();
      return { org: org.slug, subscription: subscriptionRef, status: result };
    }, () => `org:${request.org}`);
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
    const csp = `default-src 'none'; script-src 'nonce-${nonce}' https://cdn.paddle.com; frame-src ${paddle}; connect-src https://*.paddle.com; img-src 'self' data: https://*.paddle.com; style-src 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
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
    // Deleted orgs' subscriptions are left to the deletedOrgs step, which cancels them.
    const { rows } = await db.query(
      "select s.* from subscriptions s join orgs o on o.id = s.org_id and o.deleted_at is null where s.seats_dirty_at is not null and s.seats_dirty_at <= $1 and s.status <> 'canceled' order by s.seats_dirty_at limit $2",
      [due, batch],
    );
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
    const counts: Record<string, number> = { seats };
    const step = async (name: string, fn: () => Promise<number>) => {
      try {
        const n = await fn();
        if (n) counts[name] = n;
      } catch (error) {
        failed++;
        logger.warn("A billing sync step failed; the next billing sync tries again", { provider: this.payments, step: name, error });
      }
    };
    await step("checkoutsClosed", () => this.#closeStale(batch));
    await step("deletedOrgs", () => this.#deletedOrgs(batch, () => failed++));
    await step("refunds", () => this.#retryRefunds(batch));
    const since = cursor && !Number.isNaN(Date.parse(cursor)) ? new Date(cursor) : new Date(started.getTime() - DAY);
    let reconciled = 0;
    let next = started.toISOString();
    try {
      const changed = await withContext({}, () => provider.listChangedSince(since));
      for (const state of changed) {
        const applied = await withContext({}, async () => {
          addPersonal([state.subscriptionRef, state.customerRef], { idShaped: true });
          return db.transaction((tx) => this.#applyState(tx, state, state.updatedAt, { reconcile: true }));
        });
        if (applied.result !== "older" && applied.result !== "not-ours") reconciled++;
      }
      await step("retried", () => this.#retryPending(batch));
    } catch (error) {
      failed++;
      next = since.toISOString();
      logger.warn("The billing reconcile could not list subscriptions; the next billing sync tries again", { provider: this.payments, error });
    }
    counts.reconciled = reconciled;
    this.#cache.clear();
    await step("teamLost", () => this.#teamLapses());
    return { counts: { ...counts, ...(failed ? { failed } : {}) }, next };
  }

  /** Unpaid checkouts past CHECKOUT_TTL_MS, canceled at the provider so an old link can no longer buy. */
  async #closeStale(batch: number): Promise<number> {
    const cutoff = this.#o.now() - CHECKOUT_TTL_MS;
    // Also those whose admin has left or been made a member (rolesChanged closes them at once when it can).
    const { rows } = await this.#o.db.query(
      `select c.org_id from billing_checkouts c where c.payment_provider = $1 and c.closed_at is null and (c.created_at < $2
         or not exists (select 1 from org_members m where m.org_id = c.org_id and m.user_id = c.opened_by and m.role in ('owner', 'admin')))
       group by c.org_id order by min(c.created_at) limit $3`,
      [this.payments, new Date(cutoff).toISOString(), batch],
    );
    let closed = 0;
    for (const row of rows) {
      const admins = await this.#admins(row.org_id as string);
      closed += await this.#closeOpen(row.org_id as string, (open) => open.createdAt.getTime() >= cutoff && admins.has(open.openedBy));
    }
    return closed;
  }

  /**
   * Live subscriptions recorded for an org deleted since: a payment whose webhook bound it in the moment the org was
   * being deleted. Read at the provider and applied as a deleted org's: canceled and refunded, a conflict kept.
   */
  async #deletedOrgs(batch: number, failed: () => void): Promise<number> {
    const { rows } = await this.#o.db.query(
      "select s.subscription_ref from subscriptions s join orgs o on o.id = s.org_id where s.payment_provider = $1 and s.status <> 'canceled' and s.subscription_ref is not null and o.deleted_at is not null order by s.updated_at limit $2",
      [this.payments, batch],
    );
    let done = 0;
    for (const row of rows) {
      // Each in a context of its own, its id marked personal, and logged there: the provider's error repeats the id,
      // and the step's own log (outside this context) would not scrub it. A failure leaves the rest to go on.
      await withContext({}, async () => {
        try {
          const ref = row.subscription_ref as string;
          addPersonal([ref], { idShaped: true });
          const state = await this.#provider!.subscription(ref);
          await this.#o.db.transaction((tx) => this.#applyState(tx, state, state.updatedAt, { reconcile: true }));
          done++;
        } catch (error) {
          failed();
          this.#o.logger.warn("A deleted org's subscription could not be canceled yet; the next billing sync tries again", { provider: this.payments, error });
        }
      });
    }
    return done;
  }

  /**
   * Deleted orgs' purchases whose refund is not settled: none asked yet (nothing billed, or the provider unreachable),
   * or one awaiting the provider's approval. Looked at again for a week; then support follows up what is still open.
   */
  async #retryRefunds(batch: number): Promise<number> {
    const { rows } = await this.#o.db.query(
      "select subscription_ref from billing_conflicts where payment_provider = $1 and kind = 'deleted-org' and (refund is null or refund_open) and resolved_at is null and at > $2 order by id limit $3",
      [this.payments, new Date(this.#o.now() - 7 * DAY).toISOString(), batch],
    );
    for (const row of rows) await this.#refund(this.#o.db, row.subscription_ref as string);
    return rows.length;
  }

  /**
   * Orgs that have just lost Team (the notice ended without a subscription, grace ran out, it ended): once per lapse,
   * the broker cuts what anyone but each environment's maker opened (onTeamLost). An org with Team again is
   * forgotten, so a later lapse cuts again. Only orgs with an environment, or one cut already, are looked at.
   */
  async #teamLapses(): Promise<number> {
    const onTeamLost = this.#o.onTeamLost;
    if (!onTeamLost) return 0;
    const { db } = this.#o;
    const { rows } = await db.query(
      `select o.id, o.slug, l.org_id is not null as cut from orgs o left join billing_team_lapses l on l.org_id = o.id
       where o.deleted_at is null and (l.org_id is not null or exists (select 1 from environments e where e.owner = 'org:' || o.slug and e.state <> 'deleted'))`,
    );
    let cut = 0;
    for (const row of rows) {
      const slug = row.slug as string;
      const { allowed } = await this.#check({ userId: "billing-sync", org: slug }, "shared_envs");
      if (!allowed && !row.cut) {
        await onTeamLost(slug);
        await db.query("insert into billing_team_lapses (org_id, at) values ($1, $2) on conflict do nothing", [row.id, this.#now().toISOString()]);
        cut++;
      } else if (allowed && row.cut) {
        await db.query("delete from billing_team_lapses where org_id = $1", [row.id]);
      }
    }
    return cut;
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
