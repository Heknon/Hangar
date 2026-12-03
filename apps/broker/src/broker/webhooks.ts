import { createHmac, randomBytes } from "node:crypto";
import {
  HangarError,
  WEBHOOK_TEST_EVENT,
  WebhookRequest,
  WebhookUpdate,
  type Webhook,
  type WebhookCreated,
  type WebhookDelivery,
  type WebhookEventType,
  type WebhookPayload,
} from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { addPersonal, addSecrets, type Logger } from "@hangar/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { orgOwner, orgSlugOf, type Orgs } from "./orgs.ts";
import { allowList, checkedRequest, OutboundRefused } from "./outbound.ts";
import type { Store, WebhookDeliveryRow, WebhookRow } from "./store.ts";

/** What a webhook's signing secret starts with, so it is recognisable wherever it is pasted. */
export const WEBHOOK_SECRET_PREFIX = "whsec_";

/**
 * The signature header's value for `body` sent at `timestamp` (unix seconds): `t=<timestamp>,v1=<hex HMAC-SHA256 of
 * "<timestamp>.<body>" keyed by the secret>`. Receivers recompute it, compare in constant time, and refuse a
 * timestamp older than WEBHOOK_TOLERANCE_SECONDS (a replayed delivery).
 */
export function webhookSignature(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * The wait before attempt `n + 1` after `n` failed ones: 30 s doubling to at most 6 h. MAX_ATTEMPTS of them span
 * a little over a day (next.md section 12: retried with exponential backoff for 24 h).
 */
export const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 6 * 3600_000);
export const MAX_ATTEMPTS = 14;
/** Finished deliveries are kept this long in the log. */
const KEEP_DELIVERIES_MS = 30 * 24 * 3600_000;
/** The deliveries a webhook's log shows. */
const LOG_LIMIT = 100;

type Outcome = { statusCode?: number; error?: "refused" | "no-answer" | "timeout" | "status"; durationMs: number };

/**
 * Webhooks (next.md section 12): a user's or an org's, each with a URL, an event filter and a secret. Events are
 * written as one delivery row per webhook that asked for them, and a background job (`webhooks`) sends those due,
 * signed, through the outbound guard (public addresses only, unless broker.yaml allows a range, dialled at the address
 * checked), retrying with backoff for a day. The log of deliveries is its managers' to read; nothing of a URL, a
 * payload or a secret goes into telemetry (the URL is personal data: the person chose it).
 */
export class Webhooks {
  readonly #o: { store: Store; audited: Audited; orgs: Orgs; now: () => number; logger: Logger; allowPrivate: ReturnType<typeof allowList>; timeoutMs: number; onAttempt: (result: string, reason: string) => void };
  /** A delivery pass this process is running, so an event's own pass and the job's never overlap here. */
  #running: Promise<Record<string, number>> | undefined;
  #again = false;

  constructor(options: { store: Store; audited: Audited; orgs: Orgs; now: () => number; logger: Logger; allowPrivate?: readonly string[]; timeoutMs?: number; onAttempt?: (result: string, reason: string) => void }) {
    this.#o = { ...options, allowPrivate: allowList(options.allowPrivate ?? []), timeoutMs: options.timeoutMs ?? 10_000, onAttempt: options.onAttempt ?? (() => undefined) };
  }

