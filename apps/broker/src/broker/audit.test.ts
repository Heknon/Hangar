import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { capturingLogger, LEAK_SECRETS, otlpCollector } from "@hangar/telemetry/testing";
import { testBroker, TOKENS } from "../testkit.ts";
import { forgetSecrets, registerSecret } from "@hangar/telemetry";
import { auditSinks } from "./audit.ts";

describe("audit sinks", () => {
  it("writes nothing unless the operator configures a sink", async () => {
    const t = await testBroker({ config: { audit: { sinks: [] } } });
    try {
      await t.as(TOKENS.alice)("PUT", "/v1/me/overrides", {});
      expect(existsSync(join(t.dataDir, "audit.jsonl"))).toBe(false);
    } finally {
      await t.close();
    }
  });

  it("sends entries with real user ids to HTTP and OTLP sinks, never secrets, and keeps them out of the logs", async () => {
    const received: { authorization?: string; body: Record<string, unknown> }[] = [];
    const http = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => (received.push({ ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), body: JSON.parse(body) }), res.end()));
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const collector = await otlpCollector();
    const logger = capturingLogger();
    const t = await testBroker({
      logger,
      env: { ...process.env, AUDIT_TOKEN: "audit-receiver-token" },
      config: {
        audit: {
          sinks: [
            { kind: "file" },
            { kind: "http", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/audit`, tokenEnv: "AUDIT_TOKEN" },
            { kind: "otlp", endpoint: collector.url },
          ],
        },
      },
    });
    try {
      await t.as(TOKENS.alice)("PUT", "/v1/me/overrides", {});
    } finally {
      await t.close();
      http.close();
      await collector.close();
    }
    expect(received).toEqual([{ authorization: "Bearer audit-receiver-token", body: expect.objectContaining({ user: "alice", action: "overrides.put", result: "ok" }) }]);
    const logs = collector.bodies.filter((entry) => entry.path === "/v1/logs").map((entry) => entry.body).join("\n");
    expect(logs).toContain("hangar.audit");
    expect(logs).toContain("overrides.put");
    expect(logs).toContain("alice");
    expect(logger.text()).not.toContain("overrides.put");
  });

  it("removes secrets from every field of an entry", () => {
    const entries: unknown[] = [];
    const file = auditSinks({ audit: { sinks: [{ kind: "http", url: "http://127.0.0.1:9/a" }] }, dataDir: "/nonexistent" } as never, {
      logger: capturingLogger(),
      fetch: (async (_url: string, init: { body: string }) => (entries.push(JSON.parse(init.body)), new Response(""))) as unknown as typeof fetch,
    });
    file.log({ ts: "t", user: "alice", action: `credentials.put:${LEAK_SECRETS.githubToken}`, envId: null, specHash: null, result: "ok" });
    expect(JSON.stringify(entries)).not.toContain(LEAK_SECRETS.githubToken);
    expect(entries).toMatchObject([{ user: "alice", action: "credentials.put:[redacted]" }]);
  });

  it("keeps ids as they are, even one that equals a configured secret", () => {
    registerSecret("alice-is-also-a-secret");
    const entries: unknown[] = [];
    const sinks = auditSinks({ audit: { sinks: [{ kind: "http", url: "http://127.0.0.1:9/a" }] }, dataDir: "/nonexistent" } as never, {
      logger: capturingLogger(),
      fetch: (async (_url: string, init: { body: string }) => (entries.push(JSON.parse(init.body)), new Response(""))) as unknown as typeof fetch,
    });
    sinks.log({ ts: "t", user: "alice-is-also-a-secret", action: "overrides.put", envId: "env-1", specHash: "sha256:x", result: "ok" });
    expect(entries).toMatchObject([{ user: "alice-is-also-a-secret", envId: "env-1", specHash: "sha256:x" }]);
    forgetSecrets();
  });

  it("retries a receiver that is down, in order, and drops the oldest entries past its queue, counting them", async () => {
    let failures = 2;
    const delivered: string[] = [];
    let dropped = 0;
    const sinks = auditSinks({ audit: { sinks: [{ kind: "http", url: "http://127.0.0.1:9/a" }] }, dataDir: "/nonexistent" } as never, {
      logger: capturingLogger(),
      retryDelaysMs: [1, 1, 1],
      onDrop: () => dropped++,
      fetch: (async (_url: string, init: { body: string }) => {
        if (failures-- > 0) throw new Error("connect ECONNREFUSED");
        delivered.push((JSON.parse(init.body) as { action: string }).action);
        return new Response("");
      }) as unknown as typeof fetch,
    });
    for (let i = 0; i < 1005; i++) sinks.log({ ts: "t", user: "u", action: `a${i}`, envId: null, specHash: null, result: "ok" });
    await sinks.close();
    expect(dropped).toBe(4);
    expect(delivered[0]).toBe("a0");
    expect(delivered.at(-1)).toBe("a1004");
    expect(delivered).toHaveLength(1001);
  });
});
