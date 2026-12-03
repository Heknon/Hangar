import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ApiToken, Environment, Webhook, WebhookCreated, WebhookDelivery, WebhookPayload } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { Policy } from "@hangar/protocol";
import { testBroker, testPolicy, TOKENS } from "../testkit.ts";
import { backoffMs, MAX_ATTEMPTS, webhookSignature } from "./webhooks.ts";

/** A receiver on this machine: what it was sent, and the status it answers with. */
interface Receiver {
  url: string;
  got: { path: string; headers: IncomingHttpHeaders; body: string }[];
  status: number;
  close(): Promise<void>;
}

async function receiver(): Promise<Receiver> {
  const got: Receiver["got"] = [];
  const state = { status: 200 };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      got.push({ path: req.url ?? "", headers: req.headers, body });
      res.writeHead(state.status).end("ok");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hooks/hangar?team=ops`,
    got,
    get status() {
      return state.status;
    },
    set status(value: number) {
      state.status = value;
    },
    close: () => new Promise((done) => server.close(() => done())),
  };
}

/** What a receiver does with a delivery: the signature checked against the secret (any v1=), within five minutes. */
function verify(secret: string, header: string | undefined, body: string, nowSeconds: number): boolean {
  const parts = (header ?? "").split(",").map((part) => part.split("=", 2) as [string, string]);
  const t = Number(parts.find(([key]) => key === "t")?.[1]);
  const given = parts.filter(([key]) => key === "v1").map(([, value]) => Buffer.from(value));
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > 300 || !given.length) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex"));
  return given.some((each) => expected.length === each.length && timingSafeEqual(expected, each));
}

/** How many v1= a signature header has. */
const signatures = (header: unknown) => String(header).split(",").filter((part) => part.startsWith("v1=")).length;

let clock = Date.parse("2026-12-01T10:00:00Z");
let broker: Awaited<ReturnType<typeof testBroker>>;
let hooks: Receiver;
const alice = () => broker.as(TOKENS.alice);
const bob = () => broker.as(TOKENS.bob);

async function until<T>(what: string, check: () => T | undefined | Promise<T | undefined>, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const payloads = () => hooks.got.map((each) => JSON.parse(each.body) as WebhookPayload);

beforeAll(async () => {
  hooks = await receiver();
  broker = await testBroker({
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    now: () => clock,
    config: { webhooks: { allowPrivate: ["127.0.0.1/32"] } },
  });
});

afterAll(async () => {
  await broker.close();
  await hooks.close();
});

describe("webhooks", () => {
  it("are made, listed, changed and removed by their owner, the secret shown once and stored encrypted", async () => {
    const made = await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["env.ready", "env.ready", "env.deleted"], description: "CI notifier" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ owner: "alice", url: hooks.url, events: ["env.ready", "env.deleted"], description: "CI notifier", enabled: true });
    expect(made.body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const stored = (await broker.broker.store.db.query<{ secret: string }>("select secret from webhooks where id = $1", [made.body.id])).rows[0]!.secret;
    expect(stored).not.toContain(made.body.secret);
    expect(await broker.broker.store.webhookSecret(made.body.id)).toBe(made.body.secret);

    const listed = await alice()<{ items: Webhook[] }>("GET", "/v1/webhooks");
    expect(listed.body.items.map((hook) => hook.id)).toContain(made.body.id);
    expect(JSON.stringify(listed.body)).not.toContain(made.body.secret);
    expect((await alice()<Webhook>("GET", `/v1/webhooks/${made.body.id}`)).body).not.toHaveProperty("secret");

    const changed = await alice()<Webhook>("PATCH", `/v1/webhooks/${made.body.id}`, { events: ["env.failed"], enabled: false });
    expect(changed.body).toMatchObject({ events: ["env.failed"], enabled: false, description: "CI notifier" });
    const rotated = await alice()<WebhookCreated>("POST", `/v1/webhooks/${made.body.id}:rotate`);
    expect(rotated.body.secret).not.toBe(made.body.secret);
    expect(await broker.broker.store.webhookSecret(made.body.id)).toBe(rotated.body.secret);

    // Someone else's is not there to them, whatever they try.
    for (const [method, path] of [["GET", `/v1/webhooks/${made.body.id}`], ["DELETE", `/v1/webhooks/${made.body.id}`], ["POST", `/v1/webhooks/${made.body.id}:test`], ["GET", `/v1/webhooks/${made.body.id}/deliveries`]] as const) {
      expect((await bob()(method, path)).status, `${method} ${path}`).toBe(404);
    }
    expect((await bob()<{ items: Webhook[] }>("GET", "/v1/webhooks")).body.items).toEqual([]);
    expect((await alice()("DELETE", `/v1/webhooks/${made.body.id}`)).status).toBe(200);
    expect((await alice()("GET", `/v1/webhooks/${made.body.id}`)).status).toBe(404);
  });

  it("refuses URLs with credentials or a fragment, other schemes, and unknown events", async () => {
    for (const body of [
      { url: "https://user:pass@hooks.example.test/", events: ["env.ready"] },
      { url: "https://hooks.example.test/#x", events: ["env.ready"] },
      { url: "ftp://hooks.example.test/", events: ["env.ready"] },
      { url: "https://hooks.example.test/", events: ["env.exploded"] },
      { url: "https://hooks.example.test/", events: [] },
    ]) {
      const response = await alice()("POST", "/v1/webhooks", body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("tell an environment's owner it is ready, paused, resumed, snapshotted and deleted, signed with a timestamp", async () => {
    hooks.got.length = 0;
    const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["env.ready", "env.paused", "env.resumed", "env.deleted"] })).body;
    const created = (await alice()<Environment>("POST", "/v1/environments", { template: "default", name: "hook-target" })).body;
    await until("ready", async () => (await alice()<Environment>("GET", `/v1/environments/${created.envId}`)).body.state === "ready");
    await until("env.ready delivered", () => payloads().find((p) => p.type === "env.ready"));
    expect((await alice()("POST", `/v1/environments/${created.envId}:pause`, {})).status).toBe(202);
    await until("env.paused delivered", () => payloads().find((p) => p.type === "env.paused"));
    expect((await alice()("POST", `/v1/environments/${created.envId}:resume`, {})).status).toBe(202);
    await until("resumed", async () => (await alice()<Environment>("GET", `/v1/environments/${created.envId}`)).body.state === "ready");
    await until("env.resumed delivered", () => payloads().find((p) => p.type === "env.resumed"));
    expect((await alice()("DELETE", `/v1/environments/${created.envId}`)).status).toBe(200);
    await until("env.deleted delivered", () => payloads().find((p) => p.type === "env.deleted"));

    expect(payloads().map((p) => p.type)).toEqual(["env.ready", "env.paused", "env.resumed", "env.deleted"]);
    const paused = payloads().find((p) => p.type === "env.paused")!;
    expect(paused).toMatchObject({ owner: "alice", data: { environment: { envId: created.envId, name: "hook-target", owner: "alice" }, level: expect.any(String) } });
    expect(payloads().find((p) => p.type === "env.deleted")!.data).toMatchObject({ reason: "user" });
    for (const each of hooks.got) {
      expect(each.path).toBe("/hooks/hangar?team=ops");
      expect(each.headers["content-type"]).toBe("application/json");
      expect(each.headers["x-hangar-event"]).toBe((JSON.parse(each.body) as WebhookPayload).type);
      expect(each.headers["x-hangar-webhook"]).toBe(made.id);
      expect(each.headers["x-hangar-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      expect(verify(made.secret, each.headers["x-hangar-signature"] as string, each.body, Math.floor(clock / 1000))).toBe(true);
      // Five minutes on, the same delivery replayed is refused; a body changed by one byte is refused at once.
      expect(verify(made.secret, each.headers["x-hangar-signature"] as string, each.body, Math.floor(clock / 1000) + 301)).toBe(false);
      expect(verify(made.secret, each.headers["x-hangar-signature"] as string, `${each.body} `, Math.floor(clock / 1000))).toBe(false);
      expect(each.body).not.toContain(made.secret);
    }
    const log = (await alice()<{ items: WebhookDelivery[] }>("GET", `/v1/webhooks/${made.id}/deliveries`)).body.items;
    expect(log.map((d) => [d.type, d.state, d.attempts, d.statusCode])).toEqual([
      ["env.deleted", "delivered", 1, 200],
      ["env.resumed", "delivered", 1, 200],
      ["env.paused", "delivered", 1, 200],
      ["env.ready", "delivered", 1, 200],
    ]);
    expect((await alice()<Webhook>("GET", `/v1/webhooks/${made.id}`)).body.lastDelivery).toMatchObject({ state: "delivered", statusCode: 200 });
    await alice()("DELETE", `/v1/webhooks/${made.id}`);
  });

  it("retry with exponential backoff for a day, then give up; a failed one can be sent again", async () => {
    hooks.got.length = 0;
    hooks.status = 503;
    const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["env.deleted"] })).body;
    const env = (await alice()<Environment>("POST", "/v1/environments", { template: "default", name: "hook-retry" })).body;
    await alice()("DELETE", `/v1/environments/${env.envId}`);
    const first = await until("the first attempt", async () => (await alice()<{ items: WebhookDelivery[] }>("GET", `/v1/webhooks/${made.id}/deliveries`)).body.items.find((d) => d.attempts === 1));
    expect(first).toMatchObject({ state: "pending", statusCode: 503, error: "status", nextAttemptAt: new Date(clock + backoffMs(1)).toISOString() });
    // Not again before its time.
    await broker.broker.webhooks.deliverDue(100);
    expect(hooks.got.length).toBe(1);
    let waited = 0;
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      clock += backoffMs(attempt);
      waited += backoffMs(attempt);
      await broker.broker.webhooks.deliverDue(100);
    }
    expect(hooks.got.length).toBe(MAX_ATTEMPTS);
    // The waits double from 30 seconds to at most six hours, and add up to a little over a day.
    expect([backoffMs(1), backoffMs(2), backoffMs(3), backoffMs(12), backoffMs(13)]).toEqual([30_000, 60_000, 120_000, 6 * 3600_000, 6 * 3600_000]);
    expect(waited).toBeGreaterThan(24 * 3600_000);
    expect(waited).toBeLessThan(30 * 3600_000);
    const [gaveUp] = (await alice()<{ items: WebhookDelivery[] }>("GET", `/v1/webhooks/${made.id}/deliveries`)).body.items;
    expect(gaveUp).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS, statusCode: 503 });
    expect(gaveUp).not.toHaveProperty("nextAttemptAt");
    clock += 24 * 3600_000;
    await broker.broker.webhooks.deliverDue(100);
    expect(hooks.got.length).toBe(MAX_ATTEMPTS);
    // Every attempt carried the same event id, so the receiver can tell a repeat.
    expect(new Set(payloads().map((p) => p.id)).size).toBe(1);

    hooks.status = 200;
    const again = await alice()<WebhookDelivery>("POST", `/v1/webhooks/${made.id}/deliveries/${gaveUp!.id}:redeliver`);
    expect(again.body).toMatchObject({ state: "delivered", attempts: 1, statusCode: 200 });
    expect((await alice()("POST", `/v1/webhooks/${made.id}/deliveries/${gaveUp!.id}:redeliver`)).status).toBe(409);
    await alice()("DELETE", `/v1/webhooks/${made.id}`);
  });

  it("after a rotation, sign with the new secret and the old one for a day, then the new one only", async () => {
    hooks.got.length = 0;
    hooks.status = 200;
    const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${hooks.url}&rotate`, events: ["env.ready"] })).body;
    const rotated = (await alice()<WebhookCreated>("POST", `/v1/webhooks/${made.id}:rotate`)).body;
    expect(rotated.previousSecretExpiresAt).toBe(new Date(clock + 24 * 3600_000).toISOString());
    await alice()("POST", `/v1/webhooks/${made.id}:test`);
    const during = hooks.got.at(-1)!;
    const now = () => Math.floor(clock / 1000);
    expect(signatures(during.headers["x-hangar-signature"])).toBe(2);
    // New first, then old: a receiver holding either accepts it.
    expect(String(during.headers["x-hangar-signature"]).split(",")[1]).toBe(webhookSignature(rotated.secret, now(), during.body).split(",")[1]);
    for (const secret of [rotated.secret, made.secret]) expect(verify(secret, during.headers["x-hangar-signature"] as string, during.body, now())).toBe(true);
    // A rotation during the overlap keeps only the secret it replaced: the first one stops.
    clock += 24 * 3600_000 + 1000;
    expect((await alice()<Webhook>("GET", `/v1/webhooks/${made.id}`)).body).not.toHaveProperty("previousSecretExpiresAt");
    await alice()("POST", `/v1/webhooks/${made.id}:test`);
    const after = hooks.got.at(-1)!;
    expect(signatures(after.headers["x-hangar-signature"])).toBe(1);
    expect(verify(rotated.secret, after.headers["x-hangar-signature"] as string, after.body, now())).toBe(true);
    expect(verify(made.secret, after.headers["x-hangar-signature"] as string, after.body, now())).toBe(false);
    await alice()("DELETE", `/v1/webhooks/${made.id}`);
  });

  it("pause themselves after three events in a row fail every attempt, saying so, until enabled again", async () => {
    const failing = await receiver();
    failing.status = 503;
    try {
      const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: failing.url, events: ["zone.released"] })).body;
      /** One event, all its attempts: a day and a bit of retries. */
      const event = async () => {
        await broker.broker.webhooks.emit("alice", "zone.released", { n: failing.got.length });
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          await broker.broker.webhooks.deliverDue(100);
          clock += 7 * 3600_000;
        }
      };
      const hook = async () => (await alice()<Webhook>("GET", `/v1/webhooks/${made.id}`)).body;
      await event();
      await event();
      // One delivered in between starts the count over.
      failing.status = 200;
      await event();
      failing.status = 503;
      await event();
      await event();
      expect(await hook()).toMatchObject({ enabled: true });
      expect(failing.got.length).toBe(4 * MAX_ATTEMPTS + 1);
      await event();
      const paused = await hook();
      expect(paused).toMatchObject({ enabled: false, paused: { reason: "failing" } });
      expect(paused.paused!.message).toContain(`3 events in a row could not be delivered, each tried ${MAX_ATTEMPTS} times`);
      // Paused: no more deliveries, for new events or old.
      const sent = failing.got.length;
      await event();
      expect(failing.got.length).toBe(sent);
      // Enabled again: the pause and the count are gone.
      failing.status = 200;
      expect((await alice()<Webhook>("PATCH", `/v1/webhooks/${made.id}`, { enabled: true })).body).not.toHaveProperty("paused");
      expect((await broker.broker.store.getWebhook(made.id))!.failedInARow).toBe(0);
      await alice()("DELETE", `/v1/webhooks/${made.id}`);
    } finally {
      await failing.close();
    }
  });

  it("send a test delivery whatever the filter, and say what came of it", async () => {
    hooks.got.length = 0;
    const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["zone.approved"], enabled: false })).body;
    const tested = await alice()<WebhookDelivery>("POST", `/v1/webhooks/${made.id}:test`);
    expect(tested.body).toMatchObject({ type: "webhook.test", state: "delivered", statusCode: 200, attempts: 1 });
    expect(payloads()[0]).toMatchObject({ type: "webhook.test", owner: "alice", data: { webhook: made.id } });
    hooks.status = 500;
    // A test is not retried: it says at once what the receiver answered.
    expect((await alice()<WebhookDelivery>("POST", `/v1/webhooks/${made.id}:test`)).body).toMatchObject({ state: "failed", statusCode: 500, error: "status" });
    hooks.status = 200;
    await alice()("DELETE", `/v1/webhooks/${made.id}`);
  });

  it("are an org's admins' to manage, and get the org's events, not its members' own", async () => {
    hooks.got.length = 0;
    await alice()("POST", "/v1/orgs", { slug: "hookorg", name: "Hook org" });
    await alice()("POST", "/v1/orgs/hookorg/members", { user: "bob" });
    expect((await bob()("POST", "/v1/webhooks", { url: hooks.url, events: ["env.ready"], org: "hookorg" })).status).toBe(403);
    const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["env.ready", "env.deleted"], org: "hookorg" })).body;
    expect(made).toMatchObject({ owner: "hookorg", org: "hookorg" });
    // A plain member neither sees nor runs it.
    expect((await bob()<{ items: Webhook[] }>("GET", "/v1/webhooks")).body.items).toEqual([]);
    expect((await bob()("GET", `/v1/webhooks/${made.id}`)).status).toBe(403);
    const env = (await bob()<Environment>("POST", "/v1/environments", { template: "default", name: "org-hooked", org: "hookorg" })).body;
    await until("ready", async () => (await bob()<Environment>("GET", `/v1/environments/${env.envId}`)).body.state === "ready");
    const ready = await until("the org's env.ready", () => payloads().find((p) => p.type === "env.ready"));
    expect(ready).toMatchObject({ owner: "hookorg", org: "hookorg", data: { environment: { envId: env.envId, owner: "hookorg", org: "hookorg" } } });
    // Deleting the org deletes its webhooks.
    await bob()("DELETE", `/v1/environments/${env.envId}`);
    expect((await alice()("DELETE", "/v1/orgs/hookorg")).status).toBe(200);
    expect(await broker.broker.store.getWebhook(made.id)).toBeUndefined();
  });

  it("are not made for an org by the deployment's admin unless they are one of its admins (E6)", async () => {
    const root = () => broker.as(TOKENS.root);
    await root()("GET", "/v1/me");
    await alice()("POST", "/v1/orgs", { slug: "e6org", name: "E6" });
    const outside = await root()<WebhookCreated>("POST", "/v1/webhooks", { url: `${hooks.url}&e6`, events: ["env.ready"], org: "e6org" });
    const code = (response: { body: unknown }) => (response.body as { error?: { code?: string } }).error?.code;
    expect([outside.status, code(outside)]).toEqual([404, "not_found"]);
    expect((await broker.broker.store.webhooksOf(["org:e6org"])).length).toBe(0);
    // A plain member who is the deployment's admin is still a plain member here.
    await alice()("POST", "/v1/orgs/e6org/members", { user: "root" });
    const member = await root()<WebhookCreated>("POST", "/v1/webhooks", { url: `${hooks.url}&e6`, events: ["env.ready"], org: "e6org" });
    expect([member.status, code(member)]).toEqual([403, "forbidden"]);
    const made = (await alice()<WebhookCreated>("POST", "/v1/webhooks", { url: `${hooks.url}&e6`, events: ["env.ready"], org: "e6org" })).body;
    expect((await root()("DELETE", `/v1/webhooks/${made.id}`)).status).toBe(403);
    await alice()("DELETE", "/v1/orgs/e6org");
  });

  it("are a webhooks:manage token's, and no narrower one's", async () => {
    const manage = (await alice()<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "hooks", scopes: ["webhooks:manage"] })).body.token;
    const read = (await alice()<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "reader", scopes: ["envs:read"] })).body.token;
    const made = await broker.as(manage)<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["env.ready"] });
    expect(made.status).toBe(201);
    for (const [method, path] of [["GET", "/v1/webhooks"], ["GET", `/v1/webhooks/${made.body.id}`], ["POST", `/v1/webhooks/${made.body.id}:test`]] as const) {
      expect((await broker.as(read)(method, path)).status, `${method} ${path}`).toBe(403);
    }
    expect((await broker.as(manage)("DELETE", `/v1/webhooks/${made.body.id}`)).status).toBe(200);
  });
});

