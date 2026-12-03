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
  type WebhookPauseReason,
  type WebhookPayload,
} from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import { addPersonal, addSecrets, type Logger } from "@hangar/telemetry";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import { orgOwner, orgSlugOf, type Orgs } from "./orgs.ts";
import { EnvRateLimiter } from "./forges.ts";
import { allowList, checkedRequest, OutboundRefused } from "./outbound.ts";
import type { Store, WebhookDeliveryRow, WebhookRow } from "./store.ts";

/** What a webhook's signing secret starts with, so it is recognisable wherever it is pasted. */
export const WEBHOOK_SECRET_PREFIX = "whsec_";

/**
 * The signature header's value for `body` sent at `timestamp` (unix seconds): `t=<timestamp>,v1=<hex HMAC-SHA256 of
 * "<timestamp>.<body>" keyed by the secret>`, one `v1=` per secret (the new one first, after a rotation, then the
 * one it replaced while it still signs). Receivers recompute it, accept a match with any `v1=` in constant time,
 * and refuse a timestamp older than WEBHOOK_TOLERANCE_SECONDS (a replayed delivery).
 */
export function webhookSignature(secrets: string | readonly string[], timestamp: number, body: string): string {
  const signatures = (typeof secrets === "string" ? [secrets] : secrets).map((secret) => `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`);
  return [`t=${timestamp}`, ...signatures].join(",");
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

/** How many deliveries one broker sends at once, to as many webhooks. */
export const DELIVERY_CONCURRENCY = 16;

type Outcome ={ statusCode?: number; error?: "refused" | "no-answer" | "timeout" | "status"; durationMs: number };

/**
 * Webhooks (next.md section 12): a user's or an org's, each with a URL, an event filter and a secret. Events are
 * written as one delivery row per webhook that asked for them, and a background job (`webhooks`) sends those due,
 * signed, through the outbound guard (public addresses only, unless broker.yaml allows a range, dialled at the address
 * checked), retrying with backoff for a day. The log of deliveries is its managers' to read; nothing of a URL, a
 * payload or a secret goes into telemetry (the URL is personal data: the person chose it).
 */
export class Webhooks {
  readonly #o: {
    store: Store;
    audited: Audited;
    orgs: Orgs;
    now: () => number;
    logger: Logger;
    allowPrivate: ReturnType<typeof allowList>;
    timeoutMs: number;
    concurrency: number;
    maxPerOwner: number;
    rotationOverlapMs: number;
    disableAfterFailedEvents: number;
    onAttempt: (result: string, reason: string) => void;
  };
  /** The webhooks this process is sending a delivery to now: one at a time each, so a webhook gets its events in order. */
  readonly #sending = new Set<string>();
  /** Taking due deliveries, one pass at a time here, so two passes never take two deliveries of one webhook. */
  #taking: Promise<unknown> = Promise.resolve();
  /** Deliveries someone asked for (tests and redeliveries) per owner per minute, counted in this process. */
  readonly #asked: EnvRateLimiter;

  constructor(options: {
    store: Store;
    audited: Audited;
    orgs: Orgs;
    now: () => number;
    logger: Logger;
    allowPrivate?: readonly string[];
    timeoutMs?: number;
    concurrency?: number;
    maxPerOwner?: number;
    testsPerMinute?: number;
    /** How long a rotated-out secret still signs, beside the new one (default 24 h). */
    rotationOverlapMs?: number;
    /** Pause a webhook once this many events in a row failed every attempt (default 3; 0: never). */
    disableAfterFailedEvents?: number;
    onAttempt?: (result: string, reason: string) => void;
  }) {
    this.#o = {
      ...options,
      allowPrivate: allowList(options.allowPrivate ?? []),
      timeoutMs: options.timeoutMs ?? 10_000,
      concurrency: options.concurrency ?? DELIVERY_CONCURRENCY,
      maxPerOwner: options.maxPerOwner ?? 25,
      rotationOverlapMs: options.rotationOverlapMs ?? 24 * 3600_000,
      disableAfterFailedEvents: options.disableAfterFailedEvents ?? 3,
      onAttempt: options.onAttempt ?? (() => undefined),
    };
    this.#asked = new EnvRateLimiter(options.testsPerMinute ?? 6, 60_000, options.now);
  }

  async create(user: Principal, body: unknown): Promise<WebhookCreated> {
    const request = parseOrThrow(WebhookRequest, body, "webhook");
    addPersonal(personal(request.url));
    let owner: string | undefined;
    return this.#o.audited(user.id, "webhooks.create", async () => {
      if (request.org !== undefined) await this.#orgAdmin(user, request.org);
      owner = request.org !== undefined ? orgOwner(request.org) : user.id;
      const who = request.org !== undefined ? `org ${request.org}` : "you";
      const secret = newSecret();
      // Counted and checked under the owner's lock, with the insert: creates racing on any broker go one at a time.
      const row = await this.#o.store
        .insertWebhook({ id: `wh-${randomBytes(6).toString("hex")}`, owner, url: request.url, events: unique(request.events), description: request.description, enabled: request.enabled, createdBy: user.id }, secret, (theirs) => {
          if (theirs.length >= this.#o.maxPerOwner) {
            throw new HangarError("quota_exceeded", `${who} already ${request.org !== undefined ? "has" : "have"} ${theirs.length} of ${this.#o.maxPerOwner} webhooks (broker.yaml webhooks.maxPerOwner); remove one, or add events to one that exists`, { retryable: false });
          }
          this.#oneUrl(theirs, request.url);
        })
        .catch((error: unknown) => {
          throw duplicateUrl(error) ? urlTaken("there is a webhook for this URL already; add events to it instead") : error;
        });
      return { ...this.#view(row), secret };
    }, () => owner);
  }

  /** Refuses `url` if one of `theirs` (other than `except`) has it: one webhook per URL, so an event is sent there once. */
  #oneUrl(theirs: readonly WebhookRow[], url: string, except?: string): void {
    const same = theirs.find((hook) => hook.id !== except && sameUrl(hook.url, url));
    if (same) throw urlTaken(`webhook ${same.id} has this URL already; add events to it instead`);
  }

  /** The caller's own webhooks and those of the orgs they administer. */
  async list(user: Principal): Promise<Webhook[]> {
    const admin = [...(await this.#o.orgs.memberships(user.id))].filter(([, role]) => role === "owner" || role === "admin").map(([slug]) => orgOwner(slug));
    const rows = await this.#o.store.webhooksOf([user.id, ...admin]);
    const last = await this.#o.store.lastDeliveries(rows.map((row) => row.id));
    rows.forEach((row) => addPersonal(personal(row.url)));
    return rows.map((row) => this.#view(row, last.get(row.id)));
  }

  async get(user: Principal, id: string): Promise<Webhook> {
    const row = await this.#manage(user, id);
    return this.#view(row, (await this.#o.store.lastDeliveries([row.id])).get(row.id));
  }

  async update(user: Principal, id: string, body: unknown): Promise<Webhook> {
    const change = parseOrThrow(WebhookUpdate, body, "webhook");
    if (change.url) addPersonal(personal(change.url));
    let owner: string | undefined;
    return this.#o.audited(user.id, `webhooks.update:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      if (change.enabled === true && row.paused && MAKER_REASONS.has(row.paused.reason) && row.createdBy !== user.id) {
        throw new HangarError(
          "conflict",
          `${row.id} sends the org's events to a URL ${row.createdBy} chose, and they are no longer one of its admins: it stays paused. To keep sending there, make a webhook for that URL yourself (delete this one first), so its URL is an admin's.`,
          { path: "enabled", retryable: false },
        );
      }
      const guard = change.url ? { owner: row.owner, check: (theirs: WebhookRow[]) => this.#oneUrl(theirs, change.url!, row.id) } : undefined;
      const updated = await this.#o.store.updateWebhook(row.id, { ...change, ...(change.events ? { events: unique(change.events) } : {}) }, guard).catch((error: unknown) => {
        throw duplicateUrl(error) ? urlTaken("there is a webhook for this URL already") : error;
      });
      if (!updated) throw new HangarError("not_found", `no webhook ${id}`);
      return this.#view(updated, (await this.#o.store.lastDeliveries([row.id])).get(row.id));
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

  /**
   * A new signing secret, shown once. The old one keeps signing beside it (a second `v1=`) for the overlap
   * (`webhooks.rotationOverlapHours`), so a receiver switches without refusing a delivery; then it stops.
   */
  async rotate(user: Principal, id: string): Promise<WebhookCreated> {
    let owner: string | undefined;
    return this.#o.audited(user.id, `webhooks.rotate:${id}`, async () => {
      const row = await this.#manage(user, id);
      owner = row.owner;
      const secret = newSecret();
      const overlap = this.#o.rotationOverlapMs;
      const rotated = (await this.#o.store.setWebhookSecret(row.id, secret, overlap > 0 ? new Date(this.#o.now() + overlap).toISOString() : undefined)) ?? row;
      return { ...this.#view(rotated, (await this.#o.store.lastDeliveries([row.id])).get(row.id)), secret };
    }, () => owner);
  }

  /** Sends a `webhook.test` event now, whatever the filter (and even while paused), and answers with how it went. */
  async test(user: Principal, id: string): Promise<WebhookDelivery> {
    const row = await this.#manage(user, id);
    this.#limitAsked(row);
    const at = new Date(this.#o.now()).toISOString();
    const eventId = newEventId();
    const payload: WebhookPayload = { id: eventId, type: WEBHOOK_TEST_EVENT, createdAt: at, ...ownerFields(row.owner), data: { webhook: row.id, message: "A test delivery from Hangar" } };
    const delivery = { id: newDeliveryId(), webhookId: row.id, eventId, type: WEBHOOK_TEST_EVENT, payload: JSON.stringify(payload) };
    await this.#o.store.insertDeliveries([delivery], at);
    const [taken] = await this.#o.store.takeDueDeliveries(at, 1, this.#holdMs, { id: delivery.id });
    if (taken) await this.#attempt(taken, true);
    return deliveryView((await this.#o.store.getDelivery(row.id, delivery.id))!);
  }

  /** The webhook's newest deliveries, newest first. */
  async deliveries(user: Principal, id: string): Promise<WebhookDelivery[]> {
    const row = await this.#manage(user, id);
    return (await this.#o.store.deliveriesOf(row.id, LOG_LIMIT)).map(deliveryView);
  }

  /**
   * Tries a delivery that failed (or is waiting for its next attempt) again now, with a fresh day of retries. A test
   * delivery is not sent again (send a new test), and redeliveries count with tests against the owner's limit.
   */
  async redeliver(user: Principal, id: string, deliveryId: string): Promise<WebhookDelivery> {
    const row = await this.#manage(user, id);
    const found = await this.#o.store.getDelivery(row.id, deliveryId);
    if (!found) throw new HangarError("not_found", `no delivery ${deliveryId} of webhook ${id}`);
    if (found.type === WEBHOOK_TEST_EVENT) throw new HangarError("conflict", `delivery ${deliveryId} is a test; send a new one with POST /v1/webhooks/${id}:test`, { retryable: false });
    if (found.state === "delivered") throw new HangarError("conflict", `delivery ${deliveryId} was delivered already; send a test with POST /v1/webhooks/${id}:test`, { retryable: false });
    this.#limitAsked(row);
    const now = new Date(this.#o.now()).toISOString();
    if (!(await this.#o.store.redeliver(row.id, deliveryId, now))) {
      if ((await this.#o.store.getDelivery(row.id, deliveryId))?.state === "delivered") {
        throw new HangarError("conflict", `delivery ${deliveryId} was delivered already; send a test with POST /v1/webhooks/${id}:test`, { retryable: false });
      }
      throw new HangarError("conflict", `delivery ${deliveryId} is being sent now; see how it went with GET /v1/webhooks/${id}/deliveries/${deliveryId}, or try again in a few seconds`, { retryable: true });
    }
    const [taken] = await this.#o.store.takeDueDeliveries(now, 1, this.#holdMs, { id: deliveryId });
    if (taken) await this.#attempt(taken, true);
    return deliveryView((await this.#o.store.getDelivery(row.id, deliveryId))!);
  }

  /**
   * Counts a delivery someone asked for (a test or a redelivery) against the webhook owner's limit,
   * `webhooks.testsPerMinute` per owner, counted in each broker process; throws once it is reached.
   */
  #limitAsked(row: WebhookRow): void {
    const retryAfterSeconds = this.#asked.take(row.owner);
    if (retryAfterSeconds > 0) {
      throw Object.assign(new HangarError("quota_exceeded", `too many test deliveries and redeliveries to ${orgSlugOf(row.owner) ?? "your"} webhooks; try again in ${retryAfterSeconds}s`, { retryable: true }), { retryAfterSeconds });
    }
  }

  /**
   * `member`'s role in org `slug` changed or they left it (`role` is what they are now, if anything): the org's
   * webhooks they made send the org's events to a URL they chose, so unless they are still one of its admins those
   * are paused, saying why (those paused already too, so the reason is not lost), and stay paused: only their maker,
   * an admin again, can enable one; another admin makes a webhook of their own for that URL instead.
   */
  async makerChanged(slug: string, member: string, role: string | undefined): Promise<void> {
    if (role === "owner" || role === "admin") return;
    await this.#o.store.pauseWebhooksMadeBy(orgOwner(slug), member, role === undefined ? "maker_left" : "maker_not_admin", new Date(this.#o.now()).toISOString());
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
      this.#o.logger.warn("A webhook event could not be written", { kind: type, error });
    }
  }

  /**
   * Sends up to `batch` deliveries that are due, oldest first: the `webhooks` background job, and a pass soon after
   * each event. Each delivery is sent on its own, up to `concurrency` at once across this process's passes and one
   * at a time per webhook (the next of a webhook's is taken once its last is done), so a slow receiver holds up only
   * its own deliveries, and only until its attempt's deadline. Passes run side by side; each takes only what it
   * sends at once, so nothing it took waits behind another delivery and outlives its hold. Old finished deliveries
   * are forgotten here too.
   */
  async deliverDue(batch: number): Promise<Record<string, number>> {
    const counts: Record<string, number> = { delivered: 0, retrying: 0, failed: 0, paused: 0 };
    const mine = new Set<Promise<void>>();
    // Webhooks found paused when their delivery was to be sent: it was let go of, and this pass does not take it again.
    const paused = new Set<string>();
    let taken = 0;
    for (;;) {
      const rows = taken < batch ? await this.#take(batch - taken, paused) : [];
      for (const row of rows) {
        const sent: Promise<void> = this.#attempt(row)
          .then((result) => {
            counts[result]!++;
            if (result === "paused") paused.add(row.webhookId);
          })
          .catch((error: unknown) => this.#o.logger.warn("A webhook delivery could not be recorded; it is tried again after its hold", { error }))
          .finally(() => {
            this.#sending.delete(row.webhookId);
            mine.delete(sent);
          });
        mine.add(sent);
      }
      taken += rows.length;
      if (!mine.size) break;
      // Once one of this pass's deliveries is done there is room for another, or for the next of its webhook's.
      await Promise.race(mine);
    }
    counts.pruned = await this.#o.store.pruneDeliveries(new Date(this.#o.now() - KEEP_DELIVERIES_MS).toISOString());
    await this.#o.store.forgetRotatedSecrets(new Date(this.#o.now()).toISOString());
    return counts;
  }

  /** Due deliveries to send now, as many as there is room for (at most `limit`), marked as being sent. */
  #take(limit: number, skip: ReadonlySet<string> = new Set()): Promise<WebhookDeliveryRow[]> {
    const taking = this.#taking.then(async () => {
      const room = Math.min(limit, this.#o.concurrency - this.#sending.size);
      if (room <= 0) return [];
      const rows = await this.#o.store.takeDueDeliveries(new Date(this.#o.now()).toISOString(), room, this.#holdMs, { except: [...this.#sending, ...skip] });
      for (const row of rows) this.#sending.add(row.webhookId);
      return rows;
    });
    this.#taking = taking.catch(() => undefined);
    return taking;
  }

  /** How long a taken delivery is held from other passes: three times an attempt's deadline, so it is over before the hold is. */
  get #holdMs(): number {
    return this.#o.timeoutMs * 3;
  }

  #soon(): void {
    setTimeout(() => void this.deliverDue(100).catch((error: unknown) => this.#o.logger.warn("A webhook delivery pass failed; the background job tries again", { error })), 0).unref?.();
  }

  /**
   * One attempt at one delivery, recorded; what came of it, for the pass's counts. A webhook paused since its
   * delivery was taken is not sent to (it waits until the webhook is enabled again), unless someone asked for this
   * delivery (`asked`: a test or a redelivery).
   */
  async #attempt(row: WebhookDeliveryRow, asked = false): Promise<"delivered" | "retrying" | "failed" | "paused"> {
    const hook = await this.#o.store.getWebhook(row.webhookId);
    const secrets = hook && (await this.#o.store.webhookSecrets(hook.id, new Date(this.#o.now()).toISOString()));
    // Not sent: let go of it, so it waits like any other (a paused webhook's are not taken) rather than for its hold.
    if (!hook || !secrets || (!hook.enabled && !asked)) await this.#o.store.releaseDelivery(row.id);
    if (!hook || !secrets) return "failed";
    if (!hook.enabled && !asked) return "paused";
    addSecrets(secrets);
    addPersonal(personal(hook.url));
    const outcome = await this.#post(hook, secrets, row);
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
    if (!ok) this.#o.logger.info("A webhook delivery failed", { attempt: attempts, reason: outcome.error ?? "status", ...(outcome.statusCode ? { status: outcome.statusCode } : {}), result });
    if (row.type !== WEBHOOK_TEST_EVENT && (result === "delivered" || (result === "failed" && !asked))) await this.#counted(hook, result === "failed");
    return result;
  }

  /**
   * An event's delivery to `hook` is over: delivered, or failed every attempt. After `disableAfterFailedEvents`
   * failures in a row the webhook is paused, saying why, so Hangar stops sending to a receiver that is gone; it
   * shows on the console's webhooks page, and enabling it again starts the count over.
   */
  async #counted(hook: WebhookRow, failed: boolean): Promise<void> {
    const inARow = await this.#o.store.countWebhookOutcome(hook.id, failed);
    const limit = this.#o.disableAfterFailedEvents;
    if (!failed || limit === 0 || inARow < limit) return;
    if (await this.#o.store.pauseWebhook(hook.id, "failing", new Date(this.#o.now()).toISOString())) {
      this.#o.logger.warn("A webhook was paused: its deliveries kept failing", { count: inARow });
    }
  }

  #view(row: WebhookRow, last?: WebhookDeliveryRow): Webhook {
    return view(row, last, this.#o.now());
  }

  async #post(hook: WebhookRow, secrets: readonly string[], row: WebhookDeliveryRow): Promise<Outcome> {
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
          "x-hangar-signature": webhookSignature(secrets, timestamp, row.payload),
          "content-length": String(Buffer.byteLength(row.payload)),
        },
        body: row.payload,
        allow: this.#o.allowPrivate,
        timeoutMs: this.#o.timeoutMs,
        // However the receiver answers, an attempt is over by then (well inside its hold), and only its status counts.
        deadlineMs: this.#o.timeoutMs,
        statusOnly: true,
      });
      return { statusCode: response.status, ...(response.status >= 200 && response.status < 300 ? {} : { error: "status" as const }), durationMs: Math.round(performance.now() - started) };
    } catch (cause) {
      const error = cause instanceof OutboundRefused ? (/in time/.test(cause.message) ? "timeout" : "refused") : "no-answer";
      return { error, durationMs: Math.round(performance.now() - started) };
    }
  }

  /** A webhook its caller manages: their own, or an org's they are an admin or owner of; anyone else reads it as not there. */
  async #manage(user: Principal, id: string): Promise<WebhookRow> {
    const row = await this.#o.store.getWebhook(id);
    const slug = row && orgSlugOf(row.owner);
    if (row && row.owner === user.id) return (addPersonal(personal(row.url)), row);
    if (row && slug !== undefined && (await this.#o.orgs.memberships(user.id)).has(slug)) {
      await this.#orgAdmin(user, slug);
      addPersonal(personal(row.url));
      return row;
    }
    throw new HangarError("not_found", `no webhook ${id}`);
  }

  /**
   * The caller is an admin or owner of org `slug` by membership. Being the deployment's admin is not enough: its
   * webhooks are the org's admins', as list and get show, and makerChanged pauses those of a maker who is not one.
   */
  async #orgAdmin(user: Principal, slug: string): Promise<void> {
    const role = (await this.#o.orgs.memberships(user.id)).get(slug);
    if (!role) throw new HangarError("not_found", `no org ${slug}`);
    if (role !== "owner" && role !== "admin") throw new HangarError("forbidden", `managing ${slug}'s webhooks needs the admin role in it, and you are a member`);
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

/**
 * The same URL however it is spelled: host case, a default port, an empty path, `.` segments, an empty `?`, and
 * repeated slashes in the path. A different query is a different URL.
 */
export function sameUrl(a: string, b: string): boolean {
  return normalUrl(a) === normalUrl(b);
}

function normalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.pathname = parsed.pathname.replace(/\/{2,}/g, "/");
    if (parsed.search === "" || parsed.search === "?") parsed.search = "";
    return parsed.href.replace(/\?$/, "");
  } catch {
    return url;
  }
}

/** Another of the owner's webhooks has this URL: asking again does not help. */
const urlTaken = (message: string) => new HangarError("conflict", message, { path: "url", retryable: false });

/** Pauses for a maker who is no longer one of the org's admins: only they (an admin again) enable such a webhook. */
const MAKER_REASONS: ReadonlySet<string> = new Set(["maker_left", "maker_not_admin"]);

/** The database refusing a second webhook of one owner's at one URL (a create racing another). */
const duplicateUrl = (error: unknown) => (error as { code?: string } | undefined)?.code === "23505" && /webhooks_owner_url/.test(String((error as Error).message ?? "") + String((error as { constraint?: string }).constraint ?? ""));

/** A webhook URL as personal data: whole, and its host, path and query apart (each the person's choice). */
function personal(url: string): string[] {
  try {
    const parsed = new URL(url);
    // The query's values too, as written and decoded (?team=acme names a team), each long enough to find.
    const values = parsed.search.slice(1).split("&").map((pair) => pair.slice(pair.indexOf("=") + 1));
    return [
      url,
      parsed.host,
      parsed.hostname,
      parsed.pathname.length > 1 ? parsed.pathname : "",
      parsed.search.slice(1),
      ...parsed.pathname.split("/").filter((part) => part.length >= 3),
      ...[...values, ...parsed.searchParams.values()].filter((value) => value.length >= 3),
    ].filter(Boolean);
  } catch {
    return [url];
  }
}

function ownerFields(owner: string): { owner: string; org?: string } {
  const slug = orgSlugOf(owner);
  return slug === undefined ? { owner } : { owner: slug, org: slug };
}

/** What a webhook's managers are told when Hangar paused it. */
const PAUSE_MESSAGES: Record<WebhookPauseReason, (row: WebhookRow) => string> = {
  maker_left: (row) => `Paused because ${row.createdBy}, who made it, left the org: its URL is theirs. It stays paused; to keep sending the org's events there, an admin deletes it and makes one for that URL.`,
  maker_not_admin: (row) =>
    `Paused because ${row.createdBy}, who made it, is no longer an admin of the org: its URL is theirs. It stays paused unless they are an admin again; to keep sending the org's events there, an admin deletes it and makes one for that URL.`,
  failing: (row) =>
    `Paused because ${row.failedInARow} events in a row could not be delivered, each tried ${MAX_ATTEMPTS} times over a day. Check the receiver (send a test), then enable it again; nothing was sent while it was paused.`,
};

function view(row: WebhookRow, last: WebhookDeliveryRow | undefined, now: number): Webhook {
  return {
    id: row.id,
    ...ownerFields(row.owner),
    url: row.url,
    events: row.events as WebhookEventType[],
    ...(row.description ? { description: row.description } : {}),
    enabled: row.enabled,
    createdBy: row.createdBy,
    ...(row.paused ? { paused: { reason: row.paused.reason as WebhookPauseReason, at: row.paused.at, message: PAUSE_MESSAGES[row.paused.reason as WebhookPauseReason](row) } } : {}),
    ...(row.previousSecretUntil && Date.parse(row.previousSecretUntil) > now ? { previousSecretExpiresAt: row.previousSecretUntil } : {}),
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
