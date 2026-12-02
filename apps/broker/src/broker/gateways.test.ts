import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConnectResponse, Environment, GatewayCreated, GatewayView, ProviderView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import type { KubeObject } from "@hangar/provider-kubernetes";
import { FakeKubeApi } from "../../../../providers/kubernetes/src/fake-api.ts";
import { startGateway, startRegisteredGateway, type RunningGateway } from "../server.ts";
import { silentLogger } from "@hangar/telemetry";
import { readAudit, testBroker, TOKENS } from "../testkit.ts";

let fake: FakeKubeApi;
const closers: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  fake = new FakeKubeApi();
  const server = await fake.listen();
  closers.push(() => fake.close());
  const object = (extra: Record<string, unknown>) => ({ metadata: { name: "x" }, ...extra }) as KubeObject;
  fake.put("/version", object({ gitVersion: "v1.31.2" }));
  fake.put("/api/v1/namespaces/team-a", object({}));
  apiServer = server;
});
let apiServer = "";

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function setup() {
  const t = await testBroker({
    config: { userProviders: { enabled: true, allowInsecureTls: true, bundleImage: "registry.internal/bundle:1", networkProfiles: { restricted: { egress: [] }, open: { egress: ["0.0.0.0/0"] } } } },
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
  });
  closers.push(t.close);
  return { ...t, alice: t.as(TOKENS.alice), bob: t.as(TOKENS.bob) };
}

const provider = (extra: Record<string, unknown> = {}) => ({ name: "team-a", kind: "kubernetes", apiServer, namespace: "team-a", auth: { method: "token", token: fake.token }, ...extra });

