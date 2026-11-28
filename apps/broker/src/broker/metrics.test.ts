import { describe, expect, it } from "vitest";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { testBroker, TOKENS } from "../testkit.ts";

describe("GET /metrics", () => {
  it("serves request, provider and environment metrics with bounded labels only", async () => {
    const t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
    try {
      const alice = t.as(TOKENS.alice);
      const created = await alice<{ envId: string }>("POST", "/v1/environments", { template: "default" });
      await alice("GET", `/v1/environments/${created.body.envId}`);
      await alice("GET", "/v1/templates/no-such-template");
      const text = await (await fetch(`${t.url}/metrics`)).text();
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

  it("asks for the bearer token named by telemetry.metricsTokenEnv when it is set", async () => {
    const token = "metrics-token-0123456789";
    const t = await testBroker({ env: { HANGAR_METRICS_TOKEN: token }, config: { telemetry: { metricsTokenEnv: "HANGAR_METRICS_TOKEN" } } });
    try {
      expect((await fetch(`${t.url}/metrics`)).status).toBe(401);
      expect((await fetch(`${t.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    } finally {
      await t.close();
    }
  });
});
