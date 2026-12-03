import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { decodeJwt } from "jose";
import { Policy, type ConnectResponse, type ExposedPort, type PreviewLink, type RedeemPreviewLinkResponse } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { GATEWAY_SECRET, readAudit, spyClient, testBroker, testPolicy, TOKENS } from "../testkit.ts";
import { forwardedPorts } from "./ports.ts";

/** The broker's side of ports and previews (next.md section 4); the gateway's is in gateway/preview.test.ts. */

const CONTROL_URL = "http://127.0.0.1:7022";
const memory = memoryProvider({ readyAfterMs: 0 });
const provider = spyClient(
  inProcessClient({
    ...memory,
    async connect(request: Parameters<typeof memory.connect>[0]) {
      const { endpoints } = await memory.connect(request);
      return { endpoints: [...endpoints.filter((e) => e.runtime !== "control"), { runtime: "control", kind: "ws" as const, url: CONTROL_URL }] };
    },
  }),
);
let clock = Date.parse("2026-12-01T10:00:00Z");
let t: Awaited<ReturnType<typeof testBroker>>;

beforeAll(async () => {
  t = await testBroker({ providers: { local: provider }, policy: testPolicy({ running: 50, total: 50 }), config: { gatewayUrl: "https://gw.test", gatewayHostSuffix: "envs.test" }, now: () => clock });
});
afterAll(() => t.close());

