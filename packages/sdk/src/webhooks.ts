import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookEventType } from "./generated.ts";

/**
 * The header a delivery's signature comes in: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. For a while
 * after its secret is rotated there are two `v1=`, one per secret (new, then old): one matching is enough.
 */
export const SIGNATURE_HEADER = "x-hangar-signature";
/** How old a delivery may be before it is taken for a replay. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

/** What a receiver gets: the event's id (the same on every retry), its type, when, whose, and what happened. */
export interface WebhookEvent {
  id: string;
  type: WebhookEventType | "webhook.test";
  createdAt: string;
  owner: string;
  org?: string;
  data: Record<string, unknown>;
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

/** The signature header for `body`, as the broker makes it (for tests of a receiver). */
export function signWebhook(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * Checks a delivery came from the broker and is recent, and answers its event. `body` is the raw request body, exactly
 * as received (parse it only after this). Throws WebhookVerificationError when the signature is missing, malformed,
 * wrong, or older (or newer) than `toleranceSeconds`.
 */
export function verifyWebhook(options: { secret: string; signature: string | null | undefined; body: string; toleranceSeconds?: number; now?: number }): WebhookEvent {
  const { secret, signature, body } = options;
  if (!signature) throw new WebhookVerificationError("no signature header");
  const parts = signature.split(",").map((part) => [part.slice(0, part.indexOf("=")).trim(), part.slice(part.indexOf("=") + 1).trim()] as const);
  const timestamp = Number(parts.find(([key]) => key === "t")?.[1]);
  const given = parts.filter(([key, value]) => key === "v1" && /^[0-9a-f]{64}$/.test(value)).map(([, value]) => Buffer.from(value, "hex"));
  if (!Number.isInteger(timestamp) || !given.length) throw new WebhookVerificationError("a malformed signature header");
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) throw new WebhookVerificationError("the signature's timestamp is outside the tolerance: a replay, or a clock far off");
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  if (!given.some((each) => timingSafeEqual(expected, each))) throw new WebhookVerificationError("the signature does not match");
  return JSON.parse(body) as WebhookEvent;
}
