// A Hangar webhook receiver in TypeScript (Bun or Node), with nothing but the standard library.
//
//   HANGAR_WEBHOOK_SECRET=whsec_... PORT=8000 bun examples/webhooks/verify.ts
//
// Every delivery is signed: X-Hangar-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, keyed with
// the webhook's secret. Check it against the raw body before parsing, and refuse one older than five minutes (a
// replay). After the secret is rotated there are two v1= for a while (new, then old): one matching is enough. With
// @hangar/sdk, `verifyWebhook` does the same.
//
// A delivery can come more than once (a retry after a lost answer, a redelivery): keep the event ids you handled
// (the body's "id", the same on every retry) and drop a repeat.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const TOLERANCE_SECONDS = 300;

/** The event, if the signature is the webhook's and recent; otherwise why not. */
export function verify(secret: string, header: string | undefined, body: string, now = Math.floor(Date.now() / 1000)): { ok: true; event: { id: string; type: string } } | { ok: false; reason: string } {
  const parts = (header ?? "").split(",").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]);
  const timestamp = Number(parts.find(([key]) => key === "t")?.[1]);
  const given = parts.filter(([key, value]) => key === "v1" && /^[0-9a-f]{64}$/.test(value!)).map(([, value]) => Buffer.from(value!, "hex"));
  if (!Number.isInteger(timestamp) || !given.length) return { ok: false, reason: "malformed signature" };
  if (Math.abs(now - timestamp) > TOLERANCE_SECONDS) return { ok: false, reason: "too old" };
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  if (!given.some((each) => timingSafeEqual(expected, each))) return { ok: false, reason: "bad signature" };
  return { ok: true, event: JSON.parse(body) };
}

if (import.meta.main) {
  const secret = process.env.HANGAR_WEBHOOK_SECRET ?? "";
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      const result = verify(secret, req.headers["x-hangar-signature"] as string | undefined, body);
      // Answer fast: a 2xx is all the broker needs; do slow work after, once per event id.
      console.log(result.ok ? `event ${result.event.type} ${result.event.id}` : `refused: ${result.reason}`);
      res.writeHead(result.ok ? 204 : 401).end();
    });
  });
  server.listen(Number(process.env.PORT ?? 8000), "127.0.0.1", () => console.log("listening"));
}