const alice = () => t.as(TOKENS.alice);
const create = async (spec?: object) => (await alice()<{ envId: string }>("POST", "/v1/environments", spec ? { spec } : {})).body.envId;
const redeem = (body: unknown, secret = GATEWAY_SECRET) =>
  fetch(`${t.url}/v1/internal/preview-links`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("exposed ports", () => {
  it("are exposed, listed and closed by whoever may use the environment, never control's own port or one out of range", async () => {
    const envId = await create();
    const exposed = await alice()<ExposedPort>("POST", `/v1/environments/${envId}/ports`, { port: 3000 });
    expect(exposed.status).toBe(200);
    expect(exposed.body).toEqual({ port: 3000, protocol: "http", visibility: "private", url: `https://${envId}--p3000.envs.test/`, createdAt: new Date(clock).toISOString(), source: "user", links: [] });
    for (const port of [7022, 0, 65_536, "3000"]) expect((await alice()("POST", `/v1/environments/${envId}/ports`, { port })).status).toBe(400);
    expect((await t.as(TOKENS.bob)("GET", `/v1/environments/${envId}/ports`)).status).toBe(404);
    expect((await t.as(TOKENS.bob)("DELETE", `/v1/environments/${envId}/ports/3000`)).status).toBe(404);
    expect((await alice()<{ items: ExposedPort[] }>("GET", `/v1/environments/${envId}/ports`)).body.items.map((p) => p.port)).toEqual([3000]);
    expect((await alice()("DELETE", `/v1/environments/${envId}/ports/3000`)).status).toBe(200);
    const again = await alice()<{ error: { message: string } }>("DELETE", `/v1/environments/${envId}/ports/3000`);
    expect([again.status, again.body.error.message]).toEqual([404, `port 3000 of ${envId} is not exposed; preview it first: hangar port preview ${envId} 3000`]);
    // Each change is in the audit trail, under its action.
    expect(readAudit(t.dataDir).filter((e) => e.envId === envId).map((e) => e.action)).toEqual(expect.arrayContaining(["ports.expose", "ports.list", "ports.close"]));
  });

  it("come from devcontainer.json's forwardPorts at create, which the provider never sees", async () => {
    const envId = await create({ image: "registry.internal/base:1", forwardPorts: [5173, "localhost:8080", "127.0.0.1:9000", "5173"] });
    const { body } = await alice()<{ items: ExposedPort[] }>("GET", `/v1/environments/${envId}/ports`);
    expect(body.items.map((p) => `${p.port} ${p.source} ${p.visibility}`)).toEqual(["5173 forwardPorts private", "8080 forwardPorts private", "9000 forwardPorts private"]);
    const created = provider.calls.filter((c) => c.verb === "create").at(-1)!.request as { spec: Record<string, unknown> };
    expect(created.spec.forwardPorts).toBeUndefined();
    expect(forwardedPorts([3000, 3000, "3000"])).toEqual([3000]);
    expect(forwardedPorts("3000")).toEqual([]);
  });

  it("refuse at create a forwardPorts entry that is not one of the environment's own ports, saying which", async () => {
    const creates = provider.calls.filter((c) => c.verb === "create").length;
    for (const [entry, says] of [["db:5432", "another host's port"], [{ port: 3000 }, "a port number"], [7022, "control runtime"], [70000, "1 to 65535"], ["x", "a port number"]] as const) {
      const refused = await alice()<{ error: { code: string; message: string; path: string } }>("POST", "/v1/environments", { spec: { image: "registry.internal/base:1", forwardPorts: [3000, entry] } });
      expect([refused.status, refused.body.error.code, refused.body.error.path]).toEqual([400, "unsupported_field", "forwardPorts.1"]);
      expect(refused.body.error.message).toContain(says);
      // A spec check says so too, the same way, rather than ok for a spec create refuses.
      const checked = await alice()<{ ok: boolean; error?: { code: string; message: string; path: string } }>("POST", "/v1/specs:check", { spec: { image: "registry.internal/base:1", forwardPorts: [3000, entry] } });
      expect([checked.status, checked.body.ok, checked.body.error?.code, checked.body.error?.path]).toEqual([200, false, "unsupported_field", "forwardPorts.1"]);
      expect(checked.body.error?.message).toContain(says);
    }
    expect(provider.calls.filter((c) => c.verb === "create").length).toBe(creates);
    expect((await alice()<{ ok: boolean }>("POST", "/v1/specs:check", { spec: { image: "registry.internal/base:1", forwardPorts: [3000, "localhost:8080"] } })).body.ok).toBe(true);
  });

  it("go with their environment when it is deleted", async () => {
    const envId = await create();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    const link = (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/3000/links`, {})).body;
    await alice()("DELETE", `/v1/environments/${envId}`);
    const { rows } = await t.broker.store.db.query("select 1 from env_ports where env_id = $1 union all select 1 from env_port_links where env_id = $1", [envId]);
    expect(rows).toEqual([]);
    expect((await redeem({ envId, port: 3000, link: new URL(link.url).searchParams.get("hangar_link") })).status).toBe(401);
  });

  it("come back from forwardPorts when a deleted environment is recreated", async () => {
    const envId = await create({ image: "registry.internal/base:1", forwardPorts: [5173] });
    expect((await alice()("DELETE", `/v1/environments/${envId}`)).status).toBe(200);
    const again = await alice()<{ envId: string }>("POST", `/v1/environments/${envId}:recreate`, {});
    expect(again.status).toBeLessThan(300);
    const { body } = await alice()<{ items: ExposedPort[] }>("GET", `/v1/environments/${again.body.envId}/ports`);
    expect(body.items.map((p) => `${p.port} ${p.source}`)).toEqual(["5173 forwardPorts"]);
  });
});

describe("a private preview's token", () => {
  it("is for the preview's runtime, reaches the control runtime, and opens a tcp channel to its port only", async () => {
    const envId = await create();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000 });
    const { status, body } = await alice()<ConnectResponse>("POST", `/v1/environments/${envId}:connect`, { runtime: "p3000" });
    expect(status).toBe(200);
    const endpoint = body.endpoints[0] as { runtime: string; url: string; token: string; expiresAt: string };
    expect(endpoint).toMatchObject({ runtime: "p3000", kind: "ws", url: `https://${envId}--p3000.envs.test/` });
    expect(decodeJwt(endpoint.token)).toMatchObject({ aud: envId, sub: "alice", runtime: "p3000", control: "port", upstream: CONTROL_URL });
    expect(Date.parse(endpoint.expiresAt) - clock).toBe(15 * 60_000);
  });

  it("is refused for a port that is not exposed, a paused environment, and someone it is not shared with", async () => {
    const envId = await create();
    const unexposed = await alice()<{ error: { message: string } }>("POST", `/v1/environments/${envId}:connect`, { runtime: "p3000" });
    expect([unexposed.status, unexposed.body.error.message]).toEqual([404, `port 3000 of ${envId} is not exposed; preview it first: hangar port preview ${envId} 3000`]);
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000 });
    expect((await t.as(TOKENS.bob)("POST", `/v1/environments/${envId}:connect`, { runtime: "p3000" })).status).toBe(404);
    expect((await alice()("POST", `/v1/environments/${envId}:pause`, {})).status).toBe(202);
    const paused = await alice()<{ error: { message: string } }>("POST", `/v1/environments/${envId}:connect`, { runtime: "p3000" });
    expect(paused.status).toBe(409);
    expect(paused.body.error.message).toContain("hangar resume");
  });
});

