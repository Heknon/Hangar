// A Hangar webhook receiver in TypeScript (Bun or Node), with nothing but the standard library.
//
//   HANGAR_WEBHOOK_SECRET=whsec_... PORT=8000 bun examples/webhooks/verify.ts
//
// Every delivery is signed: X-Hangar-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, keyed with
// the webhook's secret. Check it against the raw body before parsing, and refuse one older than five minutes (a
// replay). With @hangar/sdk, `verifyWebhook` does the same.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const TOLERANCE_SECONDS = 300;

/** The event, if the signature is the webhook's and recent; otherwise why not. */
export function verify(secret: string, header: string | undefined, body: string, now = Math.floor(Date.now() / 1000)): { ok: true; event: { id: string; type: string } } | { ok: false; reason: string } {
  const parts = Object.fromEntries((header ?? "").split(",").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
  const timestamp = Number(parts.t);
  if (!Number.isInteger(timestamp) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? "")) return { ok: false, reason: "malformed signature" };
  if (Math.abs(now - timestamp) > TOLERANCE_SECONDS) return { ok: false, reason: "too old" };
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(parts.v1!, "hex"))) return { ok: false, reason: "bad signature" };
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
      // Answer fast: a 2xx is all the broker needs; do slow work after.
      console.log(result.ok ? `event ${result.event.type} ${result.event.id}` : `refused: ${result.reason}`);
      res.writeHead(result.ok ? 204 : 401).end();
    });
  });
  server.listen(Number(process.env.PORT ?? 8000), "127.0.0.1", () => console.log("listening"));
}
