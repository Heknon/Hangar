import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "bun:test";
import { addContext, addPersonal, addSecrets, currentContext, withContext } from "./context.ts";
import { createLogger } from "./logger.ts";
import { createMetrics } from "./metrics.ts";
import { forgetSecrets, pseudonym } from "./redact.ts";
import { findLeaks, LEAK_PERSONAL, LEAK_SECRETS, memoryTracing } from "./testing.ts";
import { carrierEnv, carrierFromEnv, contextFromCarrier, currentCarrier, failSpan, initTracing, linkTo, SpanStatusCode, trace, withoutTracing, withSpan, type Span } from "./tracing.ts";

afterEach(() => forgetSecrets());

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
    logger.warn("Cloning failed", {
      error: new Error(`clone of ${LEAK_PERSONAL.repoUrl} into ${LEAK_PERSONAL.homePath} failed for ${LEAK_PERSONAL.email} with Bearer ${LEAK_SECRETS.bearer}`),
      name: LEAK_PERSONAL.displayName,
      secrets: { key: LEAK_SECRETS.secretValue },
      client_ip: LEAK_PERSONAL.ipv6,
      user_agent: LEAK_PERSONAL.userAgent,
      buffer: Buffer.from(LEAK_SECRETS.secretValue),
      big: 10n,
    });
    expect(lines).toHaveLength(1);
    expect(findLeaks(lines.join("\n"))).toEqual([]);
    expect(Object.keys(JSON.parse(lines[0]!))).not.toContain("name");
  });

  it("names dropped fields at debug level only", () => {
    const lines: string[] = [];
    createLogger({ service: "hangar-test", level: "debug", write: (line) => lines.push(line) }).info("Done", { template: "x", count: 2 });
    createLogger({ service: "hangar-test", level: "info", write: (line) => lines.push(line) }).info("Done", { template: "x", count: 2 });
    expect(JSON.parse(lines[0]!)).toMatchObject({ count: 2, dropped: ["template"] });
    expect(JSON.parse(lines[1]!)).not.toHaveProperty("dropped");
  });

  it("writes readable lines in local mode with only the message, step and error, secrets and home paths removed", () => {
    const lines: string[] = [];
    const logger = createLogger({ service: "hangar-bundle", mode: "local", write: (line) => lines.push(line) });
    logger.info("Bootstrap step started", { step: "clone", repo: LEAK_PERSONAL.repoUrl, token: LEAK_SECRETS.githubToken, env_id: "env-1" });
    logger.error("Bootstrap step failed", { step: "clone", error: new Error(`cannot read ${LEAK_PERSONAL.homePath} with ${LEAK_SECRETS.githubToken}`) });
    expect(lines).toEqual(["hangar: [clone] Bootstrap step started", "hangar: [clone] Bootstrap step failed: cannot read /home/~/projects/engine with [redacted]"]);
  });
});

