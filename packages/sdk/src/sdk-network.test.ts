import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_RETRIES, DEFAULT_TIMEOUT_MS, Hangar, HangarError } from "./index.ts";

/** The SDK against servers that misbehave: one that never answers, one that is busy, a port nobody listens on. */

let server: Server;
let url = "";
const hits: Record<string, number> = {};

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const key = `${req.method} ${path.split("/")[1]}`;
    hits[key] = (hits[key] ?? 0) + 1;
    req.resume();
    if (path.startsWith("/hang")) return; // never answers
    const busy = (times: number, headers: Record<string, string> = {}) => {
      if (hits[key]! > times) return false;
      res.writeHead(503, { "content-type": "application/json", ...headers }).end(JSON.stringify({ error: { code: "backend_unavailable", message: "busy", retryable: true } }));
      return true;
    };
    if (path.startsWith("/once") && busy(1)) return;
    if (path.startsWith("/later") && busy(1, { "retry-after": "1" })) return;
    if (path.startsWith("/always") && busy(Infinity)) return;
    if (path.startsWith("/toolong")) return void res.writeHead(429, { "content-type": "application/json", "retry-after": "3600" }).end(JSON.stringify({ error: { code: "quota_exceeded", message: "later", retryable: true } }));
    if (path.startsWith("/taken")) return void res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "conflict", message: "taken", retryable: true } }));
    if (path.startsWith("/refuse")) return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "invalid_spec", message: "no", retryable: false } }));
    if (path.startsWith("/pending")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ envId: "env-1", name: "web", state: "pending" }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "alice", envId: "env-1", name: "web" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const at = (prefix: string, options: Partial<ConstructorParameters<typeof Hangar>[0]> = {}) => new Hangar({ url: `${url}/${prefix}`, token: "t", ...options });

describe("@hangar/sdk on a bad network", () => {
  it("has the defaults the Python SDK and the Terraform client have", () => {
    expect([DEFAULT_TIMEOUT_MS, DEFAULT_RETRIES]).toEqual([30_000, 2]);
  });

  it("tries a GET again after a retryable 5xx, and answers", async () => {
    expect((await at("once").me()).id).toBe("alice");
    expect(hits["GET once"]).toBe(2);
  });

  it("waits as long as Retry-After says before trying again", async () => {
    const started = Date.now();
    expect((await at("later").me()).id).toBe("alice");
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(hits["GET later"]).toBe(2);
  });

  it("gives up after its retries, with the broker's error", async () => {
    const error = await at("always").me().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HangarError);
    expect(error).toMatchObject({ status: 503, code: "backend_unavailable", retryable: true });
    expect(hits["GET always"]).toBe(1 + DEFAULT_RETRIES);
  });

  it("never sends a POST twice, and never retries what retrying cannot help", async () => {
    hits["POST always"] = 0;
    expect(await at("always").environments.pause("web").catch((e: HangarError) => e.status)).toBe(503);
    expect(hits["POST always"]).toBe(1);
    expect(await at("refuse").me().catch((e: HangarError) => e.code)).toBe("invalid_spec");
    expect(hits["GET refuse"]).toBe(1);
    hits["GET always"] = 0;
    expect(await at("always", { retries: 0 }).me().catch((e: HangarError) => e.status)).toBe(503);
    expect(hits["GET always"]).toBe(1);
  });

  it("stops waiting for a broker that never answers, as HangarError timeout, without trying again", async () => {
    const started = Date.now();
    const error = await at("hang", { timeoutMs: 300 }).me().catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(error).toBeInstanceOf(HangarError);
    expect(error).toMatchObject({ status: 0, code: "timeout", retryable: true });
    expect(hits["GET hang"]).toBe(1);
  });

  it("answers a broker it cannot reach as HangarError unreachable, after trying again", async () => {
    let calls = 0;
    const counting: typeof fetch = Object.assign((...args: Parameters<typeof fetch>) => (calls++, fetch(...args)), fetch);
    const error = await new Hangar({ url: "http://127.0.0.1:1", token: "t", fetch: counting }).me().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HangarError);
    expect(error).toMatchObject({ status: 0, code: "unreachable", retryable: true });
    expect((error as Error).message).toContain("could not reach http://127.0.0.1:1/v1/me");
    expect((error as Error).cause).toBeDefined();
    expect(calls).toBe(1 + DEFAULT_RETRIES);
  });

  it("gives up at once when Retry-After asks for too long, and never retries a 409 (round 2)", async () => {
    const started = Date.now();
    const error = (await at("toolong").me().catch((e: unknown) => e)) as HangarError;
    expect(Date.now() - started).toBeLessThan(1000);
    expect([error.status, error.retryAfterMs]).toEqual([429, 3_600_000]);
    expect(hits["GET toolong"]).toBe(1);
    const conflict = (await at("taken").webhooks.delete("wh-1").catch((e: unknown) => e)) as HangarError;
    expect([conflict.status, conflict.retryable]).toEqual([409, true]);
    expect(hits["DELETE taken"]).toBe(1);
  });

  it("leaves the caller's own abort as it is", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    const error = await at("hang").call("me", { signal: abort.signal }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(HangarError);
    expect((error as Error).name).toBe("AbortError");
  });

  it("says waitFor ran out of time with code timeout", async () => {
    const error = await at("pending").environments.waitFor("web", "ready", { timeoutMs: 0, intervalMs: 1 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "timeout", retryable: true });
    expect((error as HangarError).message).toBe("web is still pending");
  });
});
