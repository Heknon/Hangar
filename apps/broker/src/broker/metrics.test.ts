import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { tempDir, testBroker, testConfig, testDb, TOKENS } from "../testkit.ts";
import { startBroker } from "../server.ts";

describe("deploy/observability", () => {
  it("only uses metrics Hangar declares", () => {
    const root = join(import.meta.dirname, "..", "..", "..", "..");
    const declared = new Set(
      [readFileSync(join(import.meta.dirname, "metrics.ts"), "utf8"), readFileSync(join(root, "packages/bundle/src/init.ts"), "utf8")].flatMap((source) => [...source.matchAll(/"(hangar_[a-z_]+)"/g)].map((match) => match[1]!)),
    );
    const used = [readFileSync(join(root, "deploy/observability/grafana/hangar.json"), "utf8"), readFileSync(join(root, "deploy/observability/prometheus/hangar-alerts.yaml"), "utf8")]
      .flatMap((text) => [...text.matchAll(/\b(hangar_[a-z_]+)/g)].map((match) => match[1]!.replace(/_(bucket|count|sum|total)$/, "")))
      .filter((name) => name !== "hangar_overview");
    expect(used.length).toBeGreaterThan(20);
    expect([...new Set(used)].filter((name) => !declared.has(name))).toEqual([]);
  });
});

const LISTEN = { telemetry: { metrics: { listen: { host: "127.0.0.1", port: 0 } } } };

describe("GET /metrics", () => {
  it("serves request, provider and environment metrics with bounded labels only, on its own listener", async () => {
    const t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: LISTEN });
    try {
      const alice = t.as(TOKENS.alice);
      const created = await alice<{ envId: string }>("POST", "/v1/environments", { template: "default" });
      await alice("GET", `/v1/environments/${created.body.envId}`);
      await alice("GET", "/v1/templates/no-such-template");
      for (let i = 0; i < 20; i++) await alice("GET", `/v1/no/such/route/${i}`);
      await t.broker.metrics.refresh();
      expect((await fetch(`${t.url}/metrics`)).status).not.toBe(200);
      const text = await (await fetch(`${t.metricsUrl}/metrics`)).text();
      expect(text).toMatch(/hangar_http_request_duration_seconds_count\{route="unmatched",method="GET",status_class="4xx",code="not_found"\} 20/);
      expect(text).not.toContain("/v1/no/such");
      expect(text).toMatch(/hangar_http_request_duration_seconds_count\{route="\/v1\/environments",method="POST",status_class="2xx",code="ok"\} 1/);
      expect(text).toMatch(/hangar_http_request_duration_seconds_count\{route="\/v1\/templates\/\{id\}",method="GET",status_class="4xx",code="not_found"\} 1/);
      expect(text).toMatch(/hangar_provider_request_duration_seconds_count\{provider="local",verb="create",code="ok"\} 1/);
      expect(text).toMatch(/hangar_environments\{state="ready",provider="local"\} 1/);
      expect(text).toMatch(/hangar_environment_ready_seconds_count\{start="create",provider="local"\} 1/);
      for (const raw of [created.body.envId, "alice", "no-such-template", "127.0.0.1"]) expect(text).not.toContain(raw);
    } finally {
      await t.close();
    }
  });

  it("matches /metrics on the path, whatever the query", async () => {
    const t = await testBroker({ config: LISTEN });
    try {
      expect((await fetch(`${t.metricsUrl}/metrics?x=1`)).status).toBe(200);
      expect((await fetch(`${t.metricsUrl}/other`)).status).toBe(404);
    } finally {
      await t.close();
    }
  });

  it("counts create-to-ready from before the provider's create, and not at all for a wait older than an hour", async () => {
    let now = Date.parse("2026-11-28T10:00:00Z");
    const slow = memoryProvider({ readyAfterMs: 0 });
    const create = slow.create.bind(slow);
    // The provider's create takes 40 (fake) seconds.
    slow.create = async (request) => ((now += 40_000), create(request));
    const t = await testBroker({ now: () => now, providers: { local: inProcessClient(slow) }, config: LISTEN });
    try {
      const alice = t.as(TOKENS.alice);
      const first = await alice<{ envId: string }>("POST", "/v1/environments", { template: "default" });
      await alice("GET", `/v1/environments/${first.body.envId}`);
      const second = await alice<{ envId: string }>("POST", "/v1/environments", { template: "default" });
      // Nobody looks at the second for two hours; the reaper forgets the wait, so it records nothing.
      now += 2 * 3_600_000;
      await t.broker.reap();
      await alice("GET", `/v1/environments/${second.body.envId}`);
      const text = await (await fetch(`${t.metricsUrl}/metrics`)).text();
      expect(text).toMatch(/hangar_environment_ready_seconds_count\{start="create",provider="local"\} 1/);
      expect(text).toMatch(/hangar_environment_ready_seconds_sum\{start="create",provider="local"\} 40/);
    } finally {
      await t.close();
    }
  });

  it("fails to start, closing what it opened, when the metrics port is taken", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as { port: number }).port;
    const apiPort = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => resolve(free));
      });
    });
    try {
      const config = testConfig(tempDir(), { listen: { host: "127.0.0.1", port: apiPort }, telemetry: { metrics: { listen: { host: "127.0.0.1", port } } } });
      await expect(startBroker(config, { db: testDb(), reaper: false })).rejects.toMatchObject({ code: "EADDRINUSE" });
      // The API port was released: a broker can listen there now.
      const again = await startBroker({ ...config, telemetry: { ...config.telemetry, metrics: {} } }, { db: testDb(), reaper: false });
      await again.close();
    } finally {
      taken.close();
    }
  });

  it("asks for the bearer token named by telemetry.metrics.tokenEnv when it is set", async () => {
    const token = "metrics-token-0123456789";
    const t = await testBroker({ env: { HANGAR_METRICS_TOKEN: token }, config: { telemetry: { metrics: { listen: { host: "127.0.0.1", port: 0 }, tokenEnv: "HANGAR_METRICS_TOKEN" } } } });
    try {
      expect((await fetch(`${t.metricsUrl}/metrics`)).status).toBe(401);
      expect((await fetch(`${t.metricsUrl}/metrics`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    } finally {
      await t.close();
    }
  });
});
