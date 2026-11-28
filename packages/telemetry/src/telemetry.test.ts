import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { addContext, currentContext, withContext } from "./context.ts";
import { createLogger } from "./logger.ts";
import { createMetrics } from "./metrics.ts";
import { forgetRegistered, pseudonym, registerPersonal } from "./redact.ts";
import { findLeaks, LEAK_PERSONAL, LEAK_SECRETS, memoryTracing } from "./testing.ts";
import { carrierEnv, carrierFromEnv, contextFromCarrier, currentCarrier, initTracing, trace, withSpan } from "./tracing.ts";

afterEach(() => forgetRegistered());

describe("context", () => {
  it("flows through awaits and timers, and nested calls add to it without changing the outer one", async () => {
    await withContext({ request_id: "r1", user_id: "alice" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(currentContext()).toEqual({ request_id: "r1", user_id: "alice" });
      await withContext({ env_id: "env-1" }, async () => {
        addContext({ zone_id: "z-abc123" });
        expect(currentContext()).toEqual({ request_id: "r1", user_id: "alice", env_id: "env-1", zone_id: "z-abc123" });
      });
      expect(currentContext()).toEqual({ request_id: "r1", user_id: "alice" });
    });
    expect(currentContext()).toEqual({});
  });

  it("keeps concurrent calls apart", async () => {
    const seen = await Promise.all(
      ["a", "b", "c"].map((id) => withContext({ request_id: id }, async () => (await new Promise((r) => setTimeout(r, Math.random() * 10)), currentContext().request_id))),
    );
    expect(seen).toEqual(["a", "b", "c"]);
  });
});

describe("logger", () => {
  it("writes one JSON line with the service, context and trace ids, with user ids pseudonymized", async () => {
    const lines: string[] = [];
    const logger = createLogger({ service: "hangar-test", write: (line) => lines.push(line), now: () => new Date("2026-01-01T00:00:00Z") });
    const tracing = memoryTracing();
    try {
      await withContext({ request_id: "r1", user_id: "alice", env_id: "env-1" }, () => withSpan("work", {}, () => logger.info("starting", { step: "clone" })));
    } finally {
      await tracing.shutdown();
    }
    const line = JSON.parse(lines[0]!);
    expect(line).toMatchObject({ time: "2026-01-01T00:00:00.000Z", level: "info", service: "hangar-test", version: "0.1.0", msg: "starting", request_id: "r1", env_id: "env-1", user_id: pseudonym("alice"), step: "clone" });
    expect(line.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(line.span_id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("drops lines under its level and never lets secrets or personal data through", () => {
    const lines: string[] = [];
    const logger = createLogger({ service: "hangar-test", level: "info", write: (line) => lines.push(line) });
    logger.debug("hidden");
    registerPersonal(LEAK_PERSONAL.displayName);
    logger.warn(`failed for ${LEAK_PERSONAL.email} from ${LEAK_PERSONAL.ipv4} with Bearer ${LEAK_SECRETS.bearer}`, {
      error: new Error(`clone of ${LEAK_PERSONAL.repoUrl} into ${LEAK_PERSONAL.homePath} failed for ${LEAK_PERSONAL.displayName}`),
      secrets: { key: LEAK_SECRETS.secretValue },
      client_ip: LEAK_PERSONAL.ipv6,
      user_agent: LEAK_PERSONAL.userAgent,
    });
    expect(lines).toHaveLength(1);
    expect(findLeaks(lines.join("\n"))).toEqual([]);
  });
});

describe("tracing", () => {
  it("does nothing without an endpoint: no provider, non-recording spans, nothing to propagate", async () => {
    const tracing = initTracing({ service: "hangar-test", env: {} });
    expect(tracing.enabled).toBe(false);
    let recording = true;
    await withSpan("idle", {}, (span) => {
      recording = span.isRecording();
      expect(currentCarrier()).toEqual({});
    });
    expect(recording).toBe(false);
    expect(trace.getTracerProvider().getTracer("x").startSpan("y").isRecording()).toBe(false);
  });

  it("sends nothing without an endpoint, and sends to one when it is set", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => (paths.push(req.url ?? ""), req.resume(), req.on("end", () => res.end("{}"))));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const off = initTracing({ service: "hangar-test", env: {} });
      await withSpan("idle", {}, () => undefined);
      await off.flush();
      expect(paths).toEqual([]);
      const on = initTracing({ service: "hangar-test", env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } });
      await withSpan("busy", {}, () => undefined);
      await on.shutdown();
      expect(paths).toEqual(["/v1/traces"]);
    } finally {
      server.close();
    }
  });

  it("propagates W3C trace context through env vars and carriers, so a child continues the parent's trace", async () => {
    const tracing = memoryTracing();
    try {
      let env: Record<string, string> = {};
      await withSpan("parent", {}, () => {
        env = carrierEnv();
      });
      expect(env.TRACEPARENT).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      await withSpan("child", { parent: contextFromCarrier(carrierFromEnv(env)) }, () => undefined);
      const [parent, child] = tracing.spans();
      expect(child!.spanContext().traceId).toBe(parent!.spanContext().traceId);
      expect(child!.parentSpanContext?.spanId).toBe(parent!.spanContext().spanId);
      expect(contextFromCarrier({ traceparent: "garbage" })).toBeDefined();
    } finally {
      await tracing.shutdown();
    }
  });

  it("scrubs span names, attributes, events and status messages on export", async () => {
    const tracing = memoryTracing();
    try {
      registerPersonal(LEAK_PERSONAL.username);
      await withSpan(`clone ${LEAK_PERSONAL.repoUrl}`, { attributes: { "hangar.user_id": LEAK_PERSONAL.username, "url.full": LEAK_PERSONAL.repoUrl, "client.address": LEAK_PERSONAL.ipv4, note: `token ${LEAK_SECRETS.githubToken}` } }, (span) => {
        span.addEvent("progress", { path: LEAK_PERSONAL.homePath, secret: LEAK_SECRETS.secretValue });
        throw new Error(`denied for ${LEAK_PERSONAL.email} (${LEAK_SECRETS.personalToken})`);
      }).catch(() => undefined);
      expect(findLeaks(tracing.text())).toEqual([]);
      expect(tracing.spans()[0]!.attributes["hangar.user_id"]).toBe(pseudonym(LEAK_PERSONAL.username));
      expect(tracing.spans()[0]!.status.code).toBe(2);
    } finally {
      await tracing.shutdown();
    }
  });
});

describe("metrics", () => {
  it("serves Prometheus text with only bounded labels", async () => {
    const metrics = createMetrics({ service: "hangar-test", env: {} });
    metrics.counter("hangar_test_requests", "Requests").add(1, { route: "/v1/x/{id}", code: "ok", user_id: "alice", env_id: "env-1" });
    metrics.histogram("hangar_test_duration_seconds", "Durations", { unit: "s", buckets: [0.1, 1] }).record(0.5, { route: "/v1/x/{id}" });
    metrics.gauge("hangar_test_things", "Things").onCollect((observe) => observe(3, { state: "ready", provider: LEAK_PERSONAL.ipv4 }));
    const server = createServer((req, res) => metrics.handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const text = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`)).text();
    server.close();
    await metrics.shutdown();
    expect(text).toContain('hangar_test_requests_total{route="/v1/x/{id}",code="ok"} 1');
    expect(text).toMatch(/hangar_test_duration_seconds_bucket\{route="\/v1\/x\/\{id\}",le="1"\} 1/);
    expect(text).toContain('hangar_test_things{state="ready",provider="other"} 3');
    expect(text).not.toContain("alice");
    expect(text).not.toContain("env-1");
  });
});
