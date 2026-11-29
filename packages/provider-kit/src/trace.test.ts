import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
  resume: unused,
  pause: unused,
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
    const [call, api] = (await tracing.spans());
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
    const byName = Object.fromEntries((await tracing.spans()).map((span) => [span.name, span]));
    const [api, call, handler] = [byName.api!, byName["provider status"]!, byName["serve status"]!];
    expect(new Set([api, call, handler].map((span) => span.spanContext().traceId)).size).toBe(1);
    expect(call.parentSpanContext?.spanId).toBe(api.spanContext().spanId);
    expect(handler.parentSpanContext?.spanId).toBe(call.spanContext().spanId);
    expect(handler.attributes["hangar.env_id"]).toBe("env-1");
  });

  it("nests an in-process provider's span under the call", async () => {
    await inProcessClient(provider).call("status", { envId: "env-2" });
    const [handler, call] = (await tracing.spans());
    expect(handler!.name).toBe("serve status");
    expect(handler!.parentSpanContext?.spanId).toBe(call!.spanContext().spanId);
  });

  it("answers a CLI verb at once when the collector does not answer: the provider flushes for at most a second, after it has replied", async () => {
    const bin = join(import.meta.dirname, "..", "..", "..", "apps", "cli", "src", "bin.ts");
    const env = { ...process.env, HANGAR_MEMORY_STATE: join(mkdtempSync(join(tmpdir(), "hangar-trace-")), "state.json") };
    const time = async (extra: Record<string, string>) => {
      const started = performance.now();
      await withSpan("api", {}, () => cliClient([process.execPath, bin, "provider", "serve", "memory"], { env: { ...env, ...extra } }).call("capabilities", {}));
      return performance.now() - started;
    };
    const baseline = await time({});
    // A blackholed address: connections hang rather than fail.
    const blackholed = await time({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://10.255.255.1:4318" });
    expect(blackholed - baseline).toBeLessThan(1600);
  });
});
