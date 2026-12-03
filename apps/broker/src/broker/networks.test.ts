import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import {
  EnvironmentNetwork,
  IDENTITY_TOKEN_TTL_SECONDS,
  Policy,
  type IdentityTokenResponse,
  type MoveResult,
  type Network,
  type NetworkPortList,
  type NetworkList,
  type OpenIdConfiguration,
} from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startFakeSts, type FakeSts } from "../fake-aws-sts.ts";
import { readAudit, spyClient, testBroker, testPolicy, TOKENS } from "../testkit.ts";

/**
 * Environment networks, workload identity and move (next.md section 19), the broker's side: who may make and
 * join networks, what a member's control runtime is told about its peers (addresses, keys, routes and their
 * tokens), the OIDC issuer a fake AWS STS accepts, and moving an environment between providers under its envId.
 * The control runtime's side (Noise, the resumable stream, relays) is packages/bundle/src/control/network.test.ts;
 * across real providers, test/networks.e2e.test.ts.
 */

const CAROL = "carol-token-0123456789a";
let clock = Date.parse("2026-12-01T10:00:00Z");
const a = memoryProvider({ readyAfterMs: 0, directNetworks: ["lan-1"] });
const b = memoryProvider({ readyAfterMs: 0, directNetworks: ["lan-1"] });
const cBase = memoryProvider({ readyAfterMs: 0 });
/** `failStatus`: c's environments say they failed to start (a target that never becomes ready). */
const hooks = { failStatus: false };
const c = { ...cBase, status: async (request: Parameters<typeof cBase.status>[0]) => ({ ...(await cBase.status(request)), ...(hooks.failStatus ? { state: "failed" as const, message: "image pull failed" } : {}) }) };
const spies = { a: spyClient(inProcessClient(a)), b: spyClient(inProcessClient(b)), c: spyClient(inProcessClient(c)) };
let t: Awaited<ReturnType<typeof testBroker>>;
let sts: FakeSts;

const policy = (extra: Record<string, unknown> = {}) =>
  Policy.parse({ ...testPolicy({ running: 50, total: 50 }), snapshots: { enabled: true }, ...extra });

