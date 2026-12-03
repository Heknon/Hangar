import { createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the parts of Paddle Billing's API (v2, `Paddle-Version: 1`) Hangar uses, written from Paddle's public
 * API reference: transactions (a checkout and its link, invoices and their PDFs), subscriptions (list, get, a
 * quantity change), customer portal sessions, and signed webhooks to a notification destination. What a buyer
 * does in Paddle's own pages (paying at checkout, a card that fails, cancelling in the portal) is a method here,
 * which updates the records and sends the webhooks Paddle would, signed with the destination's secret key.
 * Tests, the console's dev server and the leak test drive it; the opt-in sandbox e2e runs the same flows against
 * Paddle's real sandbox.
 */

export interface FakeEvent {
  event_id: string;
  event_type: string;
  occurred_at: string;
  notification_id: string;
  data: Record<string, unknown>;
}

interface Customer {
  id: string;
  email: string;
  name: string | null;
  status: "active";
  created_at: string;
  updated_at: string;
}

interface Item {
  price: { id: string; billing_cycle: { interval: string; frequency: number } };
  quantity: number;
  status: "active";
}

export interface Subscription {
  id: string;
  status: "active" | "trialing" | "past_due" | "paused" | "canceled";
  customer_id: string;
  address_id: string;
  currency_code: string;
  custom_data: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  started_at: string;
  canceled_at: string | null;
  billing_cycle: { interval: string; frequency: number };
  current_billing_period: { starts_at: string; ends_at: string } | null;
  scheduled_change: { action: "cancel" | "pause" | "resume"; effective_at: string; resume_at: null } | null;
  items: Item[];
}

interface Transaction {
  id: string;
  status: "draft" | "ready" | "billed" | "paid" | "completed" | "canceled" | "past_due";
  customer_id: string | null;
  address_id: string | null;
  subscription_id: string | null;
  custom_data: Record<string, unknown> | null;
  currency_code: string;
  collection_mode: string;
  created_at: string;
  updated_at: string;
  billed_at: string | null;
  items: { price_id: string; quantity: number }[];
  details: { totals: { subtotal: string; tax: string; total: string; grand_total: string } };
  checkout: { url: string } | null;
  payments: { status: string; method_details: { type: string; card: { type: string; last4: string; expiry_month: number; expiry_year: number; cardholder_name: string } } | null }[];
}

/** The buyer a completed checkout records: what Paddle's own checkout page collects, which Hangar never sees in its API calls. */
export interface Buyer {
  email: string;
  name: string;
  cardholder: string;
  address: { first_line: string; city: string; postal_code: string; country_code: string };
}

export const DEFAULT_BUYER: Buyer = { email: "buyer@example.test", name: "Test Buyer", cardholder: "Test Buyer", address: { first_line: "1 Test Street", city: "Testville", postal_code: "00000", country_code: "US" } };

/** `Paddle-Signature` for `body` at `ts` (seconds) with `secret`: `ts=<ts>;h1=<hex HMAC-SHA256 of "ts:body">`. */
export function paddleSignature(secret: string, body: string | Uint8Array, ts = Math.floor(Date.now() / 1000)): string {
  const h1 = createHmac("sha256", secret).update(`${ts}:`).update(body).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

const id = (prefix: string) => `${prefix}_01${randomBytes(12).toString("hex")}`;

export interface FakePaddleOptions {
  apiKey: string;
  webhookSecret: string;
  /** Price ids and their unit price in cents: the Team seat monthly and yearly. */
  prices: Record<string, { interval: "month" | "year"; unitCents: number }>;
  /** Where signed webhooks go (the broker's POST /v1/billing/paddle); none: they are only kept in `events`. */
  webhookUrl?: string;
  /** The fake's clock: occurred_at and updated_at. */
  now?: () => number;
}

export class FakePaddle {
  readonly options: FakePaddleOptions;
  readonly customers = new Map<string, Customer>();
  readonly subscriptions = new Map<string, Subscription>();
  readonly transactions = new Map<string, Transaction>();
  /** Refunds (POST /adjustments), in order: pending approval until `settleRefund` approves or rejects one. */
  readonly adjustments: { id: string; action: string; type?: string; transaction_id: string; subscription_id: string | null; status: string; reason: string; updated_at?: string }[] = [];
  /** Every event made, in order, whether delivered or not. */
  readonly events: FakeEvent[] = [];
  /** Every API request: method, path (with its query), body. */
  readonly requests: { method: string; path: string; body: unknown; headers: IncomingMessage["headers"] }[] = [];
  /** Webhook answers: event id and the broker's status. */
  readonly deliveries: { eventId: string; status: number; body: string }[] = [];
  /** While false, events are made but not sent (a lost webhook; the reconcile must find what changed). */
  deliver = true;
  /** Fail the next request whose `METHOD path` matches, once, with this status and Paddle error body. */
  readonly failures: { match: RegExp; status: number; error: { type: string; code: string; detail: string } }[] = [];
  /** Requests whose `METHOD path` matches wait for `until` before they are answered (a slow Paddle). */
  readonly holds: { match: RegExp; until: Promise<void> }[] = [];
  #server: Server | undefined;
  /** Webhooks of API calls that Paddle sends after answering (see #after). */
  readonly #later = new Set<Promise<unknown>>();
  url = "";

  constructor(options: FakePaddleOptions) {
    this.options = options;
  }

  #now(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }

  async listen(host = "127.0.0.1"): Promise<string> {
    this.#server = createServer((req, res) => void this.#handle(req, res).catch((error: unknown) => this.#send(res, 500, { error: { type: "api_error", code: "internal_error", detail: String(error) } })));
    await new Promise<void>((resolve) => this.#server!.listen(0, host, resolve));
    this.url = `http://${host}:${(this.#server.address() as AddressInfo).port}`;
    return this.url;
  }

  async close(): Promise<void> {
    if (!this.#server) return;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
  }

  #send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  #error(res: ServerResponse, status: number, code: string, detail: string): void {
    this.#send(res, status, { error: { type: status >= 500 ? "api_error" : "request_error", code, detail, documentation_url: `https://developer.paddle.com/errors/shared/${code}` }, meta: { request_id: randomBytes(8).toString("hex") } });
  }

  #ok(res: ServerResponse, data: unknown, extra: Record<string, unknown> = {}): void {
    this.#send(res, 200, { data, meta: { request_id: randomBytes(8).toString("hex"), ...extra } });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    const url = new URL(req.url ?? "/", "http://paddle");
    const method = req.method ?? "GET";
    this.requests.push({ method, path: `${url.pathname}${url.search}`, body, headers: req.headers });
    if (req.headers.authorization !== `Bearer ${this.options.apiKey}`) return this.#error(res, 403, "forbidden", "You aren't permitted to perform this request.");
    if (req.headers["paddle-version"] !== "1") return this.#error(res, 400, "invalid_version", "Paddle-Version must be 1");
    const hold = this.holds.find((h) => h.match.test(`${method} ${url.pathname}`));
    if (hold) await hold.until;
    const failure = this.failures.findIndex((f) => f.match.test(`${method} ${url.pathname}`));
    if (failure >= 0) {
      const [f] = this.failures.splice(failure, 1);
      return this.#send(res, f!.status, { error: f!.error, meta: { request_id: "req_fake_failure" } });
    }
    let m: RegExpExecArray | null;
    if (method === "POST" && url.pathname === "/transactions") return this.#createTransaction(res, body ?? {});
    if (method === "GET" && url.pathname === "/transactions") {
      const subscription = url.searchParams.get("subscription_id");
      const statuses = new Set((url.searchParams.get("status") ?? "").split(",").filter(Boolean));
      // As Paddle: order_by is `field[ASC|DESC]` (id ascending by default), and `after` is the last id of the page before.
      const [, field, dir] = /^(id|created_at|updated_at|billed_at)\[(ASC|DESC)\]$/.exec(url.searchParams.get("order_by") ?? "id[ASC]") ?? [];
      if (!field) return this.#error(res, 400, "bad_request", "order_by is not one Paddle takes");
      const key = (t: Transaction) => String((field === "billed_at" ? (t.billed_at ?? t.created_at) : t[field as "id" | "created_at" | "updated_at"]) ?? "");
      // Stable: those made at the same moment stay in the order they were made.
      const items = [...this.transactions.values()].filter((t) => (!subscription || t.subscription_id === subscription) && (!statuses.size || statuses.has(t.status))).sort((a, b) => key(a).localeCompare(key(b)) * (dir === "DESC" ? -1 : 1));
      const perPage = Math.min(200, Number(url.searchParams.get("per_page") ?? 50));
      const after = url.searchParams.get("after");
      const from = after ? items.findIndex((t) => t.id === after) + 1 : 0;
      if (after && from === 0) return this.#error(res, 400, "bad_request", "after is not an id in this list");
      return this.#ok(res, items.slice(from, from + perPage), { pagination: { per_page: perPage, has_more: from + perPage < items.length, estimated_total: items.length } });
    }
    if ((m = /^\/transactions\/(txn_[a-z0-9]+)(\/invoice)?$/.exec(url.pathname)) && method === "GET") {
      const txn = this.transactions.get(m[1]!);
      if (!txn) return this.#error(res, 404, "entity_not_found", `Entity ${m[1]} not found`);
      if (m[2]) return this.#ok(res, { url: `${this.url}/invoices/${txn.id}.pdf?token=${randomBytes(8).toString("hex")}` });
      return this.#ok(res, txn);
    }
    if ((m = /^\/transactions\/(txn_[a-z0-9]+)$/.exec(url.pathname)) && method === "PATCH") {
      const txn = this.transactions.get(m[1]!);
      if (!txn) return this.#error(res, 404, "entity_not_found", `Entity ${m[1]} not found`);
      if (body?.status === "canceled") {
        // Paddle cancels only draft and ready transactions.
        if (txn.status !== "draft" && txn.status !== "ready") return this.#error(res, 400, "transaction_immutable", `transaction is ${txn.status}`);
        Object.assign(txn, { status: "canceled", checkout: null, updated_at: this.#now() });
        this.#after(() => this.emit("transaction.canceled", txn));
      }
      return this.#ok(res, txn);
    }
    if ((m = /^\/subscriptions\/(sub_[a-z0-9]+)\/cancel$/.exec(url.pathname)) && method === "POST") {
      const sub = this.subscriptions.get(m[1]!);
      if (!sub) return this.#error(res, 404, "entity_not_found", `Entity ${m[1]} not found`);
      if (sub.status === "canceled") return this.#error(res, 400, "subscription_locked_canceled", "the subscription is canceled");
      if (body?.effective_from !== "immediately") return this.#error(res, 400, "bad_request", "only effective_from immediately is faked");
      this.#after(() => this.cancel(sub.id));
      return this.#ok(res, { ...sub, status: "canceled" });
    }
    if (method === "GET" && url.pathname === "/adjustments") {
      const transactions = new Set((url.searchParams.get("transaction_id") ?? "").split(",").filter(Boolean));
      const action = url.searchParams.get("action");
      const items = this.adjustments.filter((a) => (!transactions.size || transactions.has(a.transaction_id)) && (!action || a.action === action));
      return this.#ok(res, items, { pagination: { per_page: 50, has_more: false, estimated_total: items.length } });
    }
    if (method === "POST" && url.pathname === "/adjustments") {
      // A refund of a whole transaction (`type: full`); Paddle approves it on its own, and sends adjustment.created.
      const txn = this.transactions.get(String(body?.transaction_id ?? ""));
      if (!txn) return this.#error(res, 404, "entity_not_found", `Entity ${String(body?.transaction_id)} not found`);
      if (body?.action !== "refund" || body?.type !== "full" || typeof body?.reason !== "string" || !body.reason) return this.#error(res, 400, "bad_request", "only a full refund with a reason is faked");
      // As Paddle: only a completed transaction is refunded, and one with a refund pending or approved is not again.
      if (txn.status !== "completed") return this.#error(res, 400, "adjustment_transaction_invalid_status_for_refund", `transaction is ${txn.status}`);
      if (this.adjustments.some((a) => a.transaction_id === txn.id && a.status !== "rejected")) return this.#error(res, 400, "adjustment_transaction_full_refund_already_exists", "transaction is refunded already");
      const adjustment = { id: id("adj"), action: "refund", type: "full", transaction_id: txn.id, subscription_id: txn.subscription_id, customer_id: txn.customer_id, reason: body.reason, status: "pending_approval", totals: { total: txn.details.totals.grand_total }, created_at: this.#now() };
      this.adjustments.push(adjustment);
      this.#after(() => this.emit("adjustment.created", adjustment));
      return this.#send(res, 201, { data: adjustment, meta: { request_id: randomBytes(8).toString("hex") } });
    }
    if ((m = /^\/customers\/(ctm_[a-z0-9]+)\/portal-sessions$/.exec(url.pathname)) && method === "POST") {
      const customer = this.customers.get(m[1]!);
      if (!customer) return this.#error(res, 404, "entity_not_found", `Entity ${m[1]} not found`);
      const ids = ((body?.subscription_ids as string[] | undefined) ?? []).filter((each) => this.subscriptions.get(each)?.customer_id === customer.id);
      const token = randomBytes(8).toString("hex");
      return this.#send(res, 201, {
        data: {
          id: id("cpls"),
          customer_id: customer.id,
          urls: {
            general: { overview: `https://customer-portal.paddle.test/cpl_fake?action=overview&token=${token}` },
            subscriptions: ids.map((sub) => ({ id: sub, cancel_subscription: `https://customer-portal.paddle.test/cpl_fake?action=cancel&subscription_id=${sub}&token=${token}`, update_subscription_payment_method: `https://customer-portal.paddle.test/cpl_fake?action=update&subscription_id=${sub}&token=${token}` })),
          },
          created_at: this.#now(),
        },
        meta: { request_id: randomBytes(8).toString("hex") },
      });
    }
    if (method === "GET" && url.pathname === "/subscriptions") {
      const all = [...this.subscriptions.values()].sort((a, b) => a.id.localeCompare(b.id));
      const after = url.searchParams.get("after");
      const perPage = Math.min(200, Number(url.searchParams.get("per_page") ?? 50));
      const from = after ? all.findIndex((s) => s.id > after) : 0;
      const page = from < 0 ? [] : all.slice(from, from + perPage);
      return this.#ok(res, page, { pagination: { per_page: perPage, has_more: from >= 0 && from + perPage < all.length, estimated_total: all.length } });
    }
    if ((m = /^\/subscriptions\/(sub_[a-z0-9]+)$/.exec(url.pathname))) {
      const sub = this.subscriptions.get(m[1]!);
      if (!sub) return this.#error(res, 404, "entity_not_found", `Entity ${m[1]} not found`);
      if (method === "GET") return this.#ok(res, sub);
      if (method === "PATCH") {
        if (sub.status === "canceled") return this.#error(res, 400, "subscription_locked_canceled", "the subscription is canceled");
        const items = body?.items as { price_id: string; quantity: number }[] | undefined;
        if (!items?.length || body?.proration_billing_mode === undefined) return this.#error(res, 400, "bad_request", "items and proration_billing_mode are required");
        for (const item of items) if (!this.options.prices[item.price_id]) return this.#error(res, 400, "price_not_found", `price ${item.price_id} not found`);
        sub.items = items.map((item) => this.#item(item.price_id, item.quantity));
        sub.updated_at = this.#now();
        await this.emit("subscription.updated", sub);
        return this.#ok(res, sub);
      }
    }
    return this.#error(res, 404, "not_found", `no route ${method} ${url.pathname}`);
  }

  #item(priceId: string, quantity: number): Item {
    const price = this.options.prices[priceId]!;
    return { price: { id: priceId, billing_cycle: { interval: price.interval, frequency: 1 } }, quantity, status: "active" };
  }

  #totals(items: { price_id: string; quantity: number }[]) {
    const subtotal = items.reduce((sum, item) => sum + (this.options.prices[item.price_id]?.unitCents ?? 0) * item.quantity, 0);
    const tax = Math.round(subtotal * 0.2);
    return { subtotal: String(subtotal), tax: String(tax), total: String(subtotal + tax), grand_total: String(subtotal + tax) };
  }

  #createTransaction(res: ServerResponse, body: Record<string, unknown>): void {
    const items = body.items as { price_id: string; quantity: number }[] | undefined;
    if (!items?.length) return this.#error(res, 400, "bad_request", "items is required");
    for (const item of items) {
      if (!this.options.prices[item.price_id]) return this.#error(res, 400, "price_not_found", `price ${item.price_id} not found`);
      if (!Number.isInteger(item.quantity) || item.quantity < 1) return this.#error(res, 400, "bad_request", "quantity must be at least 1");
    }
    const customer = typeof body.customer_id === "string" ? body.customer_id : null;
    if (customer && !this.customers.has(customer)) return this.#error(res, 404, "entity_not_found", `Entity ${customer} not found`);
    const txnId = id("txn");
    const now = this.#now();
    const txn: Transaction = {
      id: txnId,
      status: "ready",
      customer_id: customer,
      address_id: null,
      subscription_id: null,
      custom_data: (body.custom_data as Record<string, unknown> | undefined) ?? null,
      currency_code: "USD",
      collection_mode: String(body.collection_mode ?? "automatic"),
      created_at: now,
      updated_at: now,
      billed_at: null,
      items,
      details: { totals: this.#totals(items) },
      checkout: { url: `https://checkout.paddle.test/pay?_ptxn=${txnId}` },
      payments: [],
    };
    this.transactions.set(txnId, txn);
    this.#send(res, 201, { data: txn, meta: { request_id: randomBytes(8).toString("hex") } });
  }

  /**
   * Paddle answers an API call and sends its webhooks afterwards, on their own: never while the caller waits (a
   * caller holding a database transaction would otherwise wait for its own webhook). `settled` waits for them.
   */
  #after(fn: () => Promise<unknown>): void {
    const done = new Promise((resolve) => setImmediate(resolve)).then(fn).finally(() => this.#later.delete(done));
    this.#later.add(done);
  }

  /** Every webhook an API call has still to send, sent. */
  async settled(): Promise<void> {
    while (this.#later.size) await Promise.all([...this.#later]);
  }

  /** Make an event and, unless `deliver` is off, send it signed to the webhook URL. */
  async emit(type: string, data: object): Promise<FakeEvent> {
    const event: FakeEvent = { event_id: id("evt"), event_type: type, occurred_at: this.#now(), notification_id: id("ntf"), data: structuredClone(data) as Record<string, unknown> };
    this.events.push(event);
    if (this.deliver) await this.send(event);
    return event;
  }

  /** Send one event (again: a replay, or out of order), signed now, or at `ts`; or with a signature of the caller's. */
  async send(event: FakeEvent, options: { ts?: number; signature?: string; secret?: string } = {}): Promise<{ status: number; body: string }> {
    if (!this.options.webhookUrl) return { status: 0, body: "" };
    const body = JSON.stringify(event);
    const ts = options.ts ?? Math.floor((this.options.now ?? Date.now)() / 1000);
    const response = await fetch(this.options.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "paddle-signature": options.signature ?? paddleSignature(options.secret ?? this.options.webhookSecret, body, ts) },
      body,
    });
    const answer = { status: response.status, body: await response.text() };
    this.deliveries.push({ eventId: event.event_id, ...answer });
    return answer;
  }

  /** The checkout link's transaction, from its URL. */
  transactionOf(checkoutUrl: string): Transaction {
    const txnId = new URL(checkoutUrl).searchParams.get("_ptxn") ?? "";
    const txn = this.transactions.get(txnId);
    if (!txn) throw new Error(`no transaction ${txnId}`);
    return txn;
  }

  /**
   * The buyer pays at the checkout link: a customer (unless the checkout had one), a subscription carrying the
   * checkout's custom data, the transaction completed; and the webhooks Paddle sends for it.
   */
  async completeCheckout(checkoutUrl: string, buyer: Buyer = DEFAULT_BUYER): Promise<Subscription> {
    const txn = this.transactionOf(checkoutUrl);
    if (txn.status !== "ready") throw new Error(`transaction ${txn.id} is ${txn.status}: it cannot be paid`);
    const now = this.#now();
    let customer = txn.customer_id ? this.customers.get(txn.customer_id) : undefined;
    if (!customer) {
      customer = { id: id("ctm"), email: buyer.email, name: buyer.name, status: "active", created_at: now, updated_at: now };
      this.customers.set(customer.id, customer);
      await this.emit("customer.created", customer);
    }
    const first = this.options.prices[txn.items[0]!.price_id]!;
    const end = new Date(Date.parse(now));
    if (first.interval === "year") end.setUTCFullYear(end.getUTCFullYear() + 1);
    else end.setUTCMonth(end.getUTCMonth() + 1);
    const addressId = id("add");
    await this.emit("address.created", { id: addressId, customer_id: customer.id, ...buyer.address, status: "active" });
    const sub: Subscription = {
      id: id("sub"),
      status: "active",
      customer_id: customer.id,
      address_id: addressId,
      currency_code: "USD",
      custom_data: txn.custom_data,
      created_at: now,
      updated_at: now,
      started_at: now,
      canceled_at: null,
      billing_cycle: { interval: first.interval, frequency: 1 },
      current_billing_period: { starts_at: now, ends_at: end.toISOString() },
      scheduled_change: null,
      items: txn.items.map((item) => this.#item(item.price_id, item.quantity)),
    };
    this.subscriptions.set(sub.id, sub);
    Object.assign(txn, { status: "completed", customer_id: customer.id, address_id: addressId, subscription_id: sub.id, billed_at: now, updated_at: now, payments: [this.#payment("captured", buyer)] });
    // Paddle's subscription.created names the transaction that created the subscription (the checkout's).
    await this.emit("subscription.created", { ...sub, transaction_id: txn.id });
    await this.emit("transaction.completed", txn);
    return sub;
  }

  #payment(status: string, buyer: Buyer) {
    return { status, method_details: { type: "card", card: { type: "visa", last4: "4242", expiry_month: 12, expiry_year: 2030, cardholder_name: buyer.cardholder } } };
  }

  #renewal(sub: Subscription, status: Transaction["status"], buyer: Buyer): Transaction {
    const now = this.#now();
    const items = sub.items.map((item) => ({ price_id: item.price.id, quantity: item.quantity }));
    const txn: Transaction = {
      id: id("txn"),
      status,
      customer_id: sub.customer_id,
      address_id: sub.address_id,
      subscription_id: sub.id,
      custom_data: sub.custom_data,
      currency_code: "USD",
      collection_mode: "automatic",
      created_at: now,
      updated_at: now,
      billed_at: now,
      items,
      details: { totals: this.#totals(items) },
      checkout: null,
      payments: [this.#payment(status === "past_due" ? "error" : "captured", buyer)],
    };
    this.transactions.set(txn.id, txn);
    return txn;
  }

  /** A renewal's payment fails: the subscription is past due. */
  async failPayment(subId: string, buyer: Buyer = DEFAULT_BUYER): Promise<void> {
    const sub = this.subscriptions.get(subId)!;
    const txn = this.#renewal(sub, "past_due", buyer);
    sub.status = "past_due";
    sub.updated_at = this.#now();
    await this.emit("transaction.payment_failed", txn);
    await this.emit("subscription.past_due", sub);
  }

  /** A payment goes through (a retry, or a new card in the portal): active again. */
  async recoverPayment(subId: string, buyer: Buyer = DEFAULT_BUYER): Promise<void> {
    const sub = this.subscriptions.get(subId)!;
    const txn = this.#renewal(sub, "completed", buyer);
    sub.status = "active";
    sub.updated_at = this.#now();
    await this.emit("transaction.completed", txn);
    await this.emit("subscription.updated", sub);
  }

  /** Canceled in the portal: at the end of the period (`scheduled`), or now. */
  async cancel(subId: string, options: { scheduled?: boolean } = {}): Promise<void> {
    const sub = this.subscriptions.get(subId)!;
    const now = this.#now();
    sub.updated_at = now;
    if (options.scheduled) {
      sub.scheduled_change = { action: "cancel", effective_at: sub.current_billing_period?.ends_at ?? now, resume_at: null };
      await this.emit("subscription.updated", sub);
      return;
    }
    sub.status = "canceled";
    sub.canceled_at = now;
    sub.scheduled_change = null;
    sub.current_billing_period = null;
    await this.emit("subscription.canceled", sub);
  }

  /** Paused (Paddle pauses billing; the subscription stays, with no access while paused). */
  async pause(subId: string): Promise<void> {
    const sub = this.subscriptions.get(subId)!;
    Object.assign(sub, { status: "paused", scheduled_change: null, updated_at: this.#now() });
    await this.emit("subscription.paused", sub);
  }

  /** Paddle approves or rejects a refund asked for (its approval step), and sends adjustment.updated. */
  async settleRefund(adjustmentId: string, status: "approved" | "rejected"): Promise<void> {
    const adjustment = this.adjustments.find((a) => a.id === adjustmentId);
    if (!adjustment) throw new Error(`no adjustment ${adjustmentId}`);
    Object.assign(adjustment, { status, updated_at: this.#now() });
    await this.emit("adjustment.updated", adjustment);
  }

  /** A customer's details change in Paddle: an event Hangar receives and has no use for. */
  async updateCustomer(customerId: string, buyer: Partial<Buyer>): Promise<void> {
    const customer = this.customers.get(customerId)!;
    Object.assign(customer, { ...(buyer.email ? { email: buyer.email } : {}), ...(buyer.name ? { name: buyer.name } : {}), updated_at: this.#now() });
    await this.emit("customer.updated", customer);
  }
}
