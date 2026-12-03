import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConnectResponse, Environment, ExposedPort, GatewayCreated, GatewayView, ProviderView } from "@hangar/protocol";
import { decodeJwt } from "jose";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import type { KubeObject } from "@hangar/provider-kubernetes";
import { FakeKubeApi } from "../../../../providers/kubernetes/src/fake-api.ts";
import { startGateway, startRegisteredGateway, type RunningGateway } from "../server.ts";
import { silentLogger } from "@hangar/telemetry";
import { readAudit, testBroker, TOKENS } from "../testkit.ts";
import { GATEWAY_CHECK_FAILED } from "./gateways.ts";
import { allowList, isPublic, resolveAllowed } from "./outbound.ts";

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

/** `allowPrivate`: these tests run their gateways on loopback, which broker.yaml must allow by name. */
async function setup(allowPrivate: string[] = ["127.0.0.0/8"]) {
  const t = await testBroker({
    config: { gateways: { allowPrivate }, userProviders: { enabled: true, allowInsecureTls: true, bundleImage: "registry.internal/bundle:1", networkProfiles: { restricted: { egress: [] }, open: { egress: ["0.0.0.0/0"] } } } },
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
  it("are checked only at a public address, or one broker.yaml allows: no query, no redirects, one answer for every failure (S1)", async () => {
    // Something internal the broker can reach, that nobody outside should.
    const seen: string[] = [];
    const internal = createServer((req, res) => {
      seen.push(`${req.headers.host} ${req.url}`);
      if (req.url!.startsWith("/redirect")) return void res.writeHead(302, { location: `http://127.0.0.2:${(internal.address() as AddressInfo).port}/admin` }).end();
      res.writeHead(403).end();
    });
    await new Promise<void>((resolve) => internal.listen(0, "0.0.0.0", resolve));
    closers.push(() => new Promise<void>((resolve) => internal.close(() => resolve())));
    const port = (internal.address() as AddressInfo).port;

    const t = await setup([]);
    const check = async (url: string) => {
      const made = await t.bob<GatewayCreated>("POST", "/v1/gateways", { url });
      expect(made.status, url).toBe(201);
      return (await t.bob<GatewayView>("POST", `/v1/gateways/${made.body.id}:check`)).body.lastError;
    };
    const failures = new Set<string | undefined>();
    for (const url of [`http://127.0.0.1:${port}/admin`, `http://localhost:${port}`, `http://[::1]:${port}`, `http://[::ffff:127.0.0.1]:${port}`, `http://169.254.169.254`, `http://10.255.255.1:${port}`, `http://127.0.0.1:1`]) {
      failures.add(await check(url));
    }
    // Nothing was asked of it, and every failure reads the same: the answer tells nothing about what is there.
    expect(seen).toEqual([]);
    expect([...failures]).toEqual([GATEWAY_CHECK_FAILED]);

    // Only an address and a path: nothing a check could append to.
    for (const url of [`http://gw.example.test/x?a=`, `http://gw.example.test/#x`, `http://user:pass@gw.example.test`]) {
      const refused = await t.bob("POST", "/v1/gateways", { url });
      expect([refused.status, refused.body.error?.path], url).toEqual([400, "url"]);
    }

    // What broker.yaml allows is checked, and a redirect is not followed anywhere.
    const allowed = await setup(["127.0.0.1/32"]);
    const made = (await allowed.bob<GatewayCreated>("POST", "/v1/gateways", { url: `http://127.0.0.1:${port}/redirect` })).body;
    expect((await allowed.bob<GatewayView>("POST", `/v1/gateways/${made.id}:check`)).body.lastError).toBe(GATEWAY_CHECK_FAILED);
    expect(seen).toEqual([`127.0.0.1:${port} /redirect/.hangar/check`]);
  });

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
    expect(down.lastError).toBe(GATEWAY_CHECK_FAILED);
    // At the second's address runs the first's gateway: it answers, but for another registration.
    const other = (await t.alice<GatewayView>("POST", `/v1/gateways/${real.id}:check`)).body;
    expect(other.lastError).toBe(GATEWAY_CHECK_FAILED);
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
    // Removing the gateway detaches it from what it served: connect then says it is gone.
    expect((await t.alice("DELETE", `/v1/gateways/${gw.id}`)).status).toBe(200);
    expect((await t.alice<ProviderView>("GET", "/v1/providers/team-a")).body.gateway).toBeUndefined();
  });

  it("of an org attach only by its admins, and stop serving someone who is no longer one (O1)", async () => {
    const t = await setup();
    await t.bob("GET", "/v1/me");
    expect((await t.alice("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    const gw = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: "http://127.0.0.1:9", org: "acme" })).body;
    await t.broker.store.setGatewayCheck(gw.id, new Date().toISOString(), undefined);
    const bobs = (gateway: string) => t.bob("POST", "/v1/providers", provider({ name: "team-b", gateway }));
    // An outsider learns nothing about it: it reads as a gateway that does not exist.
    const outsider = await bobs(gw.id);
    const missing = await bobs("gw-000000000000");
    expect([outsider.status, outsider.body.error?.message.replace(gw.id, "gw-000000000000")]).toEqual([missing.status, missing.body.error?.message]);
    // A plain member does not attach the org's gateway to a provider of their own.
    expect((await t.alice("POST", "/v1/orgs/acme/members", { user: "bob" })).status).toBe(200);
    const member = await bobs(gw.id);
    expect([member.status, member.body.error?.path]).toEqual([400, "gateway"]);
    // As an admin, he does; once he is not one, his provider no longer goes through it, and leaving detaches it.
    await t.alice("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" });
    expect((await bobs(gw.id)).status).toBe(201);
    const env = (await t.bob<Environment>("POST", "/v1/environments", { provider: "team-b" })).body;
    expect((await t.bob("POST", `/v1/environments/${env.envId}:connect`)).body.error?.code).not.toBe("backend_unavailable");
    await t.alice("POST", "/v1/orgs/acme/members", { user: "bob", role: "member" });
    const demoted = await t.bob("POST", `/v1/environments/${env.envId}:connect`);
    expect([demoted.status, demoted.body.error?.code]).toEqual([503, "backend_unavailable"]);
    await t.alice("DELETE", "/v1/orgs/acme/members/bob");
    expect((await t.bob<ProviderView>("GET", "/v1/providers/team-b")).body.gateway).toBeUndefined();
    // Nothing about who uses it reaches the org's admins: deleting it just detaches whatever still does.
    await t.alice("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" });
    expect((await t.bob("PUT", "/v1/providers/team-b", provider({ name: "team-b", gateway: gw.id }))).status).toBe(200);
    const deleted = await t.alice("DELETE", `/v1/gateways/${gw.id}`);
    expect([deleted.status, JSON.stringify(deleted.body)]).toEqual([200, "{}"]);
    expect((await t.bob<ProviderView>("GET", "/v1/providers/team-b")).body.gateway).toBeUndefined();
  });

  it("are dialled by :run and the rename push only at an address checked now, and pinned (round 2, S4)", async () => {
    // What answers behind the registered gateway's name: an internal service, after DNS changed since the check.
    const seen: string[] = [];
    const internal = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(404).end("internal admin says no");
    });
    await new Promise<void>((resolve) => internal.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => internal.close(() => resolve())));
    const port = (internal.address() as AddressInfo).port;
    const attempt = async (allowPrivate: string[]) => {
      seen.length = 0;
      const t = await setup(allowPrivate);
      const gw = (await t.alice<GatewayCreated>("POST", "/v1/gateways", { url: `http://localhost:${port}` })).body;
      await t.broker.store.setGatewayCheck(gw.id, new Date().toISOString(), undefined);
      expect((await t.alice("POST", "/v1/providers", provider({ gateway: gw.id }))).status).toBe(201);
      const env = (await t.alice<Environment>("POST", "/v1/environments", { provider: "team-a" })).body;
      const providers = t.broker.providers as unknown as { forEnv: (row: { envId: string }) => Promise<{ call: (method: string, input: unknown) => Promise<unknown> }> };
      const original = providers.forEnv.bind(providers);
      // The fake cluster runs no pod: the provider's connect answer stands in for one.
      providers.forEnv = async (row) => {
        const real = await original(row);
        return row.envId === env.envId ? { call: async (method, input) => (method === "connect" ? { endpoints: [{ runtime: "control", kind: "ws", url: "http://10.1.2.3:8080" }] } : real.call(method, input)) } : real;
      };
      await t.broker.store.db.query("update environments set state = 'ready', desired_state = 'running' where env_id = $1", [env.envId]);
      const run = await t.alice<{ error?: { message: string } }>("POST", `/v1/environments/${env.envId}:run`, { argv: ["id"] });
      const upgraded = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpRequest(`${t.url}/v1/environments/${env.envId}:run`, {
          headers: { authorization: `Bearer ${TOKENS.alice}`, connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
        });
        request.on("upgrade", (response, socket) => (socket.destroy(), resolve({ status: response.statusCode ?? 0, body: "" })));
        request.on("response", (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk)).on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        });
        request.on("error", reject);
        request.end();
      });
      const renamed = await t.alice("PATCH", `/v1/environments/${env.envId}`, { name: "renamed" });
      expect([renamed.status, renamed.body]).toEqual([200, expect.anything()]);
      return { run, upgraded, seen: [...seen] };
    };

    // Not a public address, and not one broker.yaml allows: never dialled, by any of the three.
    const refused = await attempt([]);
    expect(refused.seen).toEqual([]);
    expect([refused.run.status, refused.upgraded.status]).toEqual([503, 503]);
    for (const message of [refused.run.body.error?.message ?? "", refused.upgraded.body]) {
      expect(message).toContain("could not reach your gateway");
      expect(message).not.toContain("404");
    }

    // Allowed: dialled at the address checked; what answers there is still not said back.
    const allowed = await attempt(["127.0.0.0/8", "::1/128"]);
    expect(allowed.seen.filter((each) => each.endsWith("/control/")).length).toBeGreaterThanOrEqual(2);
    expect([allowed.run.status, allowed.upgraded.status]).toEqual([503, 503]);
    for (const message of [allowed.run.body.error?.message ?? "", allowed.upgraded.body]) {
      expect(message).toContain("could not reach your gateway");
      expect(message).not.toContain("404");
    }
  });

  it("serve the previews of what they serve, which take no share links (round 2, S3)", async () => {
    const t = await testBroker({
      config: { gatewayUrl: "https://gw.operator.test", gatewayHostSuffix: "envs.test", gateways: { allowPrivate: ["127.0.0.0/8"] }, userProviders: { enabled: true, allowInsecureTls: true, bundleImage: "registry.internal/bundle:1", networkProfiles: { restricted: { egress: [] }, open: { egress: ["0.0.0.0/0"] } } } },
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
    });
    closers.push(t.close);
    const alice = t.as(TOKENS.alice);
    const gw = (await alice<GatewayCreated>("POST", "/v1/gateways", { url: "https://gw.alice.test", hostSuffix: "alice.test" })).body;
    await t.broker.store.setGatewayCheck(gw.id, new Date().toISOString(), undefined);
    expect((await alice("POST", "/v1/providers", provider({ gateway: gw.id }))).status).toBe(201);
    const env = (await alice<Environment>("POST", "/v1/environments", { provider: "team-a" })).body;
    // The fake cluster runs no pod: the provider's connect answer stands in for one.
    const providers = t.broker.providers as unknown as { forEnv: (row: { envId: string }) => Promise<unknown> };
    const original = providers.forEnv.bind(providers);
    providers.forEnv = async (row) => (row.envId === env.envId ? { call: async () => ({ endpoints: [{ runtime: "control", kind: "ws", url: "http://10.1.2.3:8080" }] }) } : original(row));
    await t.broker.store.db.query("update environments set state = 'ready', desired_state = 'running' where env_id = $1", [env.envId]);

    const exposed = await alice<ExposedPort>("POST", `/v1/environments/${env.envId}/ports`, { port: 3000 });
    expect(exposed.body.url).toBe(`https://${env.envId}--p3000.alice.test/`);
    expect((await alice<ExposedPort[] & { items: ExposedPort[] }>("GET", `/v1/environments/${env.envId}/ports`)).body.items[0]!.url).toBe(`https://${env.envId}--p3000.alice.test/`);
    const preview = (await alice<ConnectResponse>("POST", `/v1/environments/${env.envId}:connect`, { runtime: "p3000" })).body.endpoints[0] as { url: string; token: string };
    expect([preview.url, decodeJwt(preview.token).gw]).toEqual([`https://${env.envId}--p3000.alice.test/`, gw.id]);
    // A share link is redeemed by the operator's gateway, which does not serve this environment.
    const link = await alice("POST", `/v1/environments/${env.envId}/ports`, { port: 3000, visibility: "link" });
    expect([link.status, link.body.error?.code, link.body.error?.path]).toEqual([400, "unsupported_field", "visibility"]);
    expect(link.body.error?.message).toContain("your own gateway");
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

describe("the addresses a registered gateway may be at", () => {
  it("are not IPv4 carried in IPv6: compatible, mapped or translated, in any spelling (round 2, N4)", async () => {
    for (const address of ["::127.0.0.1", "::7f00:1", "::a00:1", "::8.8.8.8", "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "::ffff:0:7f00:1", "::ffff:0:808:808"]) {
      expect([address, isPublic(address)]).toEqual([address, false]);
      expect(await resolveAllowed(address, allowList([])).then(() => "dialled", () => "refused")).toBe("refused");
    }
    for (const address of ["8.8.8.8", "2606:4700::1111"]) expect([address, isPublic(address)]).toEqual([address, true]);
  });
});