describe("webhook events from snapshots, forks and failures", () => {
  let disks: Awaited<ReturnType<typeof testBroker>>;
  const memory = memoryProvider({ readyAfterMs: 0, disk: { methods: ["volume-clone"], snapshots: true } });
  beforeAll(async () => {
    disks = await testBroker({
      providers: { local: inProcessClient(memory) },
      policy: Policy.parse({ ...testPolicy({ running: 20, total: 30 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } }),
      config: { webhooks: { allowPrivate: ["127.0.0.1/32"] } },
    });
  });
  afterAll(async () => {
    await disks.close();
  });

  it("tell the owner of a disk snapshot, a fork (with its source) and an environment that failed", async () => {
    hooks.got.length = 0;
    const as = disks.as(TOKENS.alice);
    const made = (await as<WebhookCreated>("POST", "/v1/webhooks", { url: hooks.url, events: ["env.snapshot", "env.forked", "env.failed"] })).body;
    const created = await as<Environment>("POST", "/v1/environments", { template: "default", name: "disk-source" });
    const env = created.body;
    if (created.status !== 202) throw new Error(JSON.stringify(created.body));
    await until("ready", async () => { const got = (await as<Environment>("GET", `/v1/environments/${env.envId}`)).body; return got.state === "ready"; });
    expect((await as("POST", `/v1/environments/${env.envId}/snapshots`, { name: "before-upgrade", kind: "disk" })).status).toBe(201);
    const fork = await as<{ envId: string }>("POST", `/v1/environments/${env.envId}:fork`, { name: "disk-fork" });
    expect(fork.status).toBe(202);
    memory.crash(env.envId, { code: "out_of_memory", message: "out of memory", retryable: true, since: new Date().toISOString() });
    expect((await as<Environment>("GET", `/v1/environments/${env.envId}`)).body.state).toBe("failed");
    await until("three events", () => (payloads().length >= 3 ? true : undefined));
    expect(payloads().map((p) => p.type)).toEqual(["env.snapshot", "env.forked", "env.failed"]);
    expect(payloads()[0]!.data).toMatchObject({ environment: { envId: env.envId, name: "disk-source" }, snapshot: { name: "before-upgrade", kind: "disk" } });
    expect(payloads()[1]!.data).toMatchObject({ environment: { envId: fork.body.envId, name: "disk-fork" }, source: { envId: env.envId, name: "disk-source" }, method: "volume-clone" });
    expect(payloads()[2]!.data).toMatchObject({ environment: { envId: env.envId, state: "failed" } });
    for (const each of hooks.got) expect(verify(made.secret, each.headers["x-hangar-signature"] as string, each.body, Math.floor(Date.now() / 1000))).toBe(true);
  });
});

describe("webhook signatures", () => {
  it("are HMAC-SHA256 over the timestamp, a dot and the body, in hex", () => {
    const body = '{"id":"evt-1","type":"env.ready"}';
    const expected = createHmac("sha256", "whsec_test").update(`1764583200.${body}`).digest("hex");
    expect(webhookSignature("whsec_test", 1764583200, body)).toBe(`t=1764583200,v1=${expected}`);
    const old = createHmac("sha256", "whsec_old").update(`1764583200.${body}`).digest("hex");
    expect(webhookSignature(["whsec_test", "whsec_old"], 1764583200, body)).toBe(`t=1764583200,v1=${expected},v1=${old}`);
  });
});

describe("webhook deliveries through the outbound guard", () => {
  let guarded: Awaited<ReturnType<typeof testBroker>>;
  beforeAll(async () => {
    guarded = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  });
  afterAll(async () => {
    await guarded.close();
  });

  it("are refused at addresses that are not public unless broker.yaml allows them, and never reach them", async () => {
    hooks.got.length = 0;
    for (const url of [hooks.url, hooks.url.replace("127.0.0.1", "localhost"), "http://169.254.169.254/latest/meta-data/", "http://[::1]:9/"]) {
      const made = (await guarded.as(TOKENS.alice)<WebhookCreated>("POST", "/v1/webhooks", { url, events: ["env.ready"] })).body;
      const tested = (await guarded.as(TOKENS.alice)<WebhookDelivery>("POST", `/v1/webhooks/${made.id}:test`)).body;
      expect(tested, url).toMatchObject({ state: "failed", error: "refused" });
      expect(tested).not.toHaveProperty("statusCode");
    }
    expect(hooks.got).toEqual([]);
  });
});
