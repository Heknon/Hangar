import { z } from "zod";

/**
 * Webhooks (next.md section 12): a URL the broker POSTs events to, for a user (personal) or an org. Each delivery
 * is signed with the webhook's secret, `X-Hangar-Signature: t=<unix seconds>,v1=<hex hmac-sha256(secret, "<t>.<body>")>`,
 * and retried with exponential backoff for a day.
 */

/**
 * Every event a webhook can ask for. Each is sent by the feature it names; one whose feature is not built yet
 * (moves, networks, budgets, storage quotas) can be subscribed to and arrives once that feature sends it.
 */
export const WEBHOOK_EVENTS = [
  "env.ready",
  "env.paused",
  "env.resumed",
  "env.archived",
  "env.failed",
  "env.deleted",
  "env.snapshot",
  "env.forked",
  "env.moved",
  "network.path_changed",
  "zone.requested",
  "zone.approved",
  "zone.released",
  "budget.warning",
  "budget.exceeded",
  "storage.warning",
] as const;
export const WebhookEventType = z.enum(WEBHOOK_EVENTS);
export type WebhookEventType = z.infer<typeof WebhookEventType>;
/** `webhook.test`: what POST /v1/webhooks/{id}:test sends, whatever the webhook's filter. */
export const WEBHOOK_TEST_EVENT = "webhook.test";

/** The header a delivery's signature is in, and how old a signature a receiver should still take (seconds). */
export const WEBHOOK_SIGNATURE_HEADER = "X-Hangar-Signature";
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** Where a webhook is delivered: http or https, without credentials or a fragment (a query is the receiver's). */
export const WebhookUrl = z
  .url({ protocol: /^https?$/, error: "a webhook URL is an http or https address" })
  .max(2000)
  .refine((value) => {
    const url = new URL(value);
    return !url.hash && !value.includes("#") && !url.username && !url.password;
  }, "a webhook URL is an http or https address, without credentials or a fragment");

/** POST /v1/webhooks. */
export const WebhookRequest = z.object({
  url: WebhookUrl,
  /** At least one event type; a delivery is made for each event that matches. */
  events: z.array(WebhookEventType).min(1).max(WEBHOOK_EVENTS.length),
  /** A note for the people who manage it (where it goes, what reads it). */
  description: z.string().max(200).optional(),
  /** Register it for this org (its admins manage it, and it gets the org's events) instead of for yourself. */
  org: z.string().optional(),
  /** A paused webhook gets no deliveries; events meanwhile are not kept for it. */
  enabled: z.boolean().default(true),
});
export type WebhookRequest = z.input<typeof WebhookRequest>;

/** PATCH /v1/webhooks/{id}: what changes; the owner never does. */
export const WebhookUpdate = z.object({
  url: WebhookUrl.optional(),
  events: z.array(WebhookEventType).min(1).max(WEBHOOK_EVENTS.length).optional(),
  description: z.string().max(200).optional(),
  enabled: z.boolean().optional(),
});
export type WebhookUpdate = z.input<typeof WebhookUpdate>;

export const WebhookDeliveryState = z.enum(["pending", "delivered", "failed"]);
export type WebhookDeliveryState = z.infer<typeof WebhookDeliveryState>;

/**
 * Why Hangar paused a webhook (not someone who manages it): the person who made an org's webhook left the org
 * (`maker_left`) or is no longer one of its admins (`maker_not_admin`), or its deliveries kept failing (`failing`).
 */
export const WebhookPauseReason = z.enum(["maker_left", "maker_not_admin", "failing"]);
export type WebhookPauseReason = z.infer<typeof WebhookPauseReason>;

/** A webhook as its managers see it. The secret is never shown again after it is made or rotated. */
export const Webhook = z.object({
  id: z.string(),
  /** The user id, or the org's slug. */
  owner: z.string(),
  org: z.string().optional(),
  url: z.string(),
  events: z.array(WebhookEventType),
  description: z.string().optional(),
  enabled: z.boolean(),
  /** Who made it: for an org's webhook, the admin whose URL it is. */
  createdBy: z.string().optional(),
  /** Set when Hangar paused it, and why; enabling it again clears it. */
  paused: z.object({ reason: WebhookPauseReason, at: z.string(), message: z.string() }).optional(),
  /** After a rotation: until when deliveries are signed with the old secret too (a second `v1=`), for receivers to switch. */
  previousSecretExpiresAt: z.string().optional(),
  createdAt: z.string(),
  /** The newest delivery's outcome, if there was one. */
  lastDelivery: z.object({ at: z.string(), state: WebhookDeliveryState, statusCode: z.number().int().optional() }).optional(),
});
export type Webhook = z.infer<typeof Webhook>;

/** POST /v1/webhooks and POST /v1/webhooks/{id}:rotate: the signing secret, shown this once. */
export const WebhookCreated = Webhook.extend({ secret: z.string() });
export type WebhookCreated = z.infer<typeof WebhookCreated>;

export const WebhookList = z.object({ items: z.array(Webhook) });
export type WebhookList = z.infer<typeof WebhookList>;

/**
 * One event sent to one webhook, and what came of it. `error` is one of a few fixed words (`refused`: the address is
 * not public and the broker does not allow it; `no-answer`; `timeout`; `status`: the receiver answered other than 2xx).
 */
export const WebhookDelivery = z.object({
  id: z.string(),
  eventId: z.string(),
  type: z.string(),
  state: WebhookDeliveryState,
  attempts: z.number().int(),
  createdAt: z.string(),
  lastAttemptAt: z.string().optional(),
  nextAttemptAt: z.string().optional(),
  statusCode: z.number().int().optional(),
  error: z.enum(["refused", "no-answer", "timeout", "status"]).optional(),
  durationMs: z.number().int().optional(),
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;
export const WebhookDeliveryList = z.object({ items: z.array(WebhookDelivery) });
export type WebhookDeliveryList = z.infer<typeof WebhookDeliveryList>;

/**
 * What a receiver gets: the event's id (the same on every retry, so a receiver can drop repeats), its type, when it
 * happened, whose it is, and the object it is about. Payloads never carry secrets.
 */
export const WebhookPayload = z.object({
  id: z.string(),
  type: z.string(),
  createdAt: z.string(),
  owner: z.string(),
  org: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;