describe("tracing", () => {
  it("does nothing without an endpoint: no provider, non-recording spans, nothing to propagate", async () => {
    const tracing = await initTracing({ service: "hangar-test", env: {} });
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
      const off = await initTracing({ service: "hangar-test", env: {} });
      await withSpan("idle", {}, () => undefined);
      await off.flush();
      expect(paths).toEqual([]);
      const on = await initTracing({ service: "hangar-test", env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } });
      await withSpan("busy", {}, () => undefined);
      await on.shutdown();
      expect(paths).toEqual(["/v1/traces"]);
    } finally {
      server.close();
    }
  });

  it("turns itself off, never failing its caller, on a bad endpoint", async () => {
    for (const endpoint of ["not a url", "ftp://collector.internal"]) expect((await initTracing({ service: "hangar-test", env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } })).enabled).toBe(false);
  });

  it("gives up flushing to an unreachable collector after the cap", async () => {
    const tracing = await initTracing({ service: "hangar-test", endpoint: "http://10.255.255.1:4318", exportTimeoutMs: 30_000 });
    await withSpan("lost", {}, () => undefined);
    const started = performance.now();
    await tracing.shutdown(300);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("records nothing under withoutTracing", async () => {
    const tracing = memoryTracing();
    try {
      await withSpan("outer", {}, () => withoutTracing(() => withSpan("inner", {}, () => undefined)));
      expect((await tracing.spans()).map((span) => span.name)).toEqual(["outer"]);
    } finally {
      await tracing.shutdown();
    }
  });

  it("links a span to an earlier trace without making it the parent", async () => {
    const tracing = memoryTracing();
    try {
      await withSpan("again", { links: linkTo({ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }) }, () => undefined);
      const [span] = (await tracing.spans());
      expect(span!.parentSpanContext).toBeUndefined();
      expect(span!.links[0]!.context.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    } finally {
      await tracing.shutdown();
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
      const [parent, child] = (await tracing.spans());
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
      await withSpan(`clone ${LEAK_PERSONAL.repoUrl}`, { attributes: { "hangar.user_id": LEAK_PERSONAL.username, "url.full": LEAK_PERSONAL.repoUrl, "client.address": LEAK_PERSONAL.ipv4, note: `token ${LEAK_SECRETS.githubToken}` } }, (span) => {
        span.addEvent("progress", { path: LEAK_PERSONAL.homePath, secret: LEAK_SECRETS.secretValue });
        throw new Error(`denied for ${LEAK_PERSONAL.email} (${LEAK_SECRETS.personalToken})`);
      }).catch(() => undefined);
      expect(findLeaks((await tracing.text()))).toEqual([]);
      expect((await tracing.spans())[0]!.attributes["hangar.user_id"]).toBe(pseudonym(LEAK_PERSONAL.username));
      expect((await tracing.spans())[0]!.status.code).toBe(2);
    } finally {
      await tracing.shutdown();
    }
  });

  it("scrubs a call's own secrets and names out of its spans, though the batch is exported after the call", async () => {
    const tracing = memoryTracing();
    try {
      await withContext({}, async () => {
        addSecrets([LEAK_SECRETS.secretValue]);
        addPersonal([LEAK_PERSONAL.displayName, LEAK_PERSONAL.environmentName]);
        await withSpan(`GET ${LEAK_PERSONAL.environmentName}`, {}, () => {
          throw new Error(`${LEAK_PERSONAL.displayName} saw ${LEAK_SECRETS.secretValue}`);
        }).catch(() => undefined);
        // A span that ends outside the call (a socket's close) still uses the call's scope from its start.
        const later = trace.getTracer("t").startSpan(`later ${LEAK_PERSONAL.environmentName}`);
        setTimeout(() => withContext({}, () => later.end()), 5);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const text = await tracing.text();
      expect(findLeaks(text, { secretValue: LEAK_SECRETS.secretValue, displayName: LEAK_PERSONAL.displayName, environmentName: LEAK_PERSONAL.environmentName })).toEqual([]);
      expect((await tracing.spans()).map((span) => span.name)).toEqual(["GET [name]", "later [name]"]);
    } finally {
      await tracing.shutdown();
    }
  });

  it("scrubs a span that ends outside the call that started it, with the scope from its start", async () => {
    const tracing = memoryTracing();
    try {
      let span: Span | undefined;
      await withContext({}, async () => {
        addSecrets([LEAK_SECRETS.secretValue]);
        addPersonal([LEAK_PERSONAL.environmentName]);
        span = trace.getTracer("t").startSpan(`upgrade ${LEAK_PERSONAL.environmentName}`);
        span.setStatus({ code: SpanStatusCode.ERROR, message: `closed with ${LEAK_SECRETS.secretValue}` });
      });
      // Ended from a timer set outside the call: no scope is active here.
      await new Promise<void>((resolve) => setTimeout(() => (span!.end(), resolve()), 5));
      const [exported] = await tracing.spans();
      expect(exported!.name).toBe("upgrade [name]");
      expect(exported!.status.message).toBe("closed with [redacted]");
    } finally {
      await tracing.shutdown();
    }
  });

  it("scrubs a status set directly when the span ends, in the call's scope", async () => {
    const tracing = memoryTracing();
    try {
      await withContext({}, async () => {
        addSecrets([LEAK_SECRETS.secretValue]);
        const span = trace.getTracer("t").startSpan("direct");
        span.setStatus({ code: SpanStatusCode.ERROR, message: `raw ${LEAK_SECRETS.secretValue} for ${LEAK_PERSONAL.email}` });
        span.end();
      });
      const [exported] = await tracing.spans();
      expect(exported!.status.message).toBe("raw [redacted] for [email]");
    } finally {
      await tracing.shutdown();
    }
  });

  it("failSpan scrubs the message itself, before any processor sees it", async () => {
    let status: { message?: string } = {};
    const span = { setStatus: (value: { message?: string }) => (status = value), setAttribute: () => span } as unknown as Span;
    await withContext({}, async () => {
      addSecrets([LEAK_SECRETS.secretValue]);
      addPersonal([LEAK_PERSONAL.displayName]);
      failSpan(span, new Error(`${LEAK_PERSONAL.displayName} saw ${LEAK_SECRETS.secretValue}`));
    });
    expect(status.message).toBe("[name] saw [redacted]");
  });

  it("never takes or sends tracestate", async () => {
    const tracing = memoryTracing();
    try {
      const parent = contextFromCarrier({ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", tracestate: "usr=adalovelace,mail=ada" });
      let carrier = {};
      await withSpan("child", { parent }, () => {
        carrier = { ...currentCarrier(), ...carrierEnv() };
      });
      expect(JSON.stringify(carrier)).not.toContain("adalovelace");
      expect(Object.keys(carrier).sort()).toEqual(["TRACEPARENT", "traceparent"]);
      expect(await tracing.text()).not.toContain("adalovelace");
    } finally {
      await tracing.shutdown();
    }
  });

  it("propagates a not-sampled context where tracing is suppressed, and a provider records no root for an untraced call", async () => {
    const tracing = memoryTracing("hangar-provider-test", { rootSampled: false });
    try {
      let carrier: { traceparent?: string } = {};
      await withSpan("outer", {}, () => withoutTracing(() => (carrier = currentCarrier())));
      expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
      await withSpan("from a poll", { parent: contextFromCarrier(carrier) }, () => undefined);
      await withSpan("no context at all", {}, () => undefined);
      expect((await tracing.spans()).map((span) => span.name)).toEqual([]);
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
