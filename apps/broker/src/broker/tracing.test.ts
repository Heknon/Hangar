import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { pseudonym } from "@hangar/telemetry";
import { capturingLogger, memoryTracing, type MemoryTracing } from "@hangar/telemetry/testing";
import { spyClient, testBroker, TOKENS } from "../testkit.ts";
import { routeTemplate } from "./http.ts";

let tracing: MemoryTracing;
beforeEach(() => {
  tracing = memoryTracing();
});
afterEach(() => tracing.shutdown());

const CALLER_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN = "00f067aa0ba902b7";

describe("broker tracing", () => {
  it("runs one trace from the API request through policy, Postgres and the provider, and hands it to the environment", async () => {
    const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
    const t = await testBroker({ providers: { local: provider }, config: { telemetry: { environmentEndpoint: "http://otel.internal:4318" } } });
    try {
      const response = await fetch(`${t.url}/v1/environments`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKENS.alice}`, "content-type": "application/json", traceparent: `00-${CALLER_TRACE}-${CALLER_SPAN}-01` },
        body: JSON.stringify({ template: "default" }),
      });
      expect(response.status).toBe(202);
      expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await t.close();
    }
    const spans = (await tracing.spans());
    const server = spans.find((span) => span.name === "POST /v1/environments")!;
    expect(server.parentSpanContext?.spanId).toBe(CALLER_SPAN);
    expect(server.attributes).toMatchObject({ "http.route": "/v1/environments", "http.response.status_code": 202, "hangar.user_id": pseudonym("alice") });
    const inTrace = spans.filter((span) => span.spanContext().traceId === CALLER_TRACE).map((span) => span.name);
    expect(inTrace).toEqual(expect.arrayContaining(["POST /v1/environments", "resolve spec", "check policy", "db SELECT", "db INSERT", "provider create", "serve create"]));
    const call = spans.find((span) => span.name === "provider create")!;
    expect(call.attributes["hangar.provider"]).toBe("local");
    // The provider is told which trace the environment's bootstrap continues (providers put their own span in between), and where to send it.
    const create = provider.calls.find((c) => c.verb === "create")!.request as { telemetry?: { traceparent: string; otlpEndpoint: string } };
    expect(create.telemetry).toEqual({ traceparent: `00-${CALLER_TRACE}-${server.spanContext().spanId}-01`, otlpEndpoint: "http://otel.internal:4318" });
  });

  it("logs each request once, by route template, with its request id and pseudonymous user", async () => {
    const logger = capturingLogger();
    const t = await testBroker({ logger });
    try {
      const response = await t.as(TOKENS.alice)("GET", "/v1/templates/a-name-alice-chose");
      expect(response.status).toBe(404);
    } finally {
      await t.close();
    }
    const lines = logger.lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.msg === "Request");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ method: "GET", route: "/v1/templates/{id}", status: 404, code: "not_found", user_id: pseudonym("alice"), request_id: expect.any(String) });
    expect(lines[0]!.client_ip).toMatch(/^[0-9a-f]{16}$/);
    expect(logger.text()).not.toContain("a-name-alice-chose");
    expect(logger.text()).not.toContain("127.0.0.1");
  });
});

describe("background tracing", () => {
  it("makes each reaper and recovery pass a root span with its queries under it", async () => {
    const t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
    try {
      await t.broker.reap();
      await t.broker.recover();
      await t.broker.prune();
    } finally {
      await t.close();
    }
    const spans = (await tracing.spans());
    for (const name of ["broker reap", "broker recover"]) {
      const pass = spans.find((span) => span.name === name)!;
      expect(pass.parentSpanContext).toBeUndefined();
      expect(spans.some((span) => span.name.startsWith("db ") && span.parentSpanContext?.spanId === pass.spanContext().spanId)).toBe(true);
    }
    expect(spans.map((span) => span.name)).toEqual(expect.arrayContaining(["broker prune", "zone tick"]));
  });
});

describe("routeTemplate", () => {
  it("keeps route words and verbs and replaces every chosen segment", () => {
    expect(routeTemplate("/v1/environments/env-7f3a:pause")).toBe("/v1/environments/{id}:pause");
    expect(routeTemplate("/v1/environments/env-7f3a/zones/z-abc123/apps/web/logs")).toBe("/v1/environments/{id}/zones/{id}/apps/{id}/logs");
    expect(routeTemplate("/v1/catalog/templates/ada/thesis:copy")).toBe("/v1/catalog/templates/{id}/{id}:copy");
    expect(routeTemplate("/v1/me/credentials/gitlab.example.org")).toBe("/v1/me/credentials/{id}");
    expect(routeTemplate("/v1/specs:preview")).toBe("/v1/specs:preview");
    expect(routeTemplate("/index.html")).toBe("ui");
  });
});
