import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inProcessClient } from "../../provider-kit/src/index.ts";
import { memoryProvider } from "../../../providers/memory/src/index.ts";
import { testBroker, TOKENS } from "../../../apps/broker/src/testkit.ts";
import { Islet, IsletError, signWebhook, verifyWebhook, WebhookVerificationError, type WebhookEvent } from "./index.ts";

/** The SDK against a broker in this process (the memory provider): every call goes over HTTP, as it would in use. */

let broker: Awaited<ReturnType<typeof testBroker>>;
let receiver: Server;
let receiverUrl = "";
const received: { signature: string; body: string }[] = [];

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => (received.push({ signature: String(req.headers["x-islet-signature"]), body }), res.writeHead(204).end()));
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  broker = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: { webhooks: { allowPrivate: ["127.0.0.1/32"] } } });
});

afterAll(async () => {
  await broker.close();
  await new Promise((done) => receiver.close(done));
});

const client = (token = TOKENS.alice) => new Islet({ url: `${broker.url}/`, token });

describe("@islet/sdk", () => {
  it("creates, lists page by page, waits for, renames, pauses, resumes and deletes environments", async () => {
    const islet = client();
    expect((await islet.me()).id).toBe("alice");
    const made = await islet.environments.create({ name: "sdk-one", template: "default" });
    expect(made.envId).toMatch(/^env-/);
    await islet.environments.create({ name: "sdk-two", template: "default" });
    expect((await islet.environments.waitFor("sdk-one", "ready", { intervalMs: 20 })).state).toBe("ready");
    // A repeated query parameter, as the document describes `state` and `label`, is every value, not the last.
    expect((await islet.environments.list({ state: ["ready", "failed"] })).items.map((env) => env.name)).toContain("sdk-one");
    const page = await islet.environments.list({ limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBeString();
    const names: string[] = [];
    for await (const env of islet.environments.all({ limit: 1 })) names.push(env.name);
    expect(names.sort()).toEqual(["sdk-one", "sdk-two"]);
    expect((await islet.environments.rename("sdk-two", "sdk-renamed")).name).toBe("sdk-renamed");
    expect((await islet.environments.pause("sdk-one")).envId).toBe(made.envId);
    await islet.environments.waitFor("sdk-one", "paused", { intervalMs: 20 });
    await islet.environments.resume("sdk-one");
    await islet.environments.waitFor("sdk-one", "ready", { intervalMs: 20 });
    expect((await islet.environments.delete("sdk-renamed")).name).toBe("sdk-renamed");
    expect((await islet.call("getEnvironment", { params: { env: made.envId } })).name).toBe("sdk-one");
  });

  it("throws the broker's errors as IsletError, with their code and status", async () => {
    const error = await client().environments.get("nowhere").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IsletError);
    expect(error).toMatchObject({ status: 404, code: "not_found", retryable: false });
    expect((error as IsletError).requestId).toBeString();
    expect(await client("not-a-token-0123456789").me().catch((e: IsletError) => [e.status, e.code])).toEqual([401, "unauthorized"]);
    const invalid = await client().webhooks.create({ url: "ftp://example.test/", events: ["env.ready"] }).catch((e: IsletError) => e);
    expect(invalid).toMatchObject({ status: 400, code: "invalid_spec" });
  });

  it("builds URLs from the operation table, encoding names", () => {
    const islet = client();
    expect(islet.url("getEnvironment", { params: { env: "alice/web" } })).toBe(`${broker.url}/v1/environments/alice%2Fweb`);
    expect(islet.url("listEnvironments", { query: { state: "ready", label: ["a=1", "b=2"], limit: 5 } })).toBe(`${broker.url}/v1/environments?state=ready&label=a%3D1&label=b%3D2&limit=5`);
    expect(() => islet.url("getEnvironment")).toThrow("getEnvironment needs env");
  });

  it("manages webhooks, and a delivery it gets verifies with verifyWebhook", async () => {
    const islet = client();
    const hook = await islet.webhooks.create({ url: receiverUrl, events: ["env.ready", "env.deleted"], description: "sdk" });
    expect(hook.secret).toStartWith("whsec_");
    expect((await islet.webhooks.list()).map((each) => each.id)).toContain(hook.id);
    const test = await islet.webhooks.test(hook.id);
    expect(test).toMatchObject({ state: "delivered", statusCode: 204, type: "webhook.test" });
    const delivery = received.at(-1)!;
    const event: WebhookEvent = verifyWebhook({ secret: hook.secret, signature: delivery.signature, body: delivery.body });
    expect(event).toMatchObject({ type: "webhook.test", owner: "alice" });
    expect(() => verifyWebhook({ secret: "whsec_wrong", signature: delivery.signature, body: delivery.body })).toThrow(WebhookVerificationError);
    expect((await islet.webhooks.update(hook.id, { enabled: false })).enabled).toBe(false);
    const rotated = await islet.webhooks.rotate(hook.id);
    expect(rotated.secret).not.toBe(hook.secret);
    expect((await islet.webhooks.deliveries(hook.id))[0]).toMatchObject({ id: test.id, state: "delivered" });
    await islet.webhooks.delete(hook.id);
    expect(await islet.webhooks.get(hook.id).catch((e: IsletError) => e.status)).toBe(404);
  });

  it("verifies signatures within the replay window only, and refuses malformed ones", () => {
    const body = JSON.stringify({ id: "evt-1", type: "env.ready", createdAt: "2026-12-01T00:00:00Z", owner: "alice", data: {} });
    const now = 1_800_000_000;
    const signature = signWebhook("whsec_k", body, now);
    expect(verifyWebhook({ secret: "whsec_k", signature, body, now: now + 299 }).id).toBe("evt-1");
    expect(() => verifyWebhook({ secret: "whsec_k", signature, body, now: now + 301 })).toThrow("outside the tolerance");
    expect(() => verifyWebhook({ secret: "whsec_k", signature, body: `${body} `, now })).toThrow("does not match");
    expect(() => verifyWebhook({ secret: "whsec_k", signature: "v1=abc", body, now })).toThrow("malformed");
    expect(() => verifyWebhook({ secret: "whsec_k", signature: undefined, body, now })).toThrow("no signature");
    // After a rotation the broker signs with both secrets, new then old: either one verifies.
    const both = `${signWebhook("whsec_new", body, now)},${signWebhook("whsec_old", body, now).split(",")[1]}`;
    for (const secret of ["whsec_new", "whsec_old"]) expect(verifyWebhook({ secret, signature: both, body, now }).id).toBe("evt-1");
    expect(() => verifyWebhook({ secret: "whsec_other", signature: both, body, now })).toThrow("does not match");
  });
});

describe("a control plane with bounded requests (the hosted one)", () => {
  it("sends a pending create again, with the requestId the answer names, until it is done", async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length < 3) return Response.json({ pending: { operation: "create", requestId: "req-1", retryAfterSeconds: 0, message: "the agent is still creating it" } }, { status: 202 });
      return Response.json({ name: "slow", state: "provisioning" }, { status: 202 });
    }) as typeof fetch;
    const islet = new Islet({ url: "http://control-plane.example.test", token: "t", fetch: fetcher });
    expect(await islet.environments.create({ name: "slow", provider: "mem" } as never)).toMatchObject({ name: "slow" });
    expect(bodies).toEqual([{ name: "slow", provider: "mem" }, { name: "slow", provider: "mem", requestId: "req-1" }, { name: "slow", provider: "mem", requestId: "req-1" }]);
  });

  it("takes a 202 that is not pending as the answer", async () => {
    let calls = 0;
    const fetcher = (async () => (calls++, Response.json({ name: "p", state: "pausing" }, { status: 202 }))) as unknown as typeof fetch;
    const islet = new Islet({ url: "http://control-plane.example.test", token: "t", fetch: fetcher });
    expect(await islet.environments.pause("p")).toMatchObject({ state: "pausing" });
    expect(calls).toBe(1);
  });
});
