import { beforeAll, describe, expect, it } from "bun:test";
import { pseudonym, telemetryKeyConfigured } from "@hangar/telemetry";
import { capturingLogger, forgetTelemetryKey } from "@hangar/telemetry/testing";
import { GatewayFileConfig } from "./config.ts";
import { startGateway } from "./server.ts";
import { GATEWAY_SECRET, testBroker } from "./testkit.ts";

const gatewayConfig = (hashKey?: string, brokerUrl = "http://127.0.0.1:9") =>
  GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { brokerUrl, listen: { host: "127.0.0.1", port: 0 } }, ...(hashKey ? { telemetry: { hashKey } } : {}) });

// In order: the module-wide key is what these tests are about, so they start from none (another file in a
// shared process may have set one).
beforeAll(() => forgetTelemetryKey());
describe("telemetry keys", () => {
  it("a gateway without telemetry.hashKey that cannot ask the broker says its pseudonyms will not match the broker's", async () => {
    // Forgetting the key is a test helper only: the package itself offers no way to drop a configured key.
    expect(Object.keys(await import("@hangar/telemetry"))).not.toContain("forgetTelemetryKey");
    expect(telemetryKeyConfigured()).toBe(false);
    const logger = capturingLogger("hangar-gateway");
    const gateway = await startGateway(gatewayConfig(), { logger });
    await gateway.close();
    expect(logger.text()).toContain("could not get the deployment's telemetry key from the broker");
  });

  it("a gateway without telemetry.hashKey takes the deployment's key from the broker with the gateway secret", async () => {
    const t = await testBroker();
    const brokerPseudonym = pseudonym("alice");
    // As if in a process of its own.
    forgetTelemetryKey();
    const wrong = await fetch(`${t.url}/v1/internal/telemetry-key`, { headers: { authorization: "Bearer not-the-gateway-secret" } });
    expect(wrong.status).toBe(401);
    const gateway = await startGateway(gatewayConfig(undefined, t.url));
    expect([telemetryKeyConfigured(), pseudonym("alice")]).toEqual([true, brokerPseudonym]);
    await gateway.close();
    await t.close();
    forgetTelemetryKey();
  });

  it("a gateway takes telemetry.hashKey, and a broker in the same process keeps its own key", async () => {
    const gateway = await startGateway(gatewayConfig("gateway-hash-key-0123456789"));
    const gatewayPseudonym = pseudonym("alice");
    await gateway.close();
    const t = await testBroker({ config: { telemetry: { hashKey: "broker-hash-key-0123456789" } } });
    const brokerPseudonym = pseudonym("alice");
    expect(brokerPseudonym).not.toBe(gatewayPseudonym);
    // A gateway started inside the broker's process uses the broker's key, whatever its own file says.
    const inProcess = await startGateway(gatewayConfig("gateway-hash-key-0123456789"));
    expect(pseudonym("alice")).toBe(brokerPseudonym);
    await inProcess.close();
    await t.close();
  });
});