beforeAll(async () => {
  t = await testBroker({
    providers: { a: spies.a, b: spies.b, c: spies.c },
    policy: policy(),
    config: { gatewayUrl: "wss://gw.test", environmentGatewayUrl: "wss://gw-internal.test", auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [TOKENS.root]: { user: "root", admin: true } } } },
    now: () => clock,
    moveTimeoutMs: 5000,
  });
  // The broker's issuer is its publicUrl; the fake STS asks the broker for discovery and keys over HTTP.
  const issuer = t.broker.identity.issuer;
  sts = await startFakeSts({
    allowHttp: true,
    now: () => clock,
    providers: [{ url: issuer.replace(/^https?:\/\//, ""), clientIds: ["sts.amazonaws.com"] }],
    fetch: (input) => fetch(String(input).replace(issuer, t.url)),
    roles: [
      {
        arn: "arn:aws:iam::123456789012:role/deploy",
        trust: {
          Statement: [{
            Effect: "Allow",
            Principal: { Federated: `arn:aws:iam::123456789012:oidc-provider/${issuer.replace(/^https?:\/\//, "")}` },
            Action: "sts:AssumeRoleWithWebIdentity",
            Condition: { StringEquals: { [`${issuer.replace(/^https?:\/\//, "")}:aud`]: "sts.amazonaws.com" }, StringLike: { [`${issuer.replace(/^https?:\/\//, "")}:sub`]: "env:alice/*" } },
          }],
        },
      },
    ],
  });
}, 30_000);
afterAll(async () => {
  await sts.close();
  await t.close();
});

const as = (token: string) => t.as(token);
const alice = () => as(TOKENS.alice);
async function create(provider: "a" | "b" | "c", name: string, token = TOKENS.alice, extra: Record<string, unknown> = {}) {
  const response = await as(token)<{ envId: string }>("POST", "/v1/environments", { name, provider, ...extra });
  expect(response.status).toBe(202);
  const call = spies[provider].calls.filter((c) => c.verb === "create").at(-1)!.request as { hangar?: { token: string } };
  return { envId: response.body.envId, credential: call.hangar!.token };
}
/** The environment's own calls, with its credential. */
const env = (credential: string) => async <T>(method: string, path: string, body?: unknown) => {
  const response = await fetch(`${t.url}${path}`, { method, headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json()) as T };
};
const KEY_A = Buffer.alloc(32, 1).toString("base64url");
const KEY_B = Buffer.alloc(32, 2).toString("base64url");

describe("networks", () => {
  it("are made, listed and deleted by their owner, and nobody else sees them", async () => {
    const made = await alice()<Network>("POST", "/v1/networks", { name: "lab" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: "lab", owner: "alice", members: [] });
    expect(made.body.id).toMatch(/^net-[0-9a-f]{16}$/);
    expect((await alice()("POST", "/v1/networks", { name: "lab" })).status).toBe(409);
    expect((await alice()("POST", "/v1/networks", { name: "Not A Name" })).status).toBe(400);
    expect((await alice()<NetworkList>("GET", "/v1/networks")).body.items.map((n) => n.name)).toContain("lab");
    expect((await as(TOKENS.bob)<NetworkList>("GET", "/v1/networks")).body.items.map((n) => n.name)).not.toContain("lab");
    for (const ref of ["lab", made.body.id]) expect((await as(TOKENS.bob)("GET", `/v1/networks/${ref}`)).status).toBe(404);
    expect((await as(TOKENS.bob)("DELETE", `/v1/networks/${made.body.id}`)).status).toBe(404);
    expect((await alice()("DELETE", `/v1/networks/lab`)).status).toBe(200);
    expect((await alice()("GET", `/v1/networks/lab`)).status).toBe(404);
    // The audit names the action, never the network's name (a name someone chose).
    const actions = readAudit(t.dataDir).filter((e) => e.action.startsWith("networks.")).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["networks.create", "networks.delete"]));
    expect(JSON.stringify(readAudit(t.dataDir))).not.toContain("lab");
  });

  it("an org's are made by its admins and seen by its members; changing one is an admin's", async () => {
    expect((await alice()("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await alice()("POST", "/v1/orgs/acme/members", { user: "bob", role: "member" })).status).toBe(200);
    expect((await as(TOKENS.bob)("POST", "/v1/networks", { name: "shared", org: "acme" })).status).toBe(403);
    expect((await as(CAROL)("POST", "/v1/networks", { name: "shared", org: "acme" })).status).toBe(404);
    const made = await alice()<Network>("POST", "/v1/networks", { name: "shared", org: "acme" });
    expect(made.body).toMatchObject({ owner: "org:acme", org: "acme" });
    expect((await as(TOKENS.bob)<Network>("GET", "/v1/networks/acme%2Fshared")).body.id).toBe(made.body.id);
    expect((await as(CAROL)("GET", `/v1/networks/${made.body.id}`)).status).toBe(404);
    expect((await as(TOKENS.bob)("DELETE", `/v1/networks/${made.body.id}`)).status).toBe(403);
  });

  it("take environments their adder has the admin role on, and keep org data in its org", async () => {
    const net = (await alice()<Network>("POST", "/v1/networks", { name: "mixed" })).body;
    const mine = await create("a", "net-web");
    const bobs = await create("a", "bobs-db", TOKENS.bob);
    // Bob's environment, shared with alice as a user: joining a network is the admin role's.
    expect((await as(TOKENS.bob)("POST", `/v1/environments/${bobs.envId}/shares`, { with: "alice", role: "user" })).status).toBe(200);
    const refused = await alice()<{ error: { message: string } }>("POST", `/v1/networks/${net.id}/members`, { env: "bob/bobs-db" });
    expect([refused.status, refused.body.error.message]).toEqual([403, expect.stringContaining("needs the admin role")]);
    expect((await alice()<Network>("POST", `/v1/networks/${net.id}/members`, { env: "net-web" })).body.members.map((m) => m.envId)).toEqual([mine.envId]);
    // An org's environment in a person's network: only an admin of the org (alice is acme's owner; bob a member).
    const orgEnv = await create("a", "acme-api", TOKENS.alice, { org: "acme" });
    expect((await as(TOKENS.bob)("POST", "/v1/networks", { name: "bobnet" })).status).toBe(201);
    expect((await alice()("POST", `/v1/environments/${orgEnv.envId}/shares`, { with: "bob", role: "admin" })).status).toBe(200);
    const out = await as(TOKENS.bob)<{ error: { message: string } }>("POST", "/v1/networks/bobnet/members", { env: "acme/acme-api" });
    expect([out.status, out.body.error.message]).toEqual([403, expect.stringContaining("org data stays in acme")]);
    expect((await alice()("POST", `/v1/networks/${net.id}/members`, { env: "acme/acme-api" })).status).toBe(200);
  });

  it("refuse a second member with a name one already has, as both would have one host name (review S2)", async () => {
    await alice()("POST", "/v1/networks", { name: "dup" });
    const web = await create("a", "dup-web");
    await create("a", "dup-db");
    const bobs = await create("a", "dup-db", TOKENS.bob);
    expect((await as(TOKENS.bob)("POST", `/v1/environments/${bobs.envId}/shares`, { with: "alice", role: "admin" })).status).toBe(200);
    for (const ref of ["dup-web", "dup-db"]) expect((await alice()("POST", "/v1/networks/dup/members", { env: ref })).status).toBe(200);
    const clash = await alice()<{ error: { message: string } }>("POST", "/v1/networks/dup/members", { env: "bob/dup-db" });
    expect([clash.status, clash.body.error.message]).toEqual([409, expect.stringContaining("network dup already has a member named dup-db (dup-db), and both would be dup-db.dup.hangar")]);
    // Nor can a member be renamed to another's name; each peer has one host and one address.
    const renamed = await alice()<{ error: { message: string } }>("PATCH", `/v1/environments/${web.envId}`, { name: "dup-db" });
    expect([renamed.status, renamed.body.error.message]).toEqual([409, expect.stringContaining("already has a member named dup-db")]);
    const view = EnvironmentNetwork.parse((await env(web.credential)("GET", "/v1/environment/network")).body);
    expect(view.peers.map((p) => p.host)).toEqual(["dup-db.dup.hangar"]);
  });

  it("publish a port to one network: members of its other networks cannot reach it (review S4)", async () => {
    await alice()("POST", "/v1/networks", { name: "n-one" });
    await alice()("POST", "/v1/orgs", { slug: "portorg", name: "Ports" });
    await alice()("POST", "/v1/orgs/portorg/members", { user: "bob", role: "member" });
    await alice()("POST", "/v1/networks", { name: "n-two", org: "portorg" });
    const r = await create("a", "pp-r");
    const a1 = await create("a", "pp-a1");
    const b1 = await create("a", "pp-b1", TOKENS.bob, { org: "portorg" });
    for (const [network, member] of [["n-one", "pp-r"], ["n-one", "pp-a1"], ["portorg%2Fn-two", "pp-r"], ["portorg%2Fn-two", "portorg/pp-b1"]]) {
      expect((await alice()("POST", `/v1/networks/${network}/members`, { env: member })).status).toBe(200);
    }
    // In two networks, a port says which one it is for.
    const which = await alice()<{ error: { message: string } }>("POST", `/v1/environments/${r.envId}/network-ports`, { port: 5432 });
    expect([which.status, which.body.error.message]).toEqual([400, "pp-r is in networks n-one, n-two: say which one the port is for (--network)"]);
    const published = await alice()<NetworkPortList>("POST", `/v1/environments/${r.envId}/network-ports`, { port: 5432, network: "n-one" });
    expect(published.body).toEqual({ items: [5432], networks: [{ id: expect.any(String), name: "n-one", ports: [5432] }, { id: expect.any(String), name: "n-two", org: "portorg", ports: [] }] });
    // Bob's org environment shares only n-two with it: it sees no port of r's; alice's a1, in n-one, does.
    const fromB = EnvironmentNetwork.parse((await env(b1.credential)("GET", "/v1/environment/network")).body);
    expect(fromB.peers.map((p) => [p.host, p.ports])).toEqual([["pp-r.n-two.hangar", []]]);
    const fromA = EnvironmentNetwork.parse((await env(a1.credential)("GET", "/v1/environment/network")).body);
    expect(fromA.peers.map((p) => [p.host, p.ports])).toEqual([["pp-r.n-one.hangar", [5432]]]);
    // r's own runtime is told which of its ports each peer may reach.
    const own = EnvironmentNetwork.parse((await env(r.credential)("GET", "/v1/environment/network")).body);
    expect(own.published).toEqual([5432]);
    expect(Object.fromEntries(own.peers.map((p) => [p.host, p.allowed]))).toEqual({ "pp-a1.n-one.hangar": [5432], "pp-b1.n-two.hangar": [] });
    expect((await alice()<Network>("GET", "/v1/networks/portorg%2Fn-two")).body.members.find((m) => m.envId === r.envId)!.ports).toEqual([]);
    // Taken out of n-one, its ports there go too; unpublishing names the network, or takes it from all.
    await alice()("POST", `/v1/environments/${r.envId}/network-ports`, { port: 8080, network: "portorg/n-two" });
    expect((await alice()<NetworkPortList>("DELETE", `/v1/environments/${r.envId}/network-ports/8080?network=n-one`)).status).toBe(404);
    expect((await alice()<NetworkPortList>("DELETE", `/v1/environments/${r.envId}/network-ports/8080?network=portorg%2Fn-two`)).body.items).toEqual([5432]);
    expect((await alice()("DELETE", `/v1/networks/n-one/members/pp-r`)).status).toBe(200);
    expect((await alice()<NetworkPortList>("GET", `/v1/environments/${r.envId}/network-ports`)).body.items).toEqual([]);
  });

  it("why a pair is relayed, which names private addresses, is for the network's admins; members see that it is (review)", async () => {
    await alice()("POST", "/v1/orgs", { slug: "pathorg", name: "Paths" });
    await alice()("POST", "/v1/orgs/pathorg/members", { user: "bob", role: "member" });
    await alice()("POST", "/v1/networks", { name: "routes", org: "pathorg" });
    const from = await create("a", "rt-from", TOKENS.alice, { org: "pathorg" });
    const to = await create("b", "rt-to", TOKENS.alice, { org: "pathorg" });
    for (const member of ["pathorg/rt-from", "pathorg/rt-to"]) expect((await alice()("POST", "/v1/networks/pathorg%2Froutes/members", { env: member })).status).toBe(200);
    const raw = "direct ws://10.42.0.17:7022/ timed out after 2s";
    expect((await env(from.credential)("POST", "/v1/environment/network/paths", { items: [{ envId: to.envId, path: "relay", latencyMs: 40, reason: raw }] })).status).toBe(200);
    // alice owns the org: the runtime's words.
    expect((await alice()<Network>("GET", "/v1/networks/pathorg%2Froutes")).body.pairs).toEqual([{ from: from.envId, to: to.envId, path: "relay", latencyMs: 40, reason: raw, at: expect.any(String) }]);
    // bob is a member: that it is relayed, and no address.
    const asBob = await as(TOKENS.bob)<Network>("GET", "/v1/networks/pathorg%2Froutes");
    expect(asBob.status).toBe(200);
    expect(asBob.body.pairs).toEqual([{ from: from.envId, to: to.envId, path: "relay", latencyMs: 40, reason: "the direct connection did not work, so the relay carries it; the network's admins see why", at: expect.any(String) }]);
    expect(JSON.stringify(asBob.body)).not.toContain("10.42.0.17");
  });

  it("policy can keep networks to one org, and to one provider", async () => {
    const strict = await testBroker({ providers: { a: inProcessClient(memoryProvider({ readyAfterMs: 0 })), c: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: policy({ networks: { sameOrg: true, crossProvider: false } }) });
    try {
      const api = strict.as(TOKENS.alice);
      await api("POST", "/v1/orgs", { slug: "beta", name: "Beta" });
      await api("POST", "/v1/networks", { name: "n1" });
      const one = (await api<{ envId: string }>("POST", "/v1/environments", { name: "one", provider: "a" })).body.envId;
      const two = (await api<{ envId: string }>("POST", "/v1/environments", { name: "two", provider: "c" })).body.envId;
      const org = (await api<{ envId: string }>("POST", "/v1/environments", { name: "three", provider: "a", org: "beta" })).body.envId;
      expect((await api("POST", "/v1/networks/n1/members", { env: one })).status).toBe(200);
      const cross = await api<{ error: { message: string } }>("POST", "/v1/networks/n1/members", { env: two });
      expect([cross.status, cross.body.error.message]).toEqual([403, expect.stringContaining("one provider")]);
      const orgs = await api<{ error: { message: string } }>("POST", "/v1/networks/n1/members", { env: org });
      expect([orgs.status, orgs.body.error.message]).toEqual([403, expect.stringContaining("one org's environments")]);
    } finally {
      await strict.close();
    }
    const off = await testBroker({ policy: policy({ networks: { enabled: false } }) });
    try {
      expect((await off.as(TOKENS.alice)("POST", "/v1/networks", { name: "n1" })).status).toBe(403);
    } finally {
      await off.close();
    }
  });

  it("tell each member's control runtime its peers: names, addresses, keys, ports, and routes whose tokens open only a peer channel", async () => {
    await alice()("POST", "/v1/networks", { name: "app" });
    const web = await create("a", "web");
    const db = await create("b", "db");
    const other = await create("c", "worker");
    for (const ref of ["web", "db", "worker"]) expect((await alice()("POST", "/v1/networks/app/members", { env: ref })).status).toBe(200);
    // Only the admin role publishes a port to the network, and never control's own.
    expect((await alice()<{ items: number[] }>("POST", `/v1/environments/${db.envId}/network-ports`, { port: 5432 })).body.items).toEqual([5432]);
    expect((await alice()("POST", `/v1/environments/${db.envId}/network-ports`, { port: 7022 })).status).toBe(400);
    expect((await as(TOKENS.bob)("POST", `/v1/environments/${db.envId}/network-ports`, { port: 1 })).status).toBe(404);
    // Each control runtime registers its key and where it put names.
    expect((await env(web.credential)("PUT", "/v1/environment/network", { key: KEY_A, names: "hosts" })).status).toBe(200);
    expect((await env(db.credential)("PUT", "/v1/environment/network", { key: KEY_B, names: "file" })).status).toBe(200);
    expect((await env(db.credential)("PUT", "/v1/environment/network", { key: "short", names: "file" })).status).toBe(400);
    // A user's token is not an environment's credential.
    expect((await env(TOKENS.alice)("GET", "/v1/environment/network")).status).toBe(401);

    const seen = await env(web.credential)<EnvironmentNetwork>("GET", "/v1/environment/network");
    expect(seen.status).toBe(200);
    const view = EnvironmentNetwork.parse(seen.body);
    expect(view.networks).toEqual(["app"]);
    const peer = view.peers.find((p) => p.envId === db.envId)!;
    expect(peer).toMatchObject({ network: "app", host: "db.app.hangar", ports: [5432], key: KEY_B });
    expect(peer.address).toMatch(/^127\.77\.0\.[0-9]+$/);
    expect(view.peers.find((p) => p.envId === other.envId)).toMatchObject({ host: "worker.app.hangar", ports: [] });
    // The relay is the environments' gateway URL, path form; both providers name lan-1, so the direct address too.
    expect(peer.relay!.url).toBe(`wss://gw-internal.test/e/${db.envId}/control/`);
    expect(peer.direct.map((r) => r.url)).toEqual([`ws://${db.envId}.lan-1.memory.invalid:7022/`]);
    // worker's provider names no private network: the relay only.
    expect(view.peers.find((p) => p.envId === other.envId)!.direct).toEqual([]);
    const claims = decodeJwt(peer.relay!.token);
    expect(claims).toMatchObject({ aud: db.envId, sub: `env:${web.envId}`, runtime: "control", control: "peer", upstream: `ws://memory.invalid/${db.envId}/control` });
    // The token verifies with the broker's gateway key, as a gateway and a control runtime check it.
    await jwtVerify(peer.relay!.token, createLocalJWKSet(t.broker.signer.jwks), { audience: db.envId, issuer: "https://hangar.test", currentDate: new Date(clock) });
    // Addresses stay put across asks, and the other side numbers its own.
    const again = EnvironmentNetwork.parse((await env(web.credential)("GET", "/v1/environment/network")).body);
    expect(again.peers.find((p) => p.envId === db.envId)!.address).toBe(peer.address);
    const fromDb = EnvironmentNetwork.parse((await env(db.credential)("GET", "/v1/environment/network")).body);
    expect(fromDb.published).toEqual([5432]);
    expect(fromDb.peers.find((p) => p.envId === web.envId)).toMatchObject({ host: "web.app.hangar", key: KEY_A });

    // Paths the dialing side measured show in the network's status, only for real peers.
    expect((await env(web.credential)("POST", "/v1/environment/network/paths", { items: [{ envId: db.envId, path: "direct", latencyMs: 2 }, { envId: "env-notapeer", path: "relay" }] })).status).toBe(200);
    const status = await alice()<Network>("GET", "/v1/networks/app");
    expect(status.body.pairs).toEqual([{ from: web.envId, to: db.envId, path: "direct", latencyMs: 2, at: new Date(clock).toISOString() }]);
    expect(status.body.members.find((m) => m.envId === db.envId)).toMatchObject({ joined: true, names: "file", ports: [5432], provider: "b" });
    expect(status.body.members.find((m) => m.envId === other.envId)).toMatchObject({ joined: false });

    // Taken out: its peers no longer list it, and the gateways are told to cut both directions.
    expect((await alice()("DELETE", `/v1/networks/app/members/worker`)).status).toBe(200);
    expect(EnvironmentNetwork.parse((await env(web.credential)("GET", "/v1/environment/network")).body).peers.map((p) => p.envId)).toEqual([db.envId]);
    const revoked = await fetch(`${t.url}/v1/internal/revocations`, { headers: { authorization: "Bearer gateway-secret-0123456789" } }).then((r) => r.json() as Promise<{ items: { envId: string; user: string }[] }>);
    expect(revoked.items).toEqual(expect.arrayContaining([expect.objectContaining({ envId: other.envId, user: `env:${web.envId}` }), expect.objectContaining({ envId: web.envId, user: `env:${other.envId}` })]));
    expect(revoked.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ envId: db.envId, user: `env:${web.envId}` })]));
    // Unpublished, the port goes from what peers are told.
    expect((await alice()("DELETE", `/v1/environments/${db.envId}/network-ports/5432`)).status).toBe(200);
    expect(EnvironmentNetwork.parse((await env(web.credential)("GET", "/v1/environment/network")).body).peers[0]!.ports).toEqual([]);
  });

  it("a paused peer has no routes, and a deleted one leaves every network", async () => {
    await alice()("POST", "/v1/networks", { name: "pz" });
    const x = await create("a", "px");
    const y = await create("a", "py");
    for (const ref of ["px", "py"]) await alice()("POST", "/v1/networks/pz/members", { env: ref });
    expect((await alice()("POST", `/v1/environments/${y.envId}:pause`, {})).status).toBe(202);
    const view = EnvironmentNetwork.parse((await env(x.credential)("GET", "/v1/environment/network")).body);
    expect(view.peers[0]).toMatchObject({ envId: y.envId, direct: [] });
    expect(view.peers[0]!.relay).toBeUndefined();
    expect((await alice()("DELETE", `/v1/environments/${y.envId}`)).status).toBe(200);
    expect((await alice()<Network>("GET", "/v1/networks/pz")).body.members.map((m) => m.envId)).toEqual([x.envId]);
  });
});

