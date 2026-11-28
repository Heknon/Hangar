import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HangarError } from "@hangar/protocol";
import { memoryTracing, type MemoryTracing } from "@hangar/telemetry/testing";
import { withSpan } from "@hangar/telemetry";
import { cliClient, httpClient, inProcessClient } from "./client.ts";
import { serveProvider } from "./http.ts";
import { defineProvider } from "./provider.ts";

const unused = () => {
  throw new HangarError("internal", "not used in this test");
};
const provider = defineProvider("stub", {
  capabilities: unused,
  create: unused,
  start: unused,
  stop: unused,
  delete: unused,
  connect: unused,
  list: unused,
  status: ({ envId }) => ({ envId, owner: "o", state: "ready", createdAt: "t", lastActiveAt: "t", specHash: "h" }),
});

let tracing: MemoryTracing;
beforeEach(() => {
  tracing = memoryTracing();
});
afterEach(() => tracing.shutdown());

describe("trace context across provider transports", () => {
  it("passes TRACEPARENT to a CLI provider, and a stale one from the broker's env is not inherited", async () => {
    // The "provider" answers with the TRACEPARENT it was given, as an error message.
    const script = 'process.stdout.write(JSON.stringify({ error: { code: "internal", message: "tp=" + (process.env.TRACEPARENT ?? "none"), retryable: false } }))';
    const client = cliClient([process.execPath, "-e", script], { env: { ...process.env, TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01" } });
    const message = await withSpan("api", {}, () => client.call("status", { envId: "env-1" }).catch((error: Error) => error.message));
    const [call, api] = tracing.spans();
    expect(call!.name).toBe("provider status");
    expect(message).toBe(`tp=00-${api!.spanContext().traceId}-${call!.spanContext().spanId}-01`);
  });

  it("continues the caller's trace in an HTTP provider", async () => {
    const server = await serveProvider(provider, 0, { insecure: true });
    try {
      const client = httpClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await withSpan("api", {}, () => client.call("status", { envId: "env-1" }));
    } finally {
      server.close();
    }
    const byName = Object.fromEntries(tracing.spans().map((span) => [span.name, span]));
    const [api, call, handler] = [byName.api!, byName["provider status"]!, byName["stub status"]!];
    expect(new Set([api, call, handler].map((span) => span.spanContext().traceId)).size).toBe(1);
    expect(call.parentSpanContext?.spanId).toBe(api.spanContext().spanId);
    expect(handler.parentSpanContext?.spanId).toBe(call.spanContext().spanId);
    expect(handler.attributes["hangar.env_id"]).toBe("env-1");
  });

  it("nests an in-process provider's span under the call", async () => {
    await inProcessClient(provider).call("status", { envId: "env-2" });
    const [handler, call] = tracing.spans();
    expect(handler!.name).toBe("stub status");
    expect(handler!.parentSpanContext?.spanId).toBe(call!.spanContext().spanId);
  });
});
