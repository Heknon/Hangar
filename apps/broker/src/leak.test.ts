import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HangarError } from "@hangar/protocol";
import { inProcessClient, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { forgetRegistered, hashIp, pseudonym, setTelemetryKey } from "@hangar/telemetry";
import { capturingLogger, LEAK_PERSONAL, LEAK_SECRETS, leakReport, memoryTracing, type MemoryTracing } from "@hangar/telemetry/testing";
import { GatewayFileConfig } from "./config.ts";
import { startGateway, type RunningGateway } from "./server.ts";
import { GATEWAY_SECRET, spyClient, testBroker } from "./testkit.ts";

/**
 * The phase 1 leak test. Known secrets and personal data go in through every path the broker and gateway
 * log, trace, count or answer: request headers, paths, bodies, stored credentials, provider errors, repo
 * reads and gateway tokens. None may come out of logs, spans or metrics; no secret may come out of an API
 * response. Later phases add their paths to `paths` below and their outputs to the report.
 */

const TOKEN = LEAK_SECRETS.bearer;
const { email, displayName, username, ipv4, ipv6, repoUrl, environmentName, homePath, userAgent, ldapDn } = LEAK_PERSONAL;
/** Every fixture in one string, as an error message that echoes everything it was given. */
const everything = [...Object.values(LEAK_SECRETS), ...Object.values(LEAK_PERSONAL)].join(" | ");

let tracing: MemoryTracing;
const logger = capturingLogger("hangar-broker");
const gatewayLogger = capturingLogger("hangar-gateway");
const responses: Record<string, string> = {};
let t: Awaited<ReturnType<typeof testBroker>>;
let gateway: RunningGateway;
let metricsText = "";
let gatewayMetricsText = "";

/** A provider that fails a create labelled `fail` with a message repeating every secret and name, as a careless backend might. */
function leakyProvider(): ProviderClient {
  const inner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
  return {
    description: inner.description,
    async call(verb, request) {
      if (verb === "create" && (request as { labels?: Record<string, string> }).labels?.fail === "yes") throw new HangarError("backend_unavailable", `provider failed: ${everything}`);
      return inner.call(verb, request);
    },
  };
}

beforeAll(async () => {
  forgetRegistered();
  setTelemetryKey(Buffer.alloc(32, 9));
  tracing = memoryTracing("hangar-broker");
  const provider = spyClient(leakyProvider());
  t = await testBroker({
    logger,
    providers: { local: provider },
    repoReader: {
      async read({ url }) {
        throw new HangarError("backend_unavailable", `cannot read ${url} into ${homePath} for ${email} (${ldapDn}) with Bearer ${LEAK_SECRETS.githubToken}`);
      },
    },
    env: { ...process.env, AWS_ACCESS_KEY_ID: LEAK_SECRETS.awsAccessKeyId, AWS_SECRET_ACCESS_KEY: LEAK_SECRETS.awsSecretAccessKey },
    config: {
      auth: { tokens: { [TOKEN]: { user: username, name: displayName } } },
      snapshots: { store: { kind: "s3", endpoint: "http://127.0.0.1:9", bucket: "snapshots" } },
      telemetry: { environmentEndpoint: "http://otel.internal:4318" },
    },
  });
  gateway = await startGateway(GatewayFileConfig.parse({ publicUrl: "https://hangar.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port: 0 }, brokerUrl: t.url } }), { logger: gatewayLogger });

  const call = async (name: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${t.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "user-agent": userAgent,
        "x-forwarded-for": `${ipv4}, ${ipv6}`,
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    responses[name] = `${response.status} ${JSON.stringify([...response.headers])} ${await response.text()}`;
  };

  // The paths: a stored secret used by a create, names in paths and bodies, errors that echo input.
  await call("credential", "PUT", "/v1/me/credentials/gitlab", { value: LEAK_SECRETS.secretValue });
  await call("create-with-secret", "POST", "/v1/environments", { template: "python", labels: { name: environmentName } });
  await call("template-by-name", "GET", `/v1/templates/${environmentName}`);
  await call("template-create", "POST", "/v1/templates", { name: environmentName, description: `${email} ${homePath}`, spec: { image: `registry.internal/${username}/img:1` } });
  await call("create-from-repo", "POST", "/v1/environments", { repo: { url: repoUrl } });
  await call("provider-error", "POST", "/v1/environments", { template: "default", labels: { fail: "yes", owner: displayName } });
  await call("bad-json", "POST", "/v1/me/tokens", undefined, { "content-type": "application/json" });
  await call("wrong-token", "GET", "/v1/me", undefined, { authorization: `Bearer ${LEAK_SECRETS.personalToken}` });
  await call("environment-credential", "GET", "/v1/environment/credentials", undefined, { authorization: `Bearer ${LEAK_SECRETS.environmentToken}` });
  await call("readyz", "GET", "/readyz");
  metricsText = await (await fetch(`${t.url}/metrics`)).text();

  // The gateway: a token in the query (it becomes a cookie), a rejected one, and an upgrade.
  const created = provider.calls.find((c) => c.verb === "create");
  expect(created, "the create with a secret reached the provider").toBeDefined();
  const jwt = await t.broker.signer.sign({ envId: "env-leak", user: username, upstream: "ws://127.0.0.1:9/", runtime: "echo" }, new Date(Date.now() + 60_000));
  for (const [name, path] of [
    ["gateway-query-token", `/e/env-leak/echo/${homePath}?hangar_token=${jwt}`],
    ["gateway-bad-token", `/e/env-leak/echo/?hangar_token=${LEAK_SECRETS.googleOauth}`],
  ] as const) {
    const response = await fetch(`${gateway.url}${path}`, { headers: { "user-agent": userAgent, "x-forwarded-for": ipv4 } });
    responses[name] = `${response.status} ${await response.text()}`;
  }
  await new Promise<void>((resolve) => {
    const socket = new WebSocket(`${gateway.url.replace("http", "ws")}/e/env-leak/echo/?hangar_token=${jwt}`, { headers: { "x-forwarded-for": ipv6 } });
    socket.on("error", () => resolve());
    socket.on("unexpected-response", () => resolve());
    socket.on("open", () => (socket.close(), resolve()));
  });
  gatewayMetricsText = await (await fetch(`${gateway.url}/metrics`)).text();
}, 60_000);

afterAll(async () => {
  await gateway?.close();
  await t?.close();
  await tracing?.shutdown();
});

describe("leak test: secrets and personal data", () => {
  it("exercised every path (so a clean result means something)", () => {
    expect(Object.keys(responses)).toHaveLength(12);
    expect(responses["provider-error"]).toMatch(/^503/);
    expect(responses["create-from-repo"]).toMatch(/^503/);
    expect(responses["template-by-name"]).toMatch(/^404/);
    expect(responses["gateway-bad-token"]).toMatch(/^401/);
    expect(logger.lines.length).toBeGreaterThan(10);
    expect(tracing.spans().length).toBeGreaterThan(20);
  });

  it("lets no secret or personal data out of logs, spans or metrics, and no secret out of an API response", () => {
    expect(leakReport({ "broker logs": logger.text(), "gateway logs": gatewayLogger.text(), spans: tracing.text(), "broker metrics": metricsText, "gateway metrics": gatewayMetricsText }, responses)).toEqual({});
  });

  it("still tells the caller what failed, with the names they chose", () => {
    expect(responses["template-by-name"]).toContain(environmentName);
    expect(responses["provider-error"]).toContain("provider failed");
  });

  it("carries the same pseudonym for the same user, and the client address hashed for today", () => {
    const requests = logger.lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.msg === "Request" && line.user_id);
    expect(new Set(requests.map((line) => line.user_id))).toEqual(new Set([pseudonym(username)]));
    expect(new Set(requests.map((line) => line.client_ip))).toEqual(new Set([hashIp("127.0.0.1")]));
    const server = tracing.spans().find((span) => span.name === "POST /v1/environments")!;
    expect(server.attributes["hangar.user_id"]).toBe(pseudonym(username));
  });
});