describe("share links", () => {
  it("live on when their port is exposed again without a visibility, and stop when it is made private", async () => {
    const envId = await create();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    const link = (await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/3000/links`, {})).body;
    const secret = new URL(link.url).searchParams.get("hangar_link");
    const again = await alice()<ExposedPort>("POST", `/v1/environments/${envId}/ports`, { port: 3000 });
    expect([again.status, again.body.visibility, again.body.links.length]).toEqual([200, "link", 1]);
    expect((await redeem({ envId, port: 3000, link: secret })).status).toBe(200);
    // A new port without one is private.
    expect((await alice()<ExposedPort>("POST", `/v1/environments/${envId}/ports`, { port: 3001 })).body.visibility).toBe("private");
    const madePrivate = await alice()<ExposedPort>("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "private" });
    expect([madePrivate.body.visibility, madePrivate.body.links.length]).toEqual(["private", 0]);
    expect((await redeem({ envId, port: 3000, link: secret })).status).toBe(401);
  });

  it("are made for a port open to links, last 1h by default and as asked up to policy's cap, and are listed without their secret", async () => {
    const envId = await create();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000 });
    const onPrivate = await alice()<{ error: { message: string } }>("POST", `/v1/environments/${envId}/ports/3000/links`, {});
    expect(onPrivate.status).toBe(409);
    expect(onPrivate.body.error.message).toContain("--link");
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    const made = await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/3000/links`, {});
    expect(made.status).toBe(201);
    expect(made.body.url).toMatch(new RegExp(`^https://${envId}--p3000\\.envs\\.test/\\?hangar_link=hgl_[A-Za-z0-9_-]{43}$`));
    expect(Date.parse(made.body.expiresAt) - clock).toBe(3600_000);
    expect((await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/3000/links`, { expiresIn: "24h" })).status).toBe(201);
    const tooLong = await alice()<{ error: { code: string } }>("POST", `/v1/environments/${envId}/ports/3000/links`, { expiresIn: "25h" });
    expect([tooLong.status, tooLong.body.error.code]).toEqual([403, "policy_denied"]);
    const listed = (await alice()<{ items: ExposedPort[] }>("GET", `/v1/environments/${envId}/ports`)).body.items[0]!;
    expect(listed.links).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain("hgl_");
    // The secret is kept only as its hash.
    const { rows } = await t.broker.store.db.query<{ secret_hash: string }>("select secret_hash from env_port_links where env_id = $1", [envId]);
    expect(rows.every((row) => /^[0-9a-f]{64}$/.test(row.secret_hash))).toBe(true);
  });

  it("are redeemed by the gateway alone, for a short token whose user is the link, until revoked, made private or expired", async () => {
    const envId = await create();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    const make = async () => new URL((await alice()<PreviewLink>("POST", `/v1/environments/${envId}/ports/3000/links`, { expiresIn: "2h" })).body.url).searchParams.get("hangar_link")!;
    const secret = await make();
    expect((await redeem({ envId, port: 3000, link: secret }, TOKENS.alice)).status).toBe(401);
    const ok = await redeem({ envId, port: 3000, link: secret });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as RedeemPreviewLinkResponse;
    expect(Date.parse(body.tokenExpiresAt) - clock).toBe(5 * 60_000);
    expect(Date.parse(body.expiresAt) - clock).toBe(2 * 3600_000);
    expect(decodeJwt(body.token)).toMatchObject({ aud: envId, runtime: "p3000", control: "port", upstream: CONTROL_URL, sub: expect.stringMatching(/^link:lnk-[0-9a-f]{12}$/) });
    // Another port of the same environment, another environment, a made-up secret: refused alike.
    for (const wrong of [{ envId, port: 3001, link: secret }, { envId: "env-other", port: 3000, link: secret }, { envId, port: 3000, link: "hgl_madeup" }]) {
      expect((await redeem(wrong)).status).toBe(401);
    }
    expect((await alice()<{ revoked: number }>("DELETE", `/v1/environments/${envId}/ports/3000/links`)).body).toEqual({ revoked: 1 });
    expect((await redeem({ envId, port: 3000, link: secret })).status).toBe(401);

    const second = await make();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "private" });
    expect((await redeem({ envId, port: 3000, link: second })).status).toBe(401);

    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    const third = await make();
    clock += 2 * 3600_000 - 60_000;
    // Near its end, the token lasts only as long as the link.
    const late = (await (await redeem({ envId, port: 3000, link: third })).json()) as RedeemPreviewLinkResponse;
    expect(Date.parse(late.tokenExpiresAt)).toBe(Date.parse(late.expiresAt));
    clock += 61_000;
    expect((await redeem({ envId, port: 3000, link: third })).status).toBe(401);
  });

  it("made by someone who loses the role to make them stop working, and the gateways are told (round 2, N1)", async () => {
    const envId = await create();
    await alice()("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    await t.as(TOKENS.bob)("GET", "/v1/me");
    expect((await alice()("POST", `/v1/environments/${envId}/shares`, { with: "bob", role: "admin" })).status).toBe(200);
    const make = async (as: ReturnType<typeof alice>) => (await as<PreviewLink>("POST", `/v1/environments/${envId}/ports/3000/links`, { expiresIn: "2h" })).body;
    const [bobs, alices] = [await make(t.as(TOKENS.bob)), await make(alice())];
    const secret = (link: PreviewLink) => new URL(link.url).searchParams.get("hangar_link")!;
    expect((await redeem({ envId, port: 3000, link: secret(bobs) })).status).toBe(200);
    // Lowered to user, bob may no longer make links: those he made stop, the owner's do not.
    expect((await alice()("POST", `/v1/environments/${envId}/shares`, { with: "bob", role: "user" })).status).toBe(200);
    expect((await redeem({ envId, port: 3000, link: secret(bobs) })).status).toBe(401);
    expect((await redeem({ envId, port: 3000, link: secret(alices) })).status).toBe(200);
    expect((await alice()<{ items: ExposedPort[] }>("GET", `/v1/environments/${envId}/ports`)).body.items[0]!.links.map((link) => link.id)).toEqual([alices.id]);
    // A gateway cuts what a link visitor has open, and refuses the token it was given, like anyone else's.
    const { items } = (await t.as(GATEWAY_SECRET)<{ items: { envId: string; user: string; scope: string }[] }>("GET", "/v1/internal/revocations")).body;
    expect(items.filter((item) => item.envId === envId).map(({ user, scope }) => ({ user, scope }))).toEqual([{ user: `link:${bobs.id}`, scope: "all" }]);
  });

  it("are refused where policy turns them off, and where previews have no hostnames of their own", async () => {
    const off = await testBroker({ providers: { local: provider }, policy: Policy.parse({ ...testPolicy(), ports: { links: false } }), config: { gatewayHostSuffix: "envs.test" } });
    const offEnv = (await off.as(TOKENS.alice)<{ envId: string }>("POST", "/v1/environments", {})).body.envId;
    const denied = await off.as(TOKENS.alice)<{ error: { code: string; message: string } }>("POST", `/v1/environments/${offEnv}/ports`, { port: 3000, visibility: "link" });
    expect([denied.status, denied.body.error.code]).toEqual([403, "policy_denied"]);
    expect(denied.body.error.message).toContain("ports.links");
    await off.close();
    const pathOnly = await testBroker({ providers: { local: provider } });
    const envId = (await pathOnly.as(TOKENS.alice)<{ envId: string }>("POST", "/v1/environments", {})).body.envId;
    const refused = await pathOnly.as(TOKENS.alice)<{ error: { message: string } }>("POST", `/v1/environments/${envId}/ports`, { port: 3000, visibility: "link" });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain("gatewayHostSuffix");
    // A private preview is served at a path there.
    expect((await pathOnly.as(TOKENS.alice)<ExposedPort>("POST", `/v1/environments/${envId}/ports`, { port: 3000 })).body.url).toBe(`https://envs.test/e/${envId}/p3000/`);
    await pathOnly.close();
  });
});
