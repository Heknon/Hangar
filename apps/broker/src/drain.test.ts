import { afterEach, describe, expect, it } from "bun:test";
import { request } from "node:http";
import { TOKENS, testBroker } from "./testkit.ts";

/**
 * SIGTERM on a replica (`RunningBroker.close`, what `islet server start` calls on the signal): readiness fails at
 * once, a held agent poll answers at once, an event stream ends with `retry`, requests in flight finish, and only
 * then are the connections cut. A rolling update in Kubernetes relies on each of these (docs/operations/kubernetes.md).
 */

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
});

async function enrolledAgent(url: string): Promise<string> {
  const created = await fetch(`${url}/v1/agents/enrollments`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json" }, body: "{}" });
  const { token } = (await created.json()) as { token: string };
  const done = await fetch(`${url}/v1/agent/enroll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, name: "drain-agent" }) });
  return ((await done.json()) as { credential: string }).credential;
}

describe("a broker shutting down", () => {
  it("fails readiness, answers held polls and ends streams at once, and lets requests in flight finish", async () => {
    const t = await testBroker({ config: { shutdownGraceSeconds: 10, agents: { pollWaitSeconds: 25 } } });
    closers.push(() => t.close());
    expect((await fetch(`${t.url}/readyz`)).status).toBe(200);
    const credential = await enrolledAgent(t.url);
    await fetch(`${t.url}/v1/agent/register`, { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify({ version: "test", providers: [] }) });

    // A poll held open for up to 25 s, and an event stream with no end of its own.
    const pollStarted = Date.now();
    const poll = fetch(`${t.url}/v1/agent/poll`, { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: "{}" });
    const stream = await fetch(`${t.url}/v1/environments/events`, { headers: { authorization: `Bearer ${TOKENS.alice}` } });
    expect(stream.status).toBe(200);
    const streamText = stream.text();
    // A slow request in flight: its body arrives over two seconds, so it is still being read when the drain starts.
    const slow = new Promise<number>((resolve, reject) => {
      const req = request(`${t.url}/v1/agents/enrollments`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json", "content-length": "2" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.write("{");
      setTimeout(() => req.end("}"), 2000);
    });
    await Bun.sleep(300);

    const closing = t.close();
    // The listening socket is closed at once: no new connection is taken.
    await Bun.sleep(100);
    const refused = await fetch(`${t.url}/readyz`).then((r) => r.status, (error: unknown) => (error instanceof Error ? "refused" : "refused"));
    expect(refused === "refused" || refused === 503).toBe(true);

    const polled = await poll;
    expect(polled.status).toBe(200);
    expect(((await polled.json()) as { calls: unknown[] }).calls).toEqual([]);
    expect(Date.now() - pollStarted).toBeLessThan(5000);
    expect(await streamText).toContain("retry: 1000");
    expect(await slow).toBe(201);
    await closing;
  });

  it("answers 503 on /readyz while draining, to a connection already open", async () => {
    const t = await testBroker({ config: { shutdownGraceSeconds: 5 } });
    closers.push(() => t.close());
    // A request that holds the server open (a stream), so the drain is still going when the probe asks.
    const stream = await fetch(`${t.url}/v1/environments/events`, { headers: { authorization: `Bearer ${TOKENS.alice}` } });
    // A kept-alive connection, opened before the drain starts.
    const agent = new (await import("node:http")).Agent({ keepAlive: true, maxSockets: 1 });
    const get = (path: string) =>
      new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
        const req = request(`${t.url}${path}`, { agent }, (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body, connection: res.headers.connection }));
        });
        req.on("error", reject);
        req.end();
      });
    expect((await get("/readyz")).status).toBe(200);
    // Hold a request in flight past the drain's start so the server is still open.
    const slow = new Promise<number>((resolve) => {
      const req = request(`${t.url}/v1/agents/enrollments`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json", "content-length": "2" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", () => resolve(0));
      req.write("{");
      setTimeout(() => req.end("}"), 1500);
    });
    await Bun.sleep(100);
    const closing = t.close();
    await Bun.sleep(50);
    const during = await get("/readyz").catch(() => undefined);
    // Either the kept-alive connection was closed as idle (the client then has nowhere to send), or it answers 503.
    if (during) {
      expect(during.status).toBe(503);
      expect(JSON.parse(during.body)).toMatchObject({ ready: false, draining: true });
    }
    expect(await slow).toBe(201);
    await stream.text();
    await closing;
    agent.destroy();
  });
});