describe("workload identity", () => {
  it("is an OIDC issuer: discovery, and a JWKS of RS256 keys", async () => {
    const discovery = await fetch(`${t.url}/.well-known/openid-configuration`).then((r) => r.json() as Promise<OpenIdConfiguration>);
    expect(discovery).toMatchObject({ issuer: "https://hangar.test", jwks_uri: "https://hangar.test/.well-known/identity-jwks.json", id_token_signing_alg_values_supported: ["RS256"] });
    const jwks = await fetch(`${t.url}/.well-known/identity-jwks.json`).then((r) => r.json() as Promise<{ keys: { kty: string; alg: string; d?: string }[] }>);
    expect(jwks.keys.length).toBeGreaterThan(0);
    for (const key of jwks.keys) expect([key.kty, key.alg, key.d]).toEqual(["RSA", "RS256", undefined]);
  });

  it("gives each environment short-lived, audience-scoped tokens naming it, never its provider", async () => {
    const { envId, credential } = await create("a", "ident");
    await alice()("POST", "/v1/networks", { name: "idn" });
    await alice()("POST", "/v1/networks/idn/members", { env: "ident" });
    const answer = await env(credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", { audience: "sts.amazonaws.com" });
    expect(answer.status).toBe(200);
    const jwks = createLocalJWKSet(await fetch(`${t.url}/.well-known/identity-jwks.json`).then((r) => r.json() as Promise<{ keys: [] }>));
    const { payload, protectedHeader } = await jwtVerify(answer.body.token, jwks, { issuer: "https://hangar.test", audience: "sts.amazonaws.com", currentDate: new Date(clock) });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({ sub: `env:alice/${envId}`, env_id: envId, env_name: "ident", owner: "alice", networks: ["idn"], aud: "sts.amazonaws.com" });
    expect(payload.exp! - payload.iat!).toBe(IDENTITY_TOKEN_TTL_SECONDS);
    expect(JSON.stringify(payload)).not.toContain('"a"');
    expect(answer.body.expiresAt).toBe(new Date((payload.exp as number) * 1000).toISOString());
    // Default audience; a bad one is refused; a user's token is not an environment's credential.
    expect(decodeJwt((await env(credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", {})).body.token).aud).toBe("hangar");
    expect((await env(credential)("POST", "/v1/environment/identity-token", { audience: "has space" })).status).toBe(400);
    expect((await env(TOKENS.alice)("POST", "/v1/environment/identity-token", {})).status).toBe(401);
  });

  it("names the environment by its envId too, so a new one given a deleted one's name is another subject (review S3)", async () => {
    expect((await alice()("POST", "/v1/orgs", { slug: "idorg", name: "Identity" })).status).toBe(201);
    expect((await alice()("POST", "/v1/orgs/idorg/members", { user: "bob", role: "member" })).status).toBe(200);
    const first = await create("a", "prod", TOKENS.alice, { org: "idorg" });
    const before = decodeJwt((await env(first.credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", { audience: "sts.amazonaws.com" })).body.token);
    expect((await alice()("DELETE", `/v1/environments/${first.envId}`)).status).toBe(200);
    const second = await create("a", "prod", TOKENS.bob, { org: "idorg" });
    const after = decodeJwt((await env(second.credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", { audience: "sts.amazonaws.com" })).body.token);
    expect([before.sub, after.sub]).toEqual([`env:org:idorg/${first.envId}`, `env:org:idorg/${second.envId}`]);
  });

  it("is accepted by AWS STS's AssumeRoleWithWebIdentity (the fake), which checks what AWS checks", async () => {
    const { envId: deployer, credential } = await create("a", "deployer");
    const token = (await env(credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", { audience: "sts.amazonaws.com" })).body.token;
    const assume = (params: Record<string, string>) =>
      fetch(sts.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: "arn:aws:iam::123456789012:role/deploy", RoleSessionName: "ci", WebIdentityToken: token, ...params }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
    const ok = await assume({});
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("<Arn>arn:aws:sts::123456789012:assumed-role/deploy/ci</Arn>");
    expect(ok.text).toContain(`<SubjectFromWebIdentityToken>env:alice/${deployer}</SubjectFromWebIdentityToken>`);
    expect(ok.text).toMatch(/<AccessKeyId>ASIA[0-9A-F]{16}<\/AccessKeyId>/);
    // Wrong audience; someone else's environment (the trust policy's sub condition); a forged signature; expired.
    const hangarAud = (await env(credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", {})).body.token;
    expect((await assume({ WebIdentityToken: hangarAud })).text).toContain("<Code>InvalidIdentityToken</Code><Message>Incorrect token audience</Message>");
    const bobs = await create("a", "bobs-deployer", TOKENS.bob);
    const bobToken = (await env(bobs.credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", { audience: "sts.amazonaws.com" })).body.token;
    const denied = await assume({ WebIdentityToken: bobToken });
    expect([denied.status, denied.text]).toEqual([403, expect.stringContaining("<Code>AccessDenied</Code>")]);
    const [h, p, s] = token.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...decodeJwt(token), sub: "env:alice/env-other" })).toString("base64url")}.${s}`;
    expect((await assume({ WebIdentityToken: forged })).text).toContain("could not be validated");
    expect(p).toBeTruthy();
    clock += (IDENTITY_TOKEN_TTL_SECONDS + 1) * 1000;
    try {
      expect((await assume({})).text).toContain("<Code>ExpiredTokenException</Code>");
    } finally {
      clock -= (IDENTITY_TOKEN_TTL_SECONDS + 1) * 1000;
    }
    expect(sts.calls.map((call) => call.result)).toEqual(["ok", "InvalidIdentityToken", "AccessDenied", "InvalidIdentityToken", "ExpiredTokenException"]);
  });

  it("keeps its subject across a rename, so a trust policy on the whole sub still matches; the name is env_name (review round 2)", async () => {
    const { envId, credential } = await create("a", "renamer");
    const mint = async () => (await env(credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", { audience: "sts.amazonaws.com" })).body.token;
    const before = await mint();
    const host = t.broker.identity.issuer.replace(/^https?:\/\//, "");
    // A role that trusts this one environment only: StringEquals on its whole sub.
    const exact = await startFakeSts({
      allowHttp: true,
      now: () => clock,
      providers: [{ url: host, clientIds: ["sts.amazonaws.com"] }],
      fetch: (input) => fetch(String(input).replace(t.broker.identity.issuer, t.url)),
      roles: [{ arn: "arn:aws:iam::123456789012:role/one", trust: { Statement: [{ Effect: "Allow", Principal: { Federated: `arn:aws:iam::123456789012:oidc-provider/${host}` }, Action: "sts:AssumeRoleWithWebIdentity", Condition: { StringEquals: { [`${host}:aud`]: "sts.amazonaws.com", [`${host}:sub`]: decodeJwt(before).sub! } } }] } }],
    });
    const assume = async (token: string) => (await fetch(exact.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: "arn:aws:iam::123456789012:role/one", RoleSessionName: "ci", WebIdentityToken: token }) })).status;
    try {
      expect(await assume(before)).toBe(200);
      expect((await alice()("PATCH", `/v1/environments/${envId}`, { name: "renamed" })).status).toBe(200);
      const after = await mint();
      expect([decodeJwt(before).sub, decodeJwt(after).sub]).toEqual([`env:alice/${envId}`, `env:alice/${envId}`]);
      expect([decodeJwt(before).env_name, decodeJwt(after).env_name]).toEqual(["renamer", "renamed"]);
      expect(await assume(after)).toBe(200);
    } finally {
      await exact.close();
    }
  });

  it("rotates its key: the new one is published before it signs, and the old one verifies until it is dropped", async () => {
    const { credential } = await create("a", "rotor");
    const mint = async () => (await env(credential)<IdentityTokenResponse>("POST", "/v1/environment/identity-token", {})).body.token;
    const kids = async () => (await fetch(`${t.url}/.well-known/identity-jwks.json`).then((r) => r.json() as Promise<{ keys: { kid: string }[] }>)).keys.map((k) => k.kid);
    // The key signing now has been published for longer than an hour.
    clock += 7_200_000;
    const before = await kids();
    const old = decodeProtectedHeader(await mint()).kid;
    expect(before).toContain(old!);
    const fresh = await t.broker.identity.rotate();
    clock += 61_000;
    expect((await kids()).sort()).toEqual([fresh, ...before].sort());
    // Published, but not signing for its first hour.
    expect(decodeProtectedHeader(await mint()).kid).toBe(old);
    clock += 3_600_000;
    expect(decodeProtectedHeader(await mint()).kid).toBe(fresh);
    expect(await kids()).toContain(old!);
    // A day after it retired, the old key is gone from the JWKS.
    clock += 86_400_000;
    expect(await kids()).not.toContain(old!);
  });
});

describe("move", () => {
  it("moves an environment to another provider under the same envId, keeping its shares, ports and networks", async () => {
    const src = await create("a", "mover");
    await alice()("POST", `/v1/environments/${src.envId}/shares`, { with: "bob", role: "viewer" });
    await alice()("POST", `/v1/environments/${src.envId}/ports`, { port: 3000 });
    await alice()("POST", "/v1/networks", { name: "mv" });
    await alice()("POST", "/v1/networks/mv/members", { env: "mover" });
    await alice()("POST", `/v1/environments/${src.envId}/network-ports`, { port: 8080 });
    // Its newest snapshot (a paused one moves from it), uploaded with its credential as init does.
    const upload = await fetch(`${t.url}/v1/environment/snapshot?reason=manual`, { method: "PUT", headers: { authorization: `Bearer ${src.credential}`, "content-type": "application/gzip" }, body: "archive" });
    expect(upload.status).toBe(201);
    const { id: snapshot } = (await upload.json()) as { id: string };
    expect((await alice()("POST", `/v1/environments/${src.envId}:pause`, {})).status).toBe(202);

    // Bob only sees it; the dry run moves nothing.
    expect((await as(TOKENS.bob)("POST", `/v1/environments/${src.envId}:move`, { provider: "b" })).status).toBe(403);
    const dry = await alice()<MoveResult>("POST", `/v1/environments/mover:move`, { provider: "b", dryRun: true });
    expect(dry.body).toMatchObject({ envId: src.envId, from: "a", to: "b", fidelity: "workspace", dryRun: true });
    expect((await alice()<{ provider: string }>("GET", `/v1/environments/${src.envId}`)).body.provider).toBe("a");
    expect((await alice()("POST", `/v1/environments/mover:move`, { provider: "a" })).status).toBe(409);
    expect((await alice()("POST", `/v1/environments/mover:move`, { provider: "b", overrides: { region: "mars" } })).status).toBe(400);

    const moved = await alice()<MoveResult>("POST", `/v1/environments/mover:move`, { provider: "b" });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ envId: src.envId, name: "mover", from: "a", to: "b" });
    const created = spies.b.calls.filter((c) => c.verb === "create").at(-1)!.request as { envId: string; hangar: { restore?: boolean; token: string } };
    expect([created.envId, created.hangar.restore]).toEqual([src.envId, true]);
    // The target restores the snapshot it was given, with its new credential (the old one no longer works).
    const restore = await fetch(`${t.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${created.hangar.token}` } });
    expect(restore.status).toBe(200);
    expect(await restore.text()).toBe("archive");
    expect((await fetch(`${t.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${src.credential}` } })).status).toBe(401);
    expect(snapshot).toBeTruthy();
    // On b now, under its envId; the source is gone from a.
    const after = await alice()<{ envId: string; provider: string; state: string }>("GET", `/v1/environments/mover`);
    expect([after.body.envId, after.body.provider]).toEqual([src.envId, "b"]);
    expect(spies.a.calls.filter((c) => c.verb === "delete").map((c) => (c.request as { envId: string }).envId)).toContain(src.envId);
    expect((await as(TOKENS.bob)("GET", `/v1/environments/${src.envId}`)).status).toBe(200);
    expect((await alice()<{ items: { port: number }[] }>("GET", `/v1/environments/${src.envId}/ports`)).body.items.map((p) => p.port)).toEqual([3000]);
    expect((await alice()<{ items: number[] }>("GET", `/v1/environments/${src.envId}/network-ports`)).body.items).toEqual([8080]);
    expect((await alice()<Network>("GET", "/v1/networks/mv")).body.members).toEqual([expect.objectContaining({ envId: src.envId, provider: "b", host: "mover.mv.hangar" })]);
    expect(readAudit(t.dataDir).filter((e) => e.envId === src.envId && e.action === "move").map((e) => e.result)).toEqual(["forbidden", "ok", "conflict", "unsupported_field", "ok"]);
  });

  it("leaves the environment where it was when the target fails", async () => {
    const src = await create("a", "stayer");
    await fetch(`${t.url}/v1/environment/snapshot?reason=manual`, { method: "PUT", headers: { authorization: `Bearer ${src.credential}`, "content-type": "application/gzip" }, body: "archive" });
    await alice()("POST", `/v1/environments/${src.envId}:pause`, {});
    hooks.failStatus = true;
    const failed = await alice()<{ error: { message: string } }>("POST", `/v1/environments/stayer:move`, { provider: "c" });
    hooks.failStatus = false;
    expect(failed.status).toBe(503);
    expect(failed.body.error.message).toContain("stays where it was");
    expect((await alice()<{ provider: string }>("GET", `/v1/environments/stayer`)).body.provider).toBe("a");
    expect(spies.c.calls.filter((call) => call.verb === "delete").map((call) => (call.request as { envId: string }).envId)).toContain(src.envId);
  });

  it("an org's environment goes onto a person's own provider only by an org admin", async () => {
    // bob is a member of acme; he may move acme's environments between Hangar's providers, not onto his own.
    // (A user-defined provider needs a cluster: resolve stands one in.)
    const providers = t.broker.providers;
    const resolve = providers.resolve.bind(providers);
    providers.resolve = async (user, name) => (name === "bobs" ? { scope: "user", owner: "bob", name: "bobs", client: spies.c } : resolve(user, name));
    const orgEnv = await create("a", "acme-mv", TOKENS.alice, { org: "acme" });
    await alice()("POST", `/v1/environments/${orgEnv.envId}/shares`, { with: "bob", role: "admin" });
    const out = await as(TOKENS.bob)<{ error: { message: string } }>("POST", `/v1/environments/${orgEnv.envId}:move`, { provider: "bobs", dryRun: true });
    expect([out.status, out.body.error.message]).toEqual([403, expect.stringContaining("org data stays in acme")]);
    // Its admin may (here, only as far as the dry run).
    expect((await alice()("POST", `/v1/environments/${orgEnv.envId}:move`, { provider: "bobs", dryRun: true })).status).toBe(200);
    providers.resolve = resolve;
  });

  it("forks onto another provider (light), with a region of its own", async () => {
    const src = await create("a", "forksrc");
    await fetch(`${t.url}/v1/environment/snapshot?reason=manual`, { method: "PUT", headers: { authorization: `Bearer ${src.credential}`, "content-type": "application/gzip" }, body: "archive" });
    await alice()("POST", `/v1/environments/${src.envId}:pause`, {});
    const dry = await alice()<{ method: string; notes: string[] }>("POST", `/v1/environments/forksrc:fork`, { name: "forked", provider: "b", dryRun: true });
    expect(dry.body.method).toBe("light");
    expect(dry.body.notes[0]).toContain("another provider (b) is light");
    const fork = await alice()<{ envId: string; environment: { provider: string } }>("POST", `/v1/environments/forksrc:fork`, { name: "forked", provider: "b" });
    expect(fork.status).toBe(202);
    expect(fork.body.environment.provider).toBe("b");
    expect(fork.body.envId).not.toBe(src.envId);
    expect((await alice()("POST", `/v1/environments/forksrc:fork`, { name: "forked2", provider: "b", overrides: { region: "mars" } })).status).toBe(400);
  });
});
