import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import type { Webhook, WebhookCreated, WebhookDelivery } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { BrokerConfig } from "../config.ts";
import { testBroker, TOKENS } from "../testkit.ts";
import { MAX_ATTEMPTS, Webhooks } from "./webhooks.ts";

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

      // Another admin cannot enable what bob made: its URL is his (round 2, 3).
      const refused = await alice()<{ error: { code: string; message: string } }>("PATCH", `/v1/webhooks/${demoted.id}`, { enabled: true });
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toContain("make a webhook for that URL yourself");
      // An admin again, bob enables one of his; then removed from the org: it is paused once more, and the one still
      // paused takes the newer reason, so nobody is told only the older one.
      expect((await alice()("POST", "/v1/orgs/s3org/members", { user: "bob", role: "admin" })).status).toBeLessThan(300);
      expect((await bob()<Webhook>("PATCH", `/v1/webhooks/${left.id}`, { enabled: true })).body.enabled).toBe(true);
      expect((await alice()("DELETE", "/v1/orgs/s3org/members/bob")).status).toBe(200);
      expect((await alice()<{ items: Webhook[] }>("GET", "/v1/webhooks")).body.items.filter((hook) => hook.createdBy === "bob").map((hook) => [hook.id, hook.enabled, hook.paused?.reason]))
        .toEqual([[left.id, false, "maker_left"], [demoted.id, false, "maker_left"]]);
      // An event for the org goes to alice's webhook, not to bob's.
      await broker.broker.webhooks.emit("org:s3org", "env.deleted", { environment: { envId: "env-s3" } });
      await broker.broker.webhooks.deliverDue(100);
      const sent = (await broker.broker.store.db.query<{ webhook_id: string }>("select webhook_id from webhook_deliveries where event_id in (select event_id from webhook_deliveries where webhook_id = $1)", [alices.id])).rows.map((row) => row.webhook_id);
      expect(sent).toEqual([alices.id]);
      expect(bobs.got).toHaveLength(1);

      // Still refused once bob is gone; an admin who checked the URL makes it theirs instead, and the org's events go.
      expect((await alice()("PATCH", `/v1/webhooks/${left.id}`, { enabled: true })).status).toBe(409);
      expect((await alice()("DELETE", `/v1/webhooks/${left.id}`)).status).toBe(200);
      const taken = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${bobs.url}?left`, events: ["env.deleted"], org: "s3org" })).body;
      expect((await alice()<Webhook>("GET", `/v1/webhooks/${taken.id}`)).body).toMatchObject({ createdBy: "alice", enabled: true });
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

/** A receiver that answers after `ms` and notes, per webhook, how many of its requests were open at once. */
async function slowReceiver(ms: number) {
  const got: string[] = [];
  const open = new Map<string, number>();
  let most = 0;
  const server = createServer((req, res) => {
    const hook = String(req.headers["x-hangar-webhook"]);
    open.set(hook, (open.get(hook) ?? 0) + 1);
    most = Math.max(most, open.get(hook)!);
    req.resume();
    req.on("end", () => {
      got.push(String(req.headers["x-hangar-delivery"]));
      setTimeout(() => (open.set(hook, open.get(hook)! - 1), res.writeHead(200).end()), ms);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    got,
    most: () => most,
    close: () => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))),
  };
}

describe("webhook deliveries, review round 2", () => {
  it("count redeliveries with tests against the owner's limit, never send a test again, and know a URL however it is spelled (round 2, 1-2)", async () => {
    const limited = await testBroker({
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
      config: { webhooks: { allowPrivate: ["127.0.0.1/32"], testsPerMinute: 3 } },
    });
    const victim = await receiver((_req, res) => res.writeHead(404).end());
    try {
      const bob = () => limited.as(TOKENS.bob);
      const a = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: `${victim.url}?a`, events: ["env.deleted"] })).body;
      const b = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: `${victim.url}?b`, events: ["env.deleted"] })).body;
      const test = await bob()<WebhookDelivery>("POST", `/v1/webhooks/${a.id}:test`);
      expect(test.body).toMatchObject({ state: "failed", type: "webhook.test", statusCode: 404 });
      // A test delivery is not sent again: a new test is, under the limit.
      const again = await bob()<{ error: { code: string; message: string; retryable: boolean } }>("POST", `/v1/webhooks/${a.id}/deliveries/${test.body.id}:redeliver`);
      expect([again.status, again.body.error.code, again.body.error.retryable]).toEqual([409, "conflict", false]);
      expect(again.body.error.message).toContain("is a test");
      // An event that failed, redelivered: it counts with the tests, on any of the owner's webhooks.
      await limited.broker.webhooks.emit("bob", "env.deleted", { environment: { envId: "env-r2" } });
      await limited.broker.webhooks.deliverDue(100);
      const waiting = (await bob()<{ items: WebhookDelivery[] }>("GET", `/v1/webhooks/${b.id}/deliveries`)).body.items.find((each) => each.type === "env.deleted")!;
      expect(waiting.state).toBe("pending");
      expect((await bob()("POST", `/v1/webhooks/${b.id}/deliveries/${waiting.id}:redeliver`)).status).toBe(200);
      expect((await bob()("POST", `/v1/webhooks/${b.id}:test`)).status).toBe(200);
      const posts = victim.got.length;
      for (let n = 0; n < 10; n++) {
        const refused = await bob()<{ error: { code: string } }>("POST", `/v1/webhooks/${b.id}/deliveries/${waiting.id}:redeliver`);
        expect([refused.status, refused.body.error.code]).toEqual([429, "quota_exceeded"]);
      }
      expect((await bob()("POST", `/v1/webhooks/${a.id}:test`)).status).toBe(429);
      expect(victim.got).toHaveLength(posts);
      // Another owner has a limit of their own.
      const carols = (await limited.as(TOKENS.alice)<WebhookCreated>("POST", "/v1/webhooks", { url: `${victim.url}?c`, events: ["env.deleted"] })).body;
      expect((await limited.as(TOKENS.alice)("POST", `/v1/webhooks/${carols.id}:test`)).status).toBe(200);

      // One URL however it is spelled: case, `.` segments, an empty `?`, doubled slashes. Another query is another URL.
      const base = victim.url.replace("/hook", "/r2");
      const spellings = [`${base}/seq`, `${base.replace("http://", "HTTP://")}/seq`, `${base}/seq?`, `${base}/./seq`, `${base}//seq`];
      const statuses: number[] = [];
      for (const url of spellings) statuses.push((await limited.as(TOKENS.alice)("POST", "/v1/webhooks", { url, events: ["env.ready"] })).status);
      expect(statuses).toEqual([201, 409, 409, 409, 409]);
      const taken = await limited.as(TOKENS.alice)<{ error: { retryable: boolean } }>("POST", "/v1/webhooks", { url: `${base}//seq`, events: ["env.ready"] });
      expect(taken.body.error.retryable).toBe(false);
      expect((await limited.as(TOKENS.alice)("POST", "/v1/webhooks", { url: `${base}/seq?x=1`, events: ["env.ready"] })).status).toBe(201);
    } finally {
      await limited.close();
      await victim.close();
    }
  });

  it("tell an org's admins its maker left even when it was paused already, for failing or by them, and stay paused (round 2, 3)", async () => {
    const failing = await receiver((_req, res) => res.writeHead(503).end());
    const bob = () => broker.as(TOKENS.bob);
    try {
      expect((await alice()("POST", "/v1/orgs", { slug: "r2org", name: "R2" })).status).toBe(201);
      expect((await alice()("POST", "/v1/orgs/r2org/members", { user: "bob", role: "admin" })).status).toBeLessThan(300);
      const gone = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: `${failing.url}?gone`, events: ["env.ready"], org: "r2org" })).body;
      const own = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: `${failing.url}?own`, events: ["env.ready"], org: "r2org" })).body;
      // Three events that failed every attempt pause one; bob pauses the other himself.
      const store = broker.broker.store;
      for (let n = 0; n < 3; n++) {
        await store.insertDeliveries([{ id: `whd-r2m-${n}`, webhookId: gone.id, eventId: `evt-r2m-${n}`, type: "env.ready", payload: "{}" }], now());
        await store.db.query("update webhook_deliveries set attempts = $2 where id = $1", [`whd-r2m-${n}`, MAX_ATTEMPTS - 1]);
        await broker.broker.webhooks.deliverDue(100);
      }
      expect((await alice()<Webhook>("GET", `/v1/webhooks/${gone.id}`)).body.paused?.reason).toBe("failing");
      expect((await bob()<Webhook>("PATCH", `/v1/webhooks/${own.id}`, { enabled: false })).body).toMatchObject({ enabled: false });

      // bob leaves: both say so, whatever paused them before.
      expect((await alice()("DELETE", "/v1/orgs/r2org/members/bob")).status).toBe(200);
      for (const hook of [gone, own]) {
        const read = (await alice()<Webhook>("GET", `/v1/webhooks/${hook.id}`)).body;
        expect(read).toMatchObject({ enabled: false, createdBy: "bob", paused: { reason: "maker_left" } });
        expect(read.paused!.message).toContain("bob, who made it, left the org");
        // An admin told only that it was failing would have enabled it: now that is refused.
        const enable = await alice()<{ error: { code: string } }>("PATCH", `/v1/webhooks/${hook.id}`, { enabled: true });
        expect([enable.status, enable.body.error.code]).toEqual([409, "conflict"]);
      }
      // And nothing goes to bob's URLs.
      const posts = failing.got.length;
      await broker.broker.webhooks.emit("org:r2org", "env.ready", { environment: { envId: "env-r2m" } });
      await broker.broker.webhooks.deliverDue(100);
      expect(failing.got).toHaveLength(posts);
    } finally {
      await failing.close();
    }
  });

  it("forget the secret a rotation replaced once its overlap is over", async () => {
    const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: "http://127.0.0.1:9/r2-rotated", events: ["env.ready"] })).body;
    const rotated = (await alice()<Webhook>("POST", `/v1/webhooks/${hook.id}:rotate`)).body;
    expect(rotated.previousSecretExpiresAt).toBeString();
    const store = broker.broker.store;
    const kept = async () => (await store.db.query<{ kept: boolean }>("select previous_secret is not null as kept from webhooks where id = $1", [hook.id])).rows[0]!.kept;
    await broker.broker.webhooks.deliverDue(10);
    expect(await kept()).toBe(true);
    await store.db.query("update webhooks set previous_until = now() - interval '1 minute' where id = $1", [hook.id]);
    await broker.broker.webhooks.deliverDue(10);
    expect(await kept()).toBe(false);
    expect((await alice()<Webhook>("GET", `/v1/webhooks/${hook.id}`)).body).not.toHaveProperty("previousSecretExpiresAt");
    await alice()("DELETE", `/v1/webhooks/${hook.id}`);
  });

  it("go to a webhook one at a time and in order, with three brokers sending (round 2, ordering)", async () => {
    const slow = await slowReceiver(200);
    try {
      const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${slow.url}?r2-order`, events: ["env.ready"] })).body;
      const store = broker.broker.store;
      for (let n = 0; n < 4; n++) await store.insertDeliveries([{ id: `whd-r2o-${n}`, webhookId: hook.id, eventId: `evt-r2o-${n}`, type: "env.ready", payload: "{}" }], now());
      const other = () => new Webhooks({ store, audited: (async (_user: string, _action: string, run: () => unknown) => run()) as never, orgs: broker.broker.orgs, now: Date.now, logger: silentLogger, allowPrivate: ["127.0.0.1/32"], timeoutMs: TIMEOUT_MS });
      const brokers = [broker.broker.webhooks, other(), other()];
      for (let round = 0; round < 10 && slow.got.length < 4; round++) await Promise.all(brokers.map((each) => each.deliverDue(100)));
      expect(slow.got).toEqual(["whd-r2o-0", "whd-r2o-1", "whd-r2o-2", "whd-r2o-3"]);
      expect(slow.most()).toBe(1);
      await alice()("DELETE", `/v1/webhooks/${hook.id}`);
    } finally {
      await slow.close();
    }
  });
});

describe("webhook deliveries, review round 3", () => {
  it("keep the maker's reason when an admin pauses a maker-paused webhook, so pausing then enabling is refused too (round 3, 1)", async () => {
    const bob = () => broker.as(TOKENS.bob);
    expect((await alice()("POST", "/v1/orgs", { slug: "r3org", name: "R3" })).status).toBe(201);
    expect((await alice()("POST", "/v1/orgs/r3org/members", { user: "bob", role: "admin" })).status).toBeLessThan(300);
    const left = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: "http://127.0.0.1:9/r3?left", events: ["env.ready"], org: "r3org" })).body;
    const demoted = (await bob()<WebhookCreated>("POST", "/v1/webhooks", { url: "http://127.0.0.1:9/r3?demoted", events: ["env.ready"], org: "r3org" })).body;
    expect((await alice()("POST", "/v1/orgs/r3org/members", { user: "bob", role: "member" })).status).toBeLessThan(300);
    expect((await alice()<Webhook>("GET", `/v1/webhooks/${demoted.id}`)).body.paused?.reason).toBe("maker_not_admin");
    for (const hook of [left, demoted]) {
      const paused = await alice()<Webhook>("PATCH", `/v1/webhooks/${hook.id}`, { enabled: false });
      expect([paused.status, paused.body.enabled, paused.body.paused?.reason]).toEqual([200, false, "maker_not_admin"]);
      const enable = await alice()<{ error: { code: string; retryable: boolean } }>("PATCH", `/v1/webhooks/${hook.id}`, { enabled: true });
      expect([enable.status, enable.body.error.code, enable.body.error.retryable]).toEqual([409, "conflict", false]);
    }
    expect((await alice()("DELETE", "/v1/orgs/r3org/members/bob")).status).toBe(200);
    const paused = await alice()<Webhook>("PATCH", `/v1/webhooks/${left.id}`, { enabled: false });
    expect([paused.status, paused.body.paused?.reason]).toEqual([200, "maker_left"]);
    expect((await alice()("PATCH", `/v1/webhooks/${left.id}`, { enabled: true })).status).toBe(409);
    expect((await alice()<Webhook>("GET", `/v1/webhooks/${left.id}`)).body).toMatchObject({ enabled: false, paused: { reason: "maker_left" } });
    // Its maker, an admin again, may still enable it.
    expect((await alice()("POST", "/v1/orgs/r3org/members", { user: "bob", role: "admin" })).status).toBeLessThan(300);
    const back = await bob()<Webhook>("PATCH", `/v1/webhooks/${left.id}`, { enabled: true });
    expect([back.status, back.body.enabled]).toEqual([200, true]);
    expect(back.body).not.toHaveProperty("paused");
  });

  it("refuse to redeliver a delivery another broker is sending, saying to try again (round 3, 2)", async () => {
    const slow = await slowReceiver(800);
    try {
      const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${slow.url}?r3-busy`, events: ["env.ready"] })).body;
      const store = broker.broker.store;
      await store.insertDeliveries([{ id: "whd-r3-busy", webhookId: hook.id, eventId: "evt-r3-busy", type: "env.ready", payload: "{}" }], now());
      const other = new Webhooks({ store, audited: (async (_user: string, _action: string, run: () => unknown) => run()) as never, orgs: broker.broker.orgs, now: Date.now, logger: silentLogger, allowPrivate: ["127.0.0.1/32"], timeoutMs: TIMEOUT_MS });
      const pass = other.deliverDue(10);
      for (let n = 0; n < 50 && !slow.got.length; n++) await sleep(20);
      const busy = await alice()<{ error: { code: string; message: string; retryable: boolean } }>("POST", `/v1/webhooks/${hook.id}/deliveries/whd-r3-busy:redeliver`);
      expect([busy.status, busy.body.error.code, busy.body.error.retryable]).toEqual([409, "conflict", true]);
      expect(busy.body.error.message).toContain("being sent now");
      await pass;
      expect(slow.got).toEqual(["whd-r3-busy"]);
      expect(slow.most()).toBe(1);
      expect((await store.getDelivery(hook.id, "whd-r3-busy"))?.state).toBe("delivered");
      await alice()("DELETE", `/v1/webhooks/${hook.id}`);
    } finally {
      await slow.close();
    }
  });

  it("let go of a delivery taken for a webhook paused before it was sent, so it goes once enabled (round 3, 3)", async () => {
    const ok = await receiver((_req, res) => res.writeHead(204).end());
    try {
      const hook = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${ok.url}?r3-paused`, events: ["env.ready"] })).body;
      const store = broker.broker.store;
      await store.insertDeliveries([{ id: "whd-r3-paused", webhookId: hook.id, eventId: "evt-r3-paused", type: "env.ready", payload: "{}" }], now());
      // A store that reads the webhook as paused, as if it was paused between the take and the attempt.
      const pausedView = new Proxy(store, {
        get: (target, key) => (key === "getWebhook" ? async (id: string) => ({ ...(await target.getWebhook(id))!, enabled: false }) : typeof Reflect.get(target, key) === "function" ? Reflect.get(target, key).bind(target) : Reflect.get(target, key)),
      });
      const other = new Webhooks({ store: pausedView, audited: (async (_user: string, _action: string, run: () => unknown) => run()) as never, orgs: broker.broker.orgs, now: Date.now, logger: silentLogger, allowPrivate: ["127.0.0.1/32"], timeoutMs: TIMEOUT_MS });
      expect(await other.deliverDue(10)).toMatchObject({ paused: 1 });
      const held = (await store.db.query<{ held: boolean }>("select held_until is not null as held from webhook_deliveries where id = 'whd-r3-paused'")).rows[0]!.held;
      expect(held).toBe(false);
      await broker.broker.webhooks.deliverDue(10);
      expect(ok.got).toEqual(["whd-r3-paused"]);
      await alice()("DELETE", `/v1/webhooks/${hook.id}`);
    } finally {
      await ok.close();
    }
  });
});
