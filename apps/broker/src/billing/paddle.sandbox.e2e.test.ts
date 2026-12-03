import { describe, expect, it } from "bun:test";
import { BlockList } from "node:net";
import { PADDLE_API, paddleProvider } from "./paddle.ts";
import { paddleSignature } from "./paddle-fake.ts";

/**
 * Opt in: the Paddle adapter against Paddle's real sandbox (sandbox-api.paddle.com), with a sandbox account's API
 * key and the Team seat's two prices. Nothing is charged: a sandbox checkout is only made, never paid.
 *   HANGAR_PADDLE_SANDBOX_API_KEY=pdl_sdbx_apikey_… \
 *   HANGAR_PADDLE_SANDBOX_PRICE_MONTH=pri_… HANGAR_PADDLE_SANDBOX_PRICE_YEAR=pri_… \
 *   bun test apps/broker/src/billing/paddle.sandbox.e2e.test.ts
 */
const env = process.env;
const NEEDED = ["HANGAR_PADDLE_SANDBOX_API_KEY", "HANGAR_PADDLE_SANDBOX_PRICE_MONTH", "HANGAR_PADDLE_SANDBOX_PRICE_YEAR"];
const missing = NEEDED.filter((name) => !env[name]);
const skipped = missing.length ? ` [skipped: no Paddle sandbox account here; set ${missing.join(", ")} to run it]` : "";
if (skipped) console.info(`paddle.sandbox.e2e:${skipped}`);

const SECRET = "pdl_ntfset_local0only0secret";
const provider = () =>
  paddleProvider({
    apiUrl: PADDLE_API.sandbox,
    apiKey: () => env.HANGAR_PADDLE_SANDBOX_API_KEY!,
    apiKeyEnv: "HANGAR_PADDLE_SANDBOX_API_KEY",
    webhookSecret: () => SECRET,
    prices: { month: env.HANGAR_PADDLE_SANDBOX_PRICE_MONTH!, year: env.HANGAR_PADDLE_SANDBOX_PRICE_YEAR! },
    toleranceSeconds: 30,
    // Paddle is public: no private address is allowed.
    allow: new BlockList(),
  });

describe("the Paddle adapter against Paddle's sandbox", () => {
  it.skipIf(!!skipped)(`makes a checkout for two seats, lists subscriptions and refuses a wrong key${skipped}`, async () => {
    const url = await provider().checkout({ id: `org_e2e${Date.now()}` }, "team", 2, "month").then((c) => c.url);
    expect(url).toMatch(/^https:\/\/.+_ptxn=txn_/);
    expect(Array.isArray(await provider().listChangedSince(new Date(Date.now() - 86_400_000)))).toBe(true);
    const wrong = paddleProvider({ apiUrl: PADDLE_API.sandbox, apiKey: () => "pdl_sdbx_apikey_wrong", apiKeyEnv: "X", webhookSecret: () => SECRET, prices: { month: "pri_x", year: "pri_y" }, toleranceSeconds: 30, allow: new BlockList() });
    await expect(wrong.checkout({ id: "org_x" }, "team", 1, "month").then((c) => c.url)).rejects.toThrow(/check X/);
  }, 30_000);

  it.skipIf(!!skipped)(`verifies a webhook signed as Paddle signs them${skipped}`, async () => {
    const body = JSON.stringify({ event_id: "evt_01e2e", event_type: "subscription.updated", occurred_at: new Date().toISOString(), data: {} });
    expect((await provider().verifyWebhook({ "paddle-signature": paddleSignature(SECRET, body) }, Buffer.from(body))).id).toBe("evt_01e2e");
  });
});