  async create(user: Principal, body: unknown): Promise<WebhookCreated> {
    const request = parseOrThrow(WebhookRequest, body, "webhook");
    addPersonal(personal(request.url));
    let owner: string | undefined;
    return this.#o.audited(user.id, "webhooks.create", async () => {
      if (request.org !== undefined) await this.#o.orgs.require(user, request.org, "admin");
      owner = request.org !== undefined ? orgOwner(request.org) : user.id;
      const secret = newSecret();
      const row = await this.#o.store.insertWebhook(
        { id: `wh-${randomBytes(6).toString("hex")}`, owner, url: request.url, events: unique(request.events), description: request.description, enabled: request.enabled, createdBy: user.id },
        secret,
      );
      return { ...view(row), secret };
    }, () => owner);
  }

  /** The caller's own webhooks and those of the orgs they administer. */
  async list(user: Principal): Promise<Webhook[]> {
    const admin = [...(await this.#o.orgs.memberships(user.id))].filter(([, role]) => role === "owner" || role === "admin").map(([slug]) => orgOwner(slug));
    const rows = await this.#o.store.webhooksOf([user.id, ...admin]);
    const last = await this.#o.store.lastDeliveries(rows.map((row) => row.id));
    rows.forEach((row) => addPersonal(personal(row.url)));
    return rows.map((row) => view(row, last.get(row.id)));
  }

  async get(user: Principal, id: string): Promise<Webhook> {
    const row = await this.#manage(user, id);
    return view(row, (await this.#o.store.lastDeliveries([row.id])).get(row.id));
  }

  async update(user: Principal, id: string, body: unknown): Promise<Webhook> {
    const change = parseOrThrow(WebhookUpdate, body, "webhook");
    if (change.url) addPersonal(personal(change.url));
    let owner: string | undefined;
    return this.#o.audited(user.id, `webhooks.update:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      const updated = await this.#o.store.updateWebhook(row.id, { ...change, ...(change.events ? { events: unique(change.events) } : {}) });
      if (!updated) throw new HangarError("not_found", `no webhook ${id}`);
      return view(updated, (await this.#o.store.lastDeliveries([row.id])).get(row.id));
    }, () => owner);
  }

  async delete(user: Principal, id: string): Promise<void> {
    let owner: string | undefined;
    await this.#o.audited(user.id, `webhooks.delete:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      await this.#o.store.deleteWebhook(row.id);
    }, () => owner);
  }

  /** A new signing secret, shown once; the old one stops signing at once. */
  async rotate(user: Principal, id: string): Promise<WebhookCreated> {
    let owner: string | undefined;
    return this.#o.audited(user.id, `webhooks.rotate:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      const secret = newSecret();
      await this.#o.store.setWebhookSecret(row.id, secret);
      return { ...view(row, (await this.#o.store.lastDeliveries([row.id])).get(row.id)), secret };
    }, () => owner);
  }

  /** Sends a `webhook.test` event now, whatever the filter (and even while paused), and answers with how it went. */
  async test(user: Principal, id: string): Promise<WebhookDelivery> {
    const row = await this.#manage(user, id);
    const at = new Date(this.#o.now()).toISOString();
    const eventId = newEventId();
    const payload: WebhookPayload = { id: eventId, type: WEBHOOK_TEST_EVENT, createdAt: at, ...ownerFields(row.owner), data: { webhook: row.id, message: "A test delivery from Hangar" } };
    const delivery = { id: newDeliveryId(), webhookId: row.id, eventId, type: WEBHOOK_TEST_EVENT, payload: JSON.stringify(payload) };
    await this.#o.store.insertDeliveries([delivery], at);
    const [taken] = await this.#o.store.takeDueDeliveries(at, 1, this.#holdMs, delivery.id);
    if (taken) await this.#attempt(taken);
    return deliveryView((await this.#o.store.getDelivery(row.id, delivery.id))!);
  }

  /** The webhook's newest deliveries, newest first. */
  async deliveries(user: Principal, id: string): Promise<WebhookDelivery[]> {
    const row = await this.#manage(user, id);
    return (await this.#o.store.deliveriesOf(row.id, LOG_LIMIT)).map(deliveryView);
  }

  /** Tries a delivery that failed (or is waiting for its next attempt) again now, with a fresh day of retries. */
  async redeliver(user: Principal, id: string, deliveryId: string): Promise<WebhookDelivery> {
    const row = await this.#manage(user, id);
    const now = new Date(this.#o.now()).toISOString();
    if (!(await this.#o.store.redeliver(row.id, deliveryId, now))) {
      const found = await this.#o.store.getDelivery(row.id, deliveryId);
      if (!found) throw new HangarError("not_found", `no delivery ${deliveryId} of webhook ${id}`);
      throw new HangarError("conflict", `delivery ${deliveryId} was delivered already; send a test with POST /v1/webhooks/${id}:test`);
    }
    const [taken] = await this.#o.store.takeDueDeliveries(now, 1, this.#holdMs, deliveryId);
    if (taken) await this.#attempt(taken);
    return deliveryView((await this.#o.store.getDelivery(row.id, deliveryId))!);
  }

  /**
   * An event for `owner` (a user id or `org:<slug>`): a delivery for each of their enabled webhooks that asked for
   * `type`, sent soon after. Never throws: an event that cannot be written is logged and the action it reports
   * stands.
   */
  async emit(owner: string, type: WebhookEventType, data: Record<string, unknown>): Promise<void> {
    try {
      const hooks = await this.#o.store.webhooksFor(owner, type);
      if (!hooks.length) return;
      const at = new Date(this.#o.now()).toISOString();
      const eventId = newEventId();
      const payload = JSON.stringify({ id: eventId, type, createdAt: at, ...ownerFields(owner), data } satisfies WebhookPayload);
      await this.#o.store.insertDeliveries(hooks.map((hook) => ({ id: newDeliveryId(), webhookId: hook.id, eventId, type, payload })), at);
      this.#soon();
    } catch (error) {
      this.#o.logger.warn("A webhook event could not be written", { type, error });
    }
  }

  /**
   * Sends up to `batch` deliveries that are due, oldest first: the `webhooks` background job, and a pass soon after
   * each event. Old finished deliveries are forgotten here too.
   */
  async deliverDue(batch: number): Promise<Record<string, number>> {
    if (this.#running) {
      // One pass at a time here; the one running picks up what is due once more when it is done.
      this.#again = true;
      return this.#running;
    }
    this.#running = (async () => {
      const counts: Record<string, number> = { delivered: 0, retrying: 0, failed: 0 };
      do {
        this.#again = false;
        const now = new Date(this.#o.now()).toISOString();
        const due = await this.#o.store.takeDueDeliveries(now, batch, this.#holdMs);
        // One at a time per webhook (in order); webhooks side by side.
        const byHook = new Map<string, WebhookDeliveryRow[]>();
        for (const row of due) byHook.set(row.webhookId, [...(byHook.get(row.webhookId) ?? []), row]);
        await Promise.all([...byHook.values()].map(async (rows) => {
          for (const row of rows) counts[await this.#attempt(row)]!++;
        }));
      } while (this.#again);
      counts.pruned = await this.#o.store.pruneDeliveries(new Date(this.#o.now() - KEEP_DELIVERIES_MS).toISOString());
      return counts;
    })().finally(() => (this.#running = undefined));
    return this.#running;
  }

  /** How long a taken delivery is held from other passes: longer than one attempt can take. */
  get #holdMs(): number {
    return this.#o.timeoutMs * 3;
  }

  #soon(): void {
    setTimeout(() => void this.deliverDue(100).catch((error: unknown) => this.#o.logger.warn("A webhook delivery pass failed; the background job tries again", { error })), 0).unref?.();
  }

  /** One attempt at one delivery, recorded; what came of it, for the pass's counts. */
  async #attempt(row: WebhookDeliveryRow): Promise<"delivered" | "retrying" | "failed"> {
    const hook = await this.#o.store.getWebhook(row.webhookId);
    const secret = hook && (await this.#o.store.webhookSecret(hook.id));
    if (!hook || secret === undefined) return "failed";
    addSecrets([secret]);
    addPersonal(personal(hook.url));
    const outcome = await this.#post(hook, secret, row);
    const attempts = row.attempts + 1;
    const ok = outcome.statusCode !== undefined && outcome.statusCode >= 200 && outcome.statusCode < 300;
    const result = ok ? "delivered" : attempts >= MAX_ATTEMPTS || row.type === WEBHOOK_TEST_EVENT ? "failed" : "retrying";
    const now = this.#o.now();
    await this.#o.store.recordAttempt(row.id, {
      state: result === "retrying" ? "pending" : result,
      at: new Date(now).toISOString(),
      nextAt: result === "retrying" ? new Date(now + backoffMs(attempts)).toISOString() : undefined,
      statusCode: outcome.statusCode,
      error: ok ? undefined : outcome.error,
      durationMs: outcome.durationMs,
    });
    this.#o.onAttempt(result, ok ? "ok" : (outcome.error ?? "status"));
    if (!ok) this.#o.logger.info("A webhook delivery failed", { webhook_id: hook.id, delivery_id: row.id, attempt: attempts, reason: outcome.error ?? "status", ...(outcome.statusCode ? { status_code: outcome.statusCode } : {}), result });
    return result;
  }

  async #post(hook: WebhookRow, secret: string, row: WebhookDeliveryRow): Promise<Outcome> {
    const started = performance.now();
    const timestamp = Math.floor(this.#o.now() / 1000);
    try {
      const response = await checkedRequest(new URL(hook.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Hangar-Webhooks/1",
          "x-hangar-event": row.type,
          "x-hangar-delivery": row.id,
          "x-hangar-webhook": hook.id,
          "x-hangar-signature": webhookSignature(secret, timestamp, row.payload),
          "content-length": String(Buffer.byteLength(row.payload)),
        },
        body: row.payload,
        allow: this.#o.allowPrivate,
        timeoutMs: this.#o.timeoutMs,
        maxBytes: 16 * 1024,
      });
      return { statusCode: response.status, ...(response.status >= 200 && response.status < 300 ? {} : { error: "status" as const }), durationMs: Math.round(performance.now() - started) };
    } catch (cause) {
      const error = cause instanceof OutboundRefused ? (/in time/.test(cause.message) ? "timeout" : /too large/.test(cause.message) ? "status" : "refused") : "no-answer";
      return { error, durationMs: Math.round(performance.now() - started) };
    }
  }

  /** A webhook its caller manages: their own, or an org's they are an admin or owner of; anyone else reads it as not there. */
  async #manage(user: Principal, id: string): Promise<WebhookRow> {
    const row = await this.#o.store.getWebhook(id);
    const slug = row && orgSlugOf(row.owner);
    if (row && row.owner === user.id) return (addPersonal(personal(row.url)), row);
    if (row && slug !== undefined && (await this.#o.orgs.memberships(user.id)).has(slug)) {
      await this.#o.orgs.require(user, slug, "admin");
      addPersonal(personal(row.url));
      return row;
    }
    throw new HangarError("not_found", `no webhook ${id}`);
  }
}

const newSecret = () => {
  const secret = `${WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
  addSecrets([secret]);
  return secret;
};
const newEventId = () => `evt-${randomBytes(8).toString("hex")}`;
const newDeliveryId = () => `whd-${randomBytes(8).toString("hex")}`;
const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** A webhook URL as personal data: whole, and its host, path and query apart (each the person's choice). */
function personal(url: string): string[] {
  try {
    const parsed = new URL(url);
    return [url, parsed.host, parsed.hostname, parsed.pathname.length > 1 ? parsed.pathname : "", parsed.search.slice(1), ...parsed.pathname.split("/").filter((part) => part.length >= 3)].filter(Boolean);
  } catch {
    return [url];
  }
}

function ownerFields(owner: string): { owner: string; org?: string } {
  const slug = orgSlugOf(owner);
  return slug === undefined ? { owner } : { owner: slug, org: slug };
}

function view(row: WebhookRow, last?: WebhookDeliveryRow): Webhook {
  return {
    id: row.id,
    ...ownerFields(row.owner),
    url: row.url,
    events: row.events as WebhookEventType[],
    ...(row.description ? { description: row.description } : {}),
    enabled: row.enabled,
    createdAt: row.createdAt,
    ...(last ? { lastDelivery: { at: last.lastAt ?? last.createdAt, state: last.state, ...(last.statusCode !== undefined ? { statusCode: last.statusCode } : {}) } } : {}),
  };
}

function deliveryView(row: WebhookDeliveryRow): WebhookDelivery {
  return {
    id: row.id,
    eventId: row.eventId,
    type: row.type,
    state: row.state,
    attempts: row.attempts,
    createdAt: row.createdAt,
    ...(row.lastAt ? { lastAttemptAt: row.lastAt } : {}),
    ...(row.state === "pending" && row.nextAt ? { nextAttemptAt: row.nextAt } : {}),
    ...(row.statusCode !== undefined ? { statusCode: row.statusCode } : {}),
    ...(row.error ? { error: row.error as NonNullable<WebhookDelivery["error"]> } : {}),
    ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
  };
}
