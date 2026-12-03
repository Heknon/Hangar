import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import type { Webhook, WebhookCreated, WebhookDelivery } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { BrokerConfig } from "../config.ts";
import { testBroker, TOKENS } from "../testkit.ts";
import { Webhooks } from "./webhooks.ts";

/** A receiver on this machine that answers as `answer` says, and counts what it was sent by delivery id. */
async function receiver(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const got: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      got.push(String(req.headers["x-hangar-delivery"]));
      answer(req, res);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    got,
    close: () => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))),
  };
}

/**
 * A receiver that never finishes answering: once a request is in, it sends the start of a status line and then a
 * byte every 100 ms, forever, so the answer's headers never end and the connection is never idle.
 */
async function trickler() {
  const got: string[] = [];
  const drips = new Set<Timer>();
  const server = createNetServer((socket) => {
    let request = "";
    let answering = false;
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      request += chunk.toString("latin1");
      if (!request.includes("\r\n\r\n") || answering) return;
      answering = true;
      got.push(/x-hangar-delivery: (\S+)/i.exec(request)?.[1] ?? "");
      socket.write("HTTP/1.1 200 OK\r\nx-drip: ");
      const drip = setInterval(() => socket.write("."), 100);
      drips.add(drip);
      socket.on("close", () => (clearInterval(drip), drips.delete(drip)));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    got,
    close: () => new Promise<void>((done) => (drips.forEach(clearInterval), server.close(() => done()))),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString();

/** Each attempt may take 1 s here (broker.yaml's webhooks.timeoutSeconds), so a delivery is held from other passes for 3 s. */
const TIMEOUT_MS = 1000;
let broker: Awaited<ReturnType<typeof testBroker>>;
const alice = () => broker.as(TOKENS.alice);

beforeAll(async () => {
  broker = await testBroker({
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    config: { webhooks: { allowPrivate: ["127.0.0.1/32"], timeoutSeconds: TIMEOUT_MS / 1000 } },
  });
});
afterAll(async () => broker.close());

describe("webhook deliveries", () => {
  it("are not held up by a receiver that answers a byte at a time, which is sent once and given up on at the deadline (B1)", async () => {
    const slow = await trickler();
    const fast = await receiver((_req, res) => res.writeHead(200).end("ok"));
    try {
      const slowHook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: slow.url, events: ["env.deleted"] })).body;
      const fastHook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: fast.url, events: ["env.failed"] })).body;
      const store = broker.broker.store;
      await store.insertDeliveries([{ id: "whd-b1-slow", webhookId: slowHook.id, eventId: "evt-b1-1", type: "env.deleted", payload: "{}" }], now());
      const started = Date.now();
      const first = broker.broker.webhooks.deliverDue(100);
      await sleep(150);
      // Another event, for another webhook, while the slow one is being sent.
      await store.insertDeliveries([{ id: "whd-b1-fast", webhookId: fastHook.id, eventId: "evt-b1-2", type: "env.failed", payload: "{}" }], now());
      const second = broker.broker.webhooks.deliverDue(100);
      await Promise.race([second, sleep(TIMEOUT_MS * 5)]);
      const fastAt = Date.now() - started;
      expect(fast.got).toEqual(["whd-b1-fast"]);
      expect((await store.getDelivery(fastHook.id, "whd-b1-fast"))?.state).toBe("delivered");
      // Delivered while the slow receiver was still answering.
      expect(fastAt).toBeLessThan(TIMEOUT_MS);

      // The slow attempt ends at its deadline however the receiver trickles.
      await Promise.race([first, sleep(TIMEOUT_MS * 5)]);
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS * 2);
      expect(await store.getDelivery(slowHook.id, "whd-b1-slow")).toMatchObject({ state: "pending", attempts: 1, error: "timeout" });

      // Another broker's pass, after the hold is over, does not send it again: its next attempt is the backoff's.
      await sleep(TIMEOUT_MS * 3 + 200);
      const other = new Webhooks({ store, audited: (async (_user: string, _action: string, run: () => unknown) => run()) as never, orgs: broker.broker.orgs, now: Date.now, logger: silentLogger, allowPrivate: ["127.0.0.1/32"], timeoutMs: TIMEOUT_MS });
      await other.deliverDue(100);
      await broker.broker.webhooks.deliverDue(100);
      expect(slow.got).toEqual(["whd-b1-slow"]);
    } finally {
      await slow.close();
      await fast.close();
    }
  }, 30_000);

  it("are delivered once the answer's headers say 2xx, however slowly its body comes (B1)", async () => {
    const drips: Timer[] = [];
    const slowBody = await receiver((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      drips.push(setInterval(() => res.write("."), 100));
    });
    try {
      const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: slowBody.url, events: ["env.ready"] })).body;
      const started = Date.now();
      expect((await alice()<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`)).body).toMatchObject({ state: "delivered", statusCode: 200 });
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS);
      await alice()("DELETE", `/v1/webhooks/${hook.id}`);
    } finally {
      drips.forEach(clearInterval);
      await slowBody.close();
    }
  });

  it("are delivered on a 2xx whatever the answer's body: its status is read from the headers and the body is not (S1)", async () => {
    const big = await receiver((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("x".repeat(20 * 1024)));
    try {
      const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: big.url, events: ["env.ready"] })).body;
      expect((await alice()<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`)).body).toMatchObject({ state: "delivered", statusCode: 200 });
      await broker.broker.store.insertDeliveries([{ id: "whd-s1", webhookId: hook.id, eventId: "evt-s1", type: "env.ready", payload: "{}" }], now());
      await broker.broker.webhooks.deliverDue(100);
      expect(await broker.broker.store.getDelivery(hook.id, "whd-s1")).toMatchObject({ state: "delivered", attempts: 1, statusCode: 200 });
      await alice()("DELETE", `/v1/webhooks/${hook.id}`);
    } finally {
      await big.close();
    }
  });

  it("of an org stop going to the URL of an admin who left or is no longer an admin, and say who made them and why (S3)", async () => {
    const bobs = await receiver((_req, res) => res.writeHead(200).end());
    const bob = () => broker.as(TOKENS.bob);
    try {
      await bob()("GET", "/v1/me");
      expect((await alice()("POST", "/v1/orgs", { slug: "s3org", name: "S3" })).status).toBe(201);
      expect((await alice()("POST", "/v1/orgs/s3org/members", { user: "bob", role: "admin" })).status).toBeLessThan(300);
      const left = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: `${bobs.url}?left`, events: ["env.deleted"], org: "s3org" })).body;
      const demoted = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: `${bobs.url}?demoted`, events: ["env.failed"], org: "s3org" })).body;
      const alices = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${bobs.url}?alice`, events: ["env.deleted"], org: "s3org" })).body;
      // The org's admins see who made each.
      expect((await alice()<Webhook>("GET", `/v1/webhooks/${left.id}`)).body).toMatchObject({ createdBy: "bob", enabled: true });
      expect((await alice()<Webhook>("GET", `/v1/webhooks/${left.id}`)).body).not.toHaveProperty("paused");

      // Made a plain member: what bob made is paused, alice's is not.
      expect((await alice()("POST", "/v1/orgs/s3org/members", { user: "bob", role: "member" })).status).toBeLessThan(300);
      const paused = (await alice()<Webhook>("GET", `/v1/webhooks/${demoted.id}`)).body;
      expect(paused).toMatchObject({ enabled: false, createdBy: "bob", paused: { reason: "maker_not_admin" } });
      expect(paused.paused!.message).toContain("bob");
      expect((await alice()<Webhook>("GET", `/v1/webhooks/${alices.id}`)).body).toMatchObject({ enabled: true });

      // An admin again, and one of the two enabled again by alice; then removed from the org: it is paused once more.
      expect((await alice()("POST", "/v1/orgs/s3org/members", { user: "bob", role: "admin" })).status).toBeLessThan(300);
      expect((await alice()<Webhook>("PATCH", `/v1/webhooks/${left.id}`, { enabled: true })).body.enabled).toBe(true);
      expect((await alice()("DELETE", "/v1/orgs/s3org/members/bob")).status).toBe(200);
      expect((await alice()<{ items: Webhook[] }>("GET", "/v1/webhooks")).body.items.filter((hook) => hook.createdBy === "bob").map((hook) => [hook.id, hook.enabled, hook.paused?.reason]))
        .toEqual([[left.id, false, "maker_left"], [demoted.id, false, "maker_not_admin"]]);
      // An event for the org goes to alice's webhook, not to bob's.
      await broker.broker.webhooks.emit("org:s3org", "env.deleted", { environment: { envId: "env-s3" } });
      await broker.broker.webhooks.deliverDue(100);
      const sent = (await broker.broker.store.db.query<{ webhook_id: string }>("select webhook_id from webhook_deliveries where event_id in (select event_id from webhook_deliveries where webhook_id = $1)", [alices.id])).rows.map((row) => row.webhook_id);
      expect(sent).toEqual([alices.id]);
      expect(bobs.got).toHaveLength(1);

      // An admin enables it again once they have checked it: the reason goes, and so do the org's events.
      expect((await alice()<Webhook>("PATCH", `/v1/webhooks/${left.id}`, { enabled: true })).body).toMatchObject({ enabled: true });
      expect((await alice()<Webhook>("GET", `/v1/webhooks/${left.id}`)).body).not.toHaveProperty("paused");
      await broker.broker.webhooks.emit("org:s3org", "env.deleted", { environment: { envId: "env-s3b" } });
      await broker.broker.webhooks.deliverDue(100);
      expect(bobs.got).toHaveLength(3);
    } finally {
      await bobs.close();
    }
  });

  it("are limited per owner: so many webhooks (broker.yaml), one per URL, and a few test deliveries a minute (S4)", async () => {
    expect(BrokerConfig.shape.webhooks.parse(undefined)).toMatchObject({ maxPerOwner: 25, testsPerMinute: 6 });
    const limited = await testBroker({
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
      config: { webhooks: { allowPrivate: ["127.0.0.1/32"], maxPerOwner: 3, testsPerMinute: 2 } },
    });
    const victim = await receiver((_req, res) => res.writeHead(200).end());
    try {
      const bob = () => limited.as(TOKENS.bob);
      const url = (n: number) => `${victim.url}?n=${n}`;
      const made: WebhookCreated[] = [];
      for (let n = 0; n < 3; n++) made.push((await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: url(n), events: ["env.deleted"] })).body);
      const fourth = await bob()("POST", "/v1/webhooks", { url: url(3), events: ["env.deleted"] });
      expect(fourth.status).toBe(429);
      expect(fourth.body.error).toMatchObject({ code: "quota_exceeded" });
      expect(fourth.body.error!.message).toContain("3 of 3 webhooks");

      // One webhook per URL, however it is spelled: a new one, or one changed to another's URL.
      await bob()("DELETE", `/v1/webhooks/${made[2]!.id}`);
      const again = await bob()("POST", "/v1/webhooks", { url: url(0).replace("http://127.0.0.1:", "HTTP://127.0.0.1:"), events: ["env.ready"] });
      expect([again.status, again.body.error?.code]).toEqual([409, "conflict"]);
      expect((await bob()("PATCH", `/v1/webhooks/${made[1]!.id}`, { url: url(0) })).status).toBe(409);
      expect((await bob()("PATCH", `/v1/webhooks/${made[1]!.id}`, { url: url(1) })).status).toBe(200);
      // Another owner may use the same URL.
      expect((await limited.as(TOKENS.alice)("POST", "/v1/webhooks", { url: url(0), events: ["env.deleted"] })).status).toBe(201);

      // One event, one POST per webhook of bob's: two here, not one per copy of the URL.
      await limited.broker.webhooks.emit("bob", "env.deleted", { environment: { envId: "env-s4" } });
      await limited.broker.webhooks.deliverDue(100);
      expect(victim.got).toHaveLength(2);

      // Tests: two a minute per webhook, then 429 with when to try again.
      for (let n = 0; n < 2; n++) expect((await bob()("POST", `/v1/webhooks/${made[0]!.id}:test`)).status).toBe(200);
      const third = await fetch(`${limited.url}/v1/webhooks/${made[0]!.id}:test`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.bob}` } });
      expect(third.status).toBe(429);
      expect(((await third.json()) as { error: { code: string; retryable: boolean } }).error).toMatchObject({ code: "quota_exceeded", retryable: true });
      expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(victim.got).toHaveLength(4);
    } finally {
      await limited.close();
      await victim.close();
    }
  });

  it("stop while a webhook is paused, retries already waiting included, and go on once it is enabled again (S2)", async () => {
    const failing = await receiver((_req, res) => res.writeHead(500).end());
    try {
      const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: failing.url, events: ["env.deleted"] })).body;
      const store = broker.broker.store;
      await store.insertDeliveries([{ id: "whd-s2", webhookId: hook.id, eventId: "evt-s2", type: "env.deleted", payload: "{}" }], now());
      await broker.broker.webhooks.deliverDue(100);
      expect(failing.got).toEqual(["whd-s2"]);
      expect((await alice()<Webhook>("PATCH", `/v1/webhooks/${hook.id}`, { enabled: false })).body.enabled).toBe(false);
      // Its retry is due now.
      await store.db.query("update webhook_deliveries set next_at = now() - interval '1 second' where id = 'whd-s2'");
      await broker.broker.webhooks.deliverDue(100);
      expect(failing.got).toEqual(["whd-s2"]);
      expect(await store.getDelivery(hook.id, "whd-s2")).toMatchObject({ state: "pending", attempts: 1 });
      // Paused, an explicit test still goes.
      expect((await alice()<WebhookDelivery>("POST", `/v1/webhooks/${hook.id}:test`)).body).toMatchObject({ type: "webhook.test", state: "failed" });
      expect(failing.got).toHaveLength(2);

      expect((await alice()<Webhook>("PATCH", `/v1/webhooks/${hook.id}`, { enabled: true })).body.enabled).toBe(true);
      await broker.broker.webhooks.deliverDue(100);
      expect(failing.got.filter((id) => id === "whd-s2")).toHaveLength(2);
      await alice()("DELETE", `/v1/webhooks/${hook.id}`);
    } finally {
      await failing.close();
    }
  });
});