/** A plain upstream standing in for a runtime: it answers with what reached it. */
async function upstream(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url, user: req.headers["x-hangar-user"] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function registered(t: Awaited<ReturnType<typeof setup>>, token: string): Promise<RunningGateway> {
  const gateway = await startRegisteredGateway({ brokerUrl: t.url, token, listen: { host: "127.0.0.1", port: 0 }, logger: silentLogger });
  closers.push(gateway.close);
  return gateway;
}

describe("gateways people run", () => {
  it("are registered with a token shown once, kept to their owner, and used only after a signed round trip works", async () => {
    const t = await setup();
    // Registered at the address it will listen on: start it first on a port of its own choosing.
    const placeholder = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9" })).body;
    expect(placeholder.token).toStartWith("hgw_");
    expect(placeholder.command).toBe("HANGAR_GATEWAY_TOKEN=<token> hangar gateway start --broker https://hangar.test --listen 0.0.0.0:8081");
    const gateway = await registered(t, placeholder.token);
    const real = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: gateway.url })).body;

    // Nobody answers at the first one's address.
    const down = (await t.alice<GatewayView>("POST", `/v1/gateways/${placeholder.id}:check`)).body;
    expect(down.lastError).toStartWith("the gateway did not answer at http://127.0.0.1:9");
    // At the second's address runs the first's gateway: it answers, but for another registration.
    const other = (await t.alice<GatewayView>("POST", `/v1/gateways/${real.id}:check`)).body;
    expect(other.lastError).toBe("the gateway refused the check: it runs with another registration's token, or does not trust this broker's keys");
    // Point the first registration at where its gateway runs, and it checks out.
    await t.alice("DELETE", `/v1/gateways/${placeholder.id}`);
    const right = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: gateway.url })).body;
    const gateway2 = await registered(t, right.token);
    await t.broker.store.db.query("update gateways set url = $2 where id = $1", [right.id, gateway2.url]);
    const ok = (await t.alice<GatewayView>("POST", `/v1/gateways/${right.id}:check`)).body;
    expect([ok.verifiedAt !== undefined, ok.lastError]).toEqual([true, undefined]);

    // Bob sees none of hers, and cannot touch them.
    expect((await t.bob<{ items: GatewayView[] }>("GET", "/v1/gateways")).body.items).toEqual([]);
    expect((await t.bob("POST", `/v1/gateways/${right.id}:check`)).status).toBe(404);
    expect((await t.bob("DELETE", `/v1/gateways/${right.id}`)).status).toBe(404);
    expect((await t.alice<{ items: GatewayView[] }>("GET", "/v1/gateways")).body.items.map((g) => g.id)).toEqual([real.id, right.id]);
    // The token never comes back, and never reaches the audit trail.
    expect(JSON.stringify((await t.alice("GET", "/v1/gateways")).body)).not.toContain("hgw_");
    expect(JSON.stringify(readAudit(t.dataDir))).not.toContain("hgw_");

    // A gateway token that is not registered is refused at start.
    expect(registered(t, "hgw_not-a-registered-token")).rejects.toThrow("does not know this gateway token");
  });

  it("accept only the tokens minted for them, and the broker's gateway none of theirs", async () => {
    const t = await setup();
    const app = await upstream();
    const created = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9" })).body;
    const mine = await registered(t, created.token);
    const theirs = await registered(t, (await t.bob<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9" })).body.token);
    const operators = await startGateway({ publicUrl: "https://hangar.test", gatewaySecret: "gateway-secret-0123456789", gateway: { brokerUrl: t.url, listen: { host: "127.0.0.1", port: 0 }, idleTimeoutMinutes: 60, activityIntervalSeconds: 30 }, telemetry: { hashKey: "a-hash-key-of-sixteen", metrics: {} } }, { logger: silentLogger });
    closers.push(operators.close);
    const envId = "env-0a1b2c3d";
    const expires = new Date(Date.now() + 60_000);
    const sign = (gw?: string) => t.broker.signer.sign({ envId, user: "alice", upstream: app.url, runtime: "code", ...(gw ? { gw } : {}) }, expires);
    const get = async (at: RunningGateway, token: string) => {
      const response = await fetch(`${at.url}/e/${envId}/code/x`, { headers: { authorization: `Bearer ${token}` } });
      return [response.status, response.headers.get("x-hangar-gateway")];
    };
    expect(await get(mine, await sign(created.id))).toEqual([200, null]);
    expect(await get(theirs, await sign(created.id))).toEqual([401, "token-rejected"]);
    expect(await get(mine, await sign())).toEqual([401, "token-rejected"]);
    expect(await get(operators, await sign(created.id))).toEqual([401, "token-rejected"]);
    expect(await get(operators, await sign())).toEqual([200, null]);
    // A check token is for checks only: no gateway opens an environment with it.
    const check = await t.broker.signer.sign({ envId: "hangar-gateway-check", user: "alice", upstream: app.url, runtime: "code", gw: created.id, nonce: "n" }, expires);
    expect(await get(mine, check)).toEqual([401, "token-rejected"]);
  });

  it("serve the providers they are attached to: connect goes through them while they pass their check, and not otherwise", async () => {
    const t = await setup();
    const gw = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9", hostSuffix: "gw.example.test" })).body;
    const bobs = (await t.bob<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9" })).body;
    // Only her own (or her orgs') gateways attach to her providers.
    const refused = await t.alice("POST", "/v1/providers", provider({ gateway: bobs.id }));
    expect([refused.status, refused.body.error?.path]).toEqual([400, "gateway"]);
    expect((await t.alice<ProviderView>("POST", "/v1/providers", provider({ gateway: gw.id }))).body.gateway).toBe(gw.id);
    const env = (await t.alice<Environment>("POST", "/v1/environments", { provider: "team-a" })).body;

    // Never checked: connect says what to do rather than handing out URLs nobody serves.
    const unchecked = await t.alice("POST", `/v1/environments/${env.envId}:connect`);
    expect([unchecked.status, unchecked.body.error?.code, unchecked.body.error?.message]).toEqual([503, "backend_unavailable", `gateway ${gw.id} has not passed a check yet; start it, then check it (POST /v1/gateways/${gw.id}:check)`]);
    // Checked: connect reaches the provider (whose answer the fake cluster decides), past the gateway.
    await t.broker.store.setGatewayCheck(gw.id, new Date().toISOString(), undefined);
    const checked = await t.alice<ConnectResponse & { error?: { code: string } }>("POST", `/v1/environments/${env.envId}:connect`);
    expect(checked.body.error?.code).not.toBe("backend_unavailable");
    // A failed check stops it again.
    await t.broker.store.setGatewayCheck(gw.id, new Date().toISOString(), "the gateway answered 502");
    expect((await t.alice("POST", `/v1/environments/${env.envId}:connect`)).body.error?.message).toBe(`gateway ${gw.id} failed its last check (the gateway answered 502); fix it, then check it again`);
    // Attached, it stays: removing the gateway first means detaching it.
    expect((await t.alice("DELETE", `/v1/gateways/${gw.id}`)).body.error?.message).toBe(`gateway ${gw.id} is attached to provider alice/team-a; detach it first`);
  });

  it("report activity only for the environments they serve", async () => {
    const t = await setup();
    const gw = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9" })).body;
    await t.alice("POST", "/v1/providers", provider({ gateway: gw.id }));
    const served = (await t.alice<Environment>("POST", "/v1/environments", { provider: "team-a" })).body;
    const other = (await t.bob<Environment>("POST", "/v1/environments", { provider: "local", template: "default" })).body;
    const before = async (id: string) => (await t.broker.store.getEnv(id))!.lastActiveAt;
    const [servedAt, otherAt] = [await before(served.envId), await before(other.envId)];
    await Bun.sleep(5);
    const report = (token: string) => fetch(`${t.url}/v1/internal/activity`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ envIds: [served.envId, other.envId] }) });
    expect((await report("hgw_unknown")).status).toBe(401);
    expect((await report(gw.token)).status).toBe(200);
    expect(await before(served.envId)).not.toBe(servedAt);
    expect(await before(other.envId)).toBe(otherAt);
  });
});
