import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { Environment, ExposedPort, PreviewLink } from "@hangar/protocol";
import { api, GATEWAY_SECRET } from "../testkit.ts";
import { acme, type Billed, cleanup, DAY, setup } from "./testing.ts";

/**
 * What the second review of phase 8 proved about an org that loses Team, kept as regression tests: what its owners
 * and admins may still do to others' environments (lower cost and exposure, never use), and that share links and
 * ports they opened stop working once Team is gone, the gateways told.
 */

afterEach(cleanup);
setDefaultTimeout(30_000);

const HOUR = 3_600_000;
const gateway = (t: Billed) => api(t.url, GATEWAY_SECRET);
const redeem = (t: Billed, envId: string, port: number, link: PreviewLink) =>
  gateway(t)("POST", "/v1/internal/preview-links", { envId, port, link: new URL(link.url).searchParams.get("hangar_link") });

/** acme (bob an admin), and an environment alice made in it; the notice ends an hour after this returns. */
async function lapsing(t: Billed): Promise<Environment> {
  await acme(t);
  expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "bob", role: "admin" })).status).toBe(200);
  const env = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "orgapp", org: "acme" })).body;
  t.advance(30 * DAY - HOUR);
  expect((await t.view()).status).toBe("notice");
  return env;
}

describe("an org that loses Team: what its owners and admins may still do (round 2, item 1 and nits)", () => {
  it("they close ports, revoke share links and delete snapshots of others' environments, and pause but never resume them", async () => {
    const t = await setup({ links: true, snapshots: true });
    const env = await lapsing(t);
    // Before the lapse: bob (admin) opens a port to links and makes one; alice's environment saves a snapshot.
    expect((await t.bob("POST", `/v1/environments/${env.envId}/ports`, { port: 3000, visibility: "link" })).status).toBe(200);
    expect((await t.bob("POST", `/v1/environments/${env.envId}/ports/3000/links`, { expiresIn: "24h" })).status).toBe(201);
    const token = t.creates().at(-1)!.hangar!.token;
    const saved = await fetch(`${t.url}/v1/environment/snapshot?reason=pause`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: Buffer.from("archive") });
    expect(saved.status).toBe(201);
    const snapshot = (await t.alice<{ items: { id: string }[] }>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items[0]!.id;
    t.advance(2 * HOUR);
    expect((await t.view()).status).toBe("none");

    // What lowers exposure: revoking the links, closing the port.
    const revoked = await t.bob<{ revoked: number }>("DELETE", `/v1/environments/${env.envId}/ports/3000/links`);
    expect([revoked.status, revoked.body.revoked]).toEqual([200, 1]);
    expect((await t.bob("DELETE", `/v1/environments/${env.envId}/ports/3000`)).status).toBe(200);
    // What lowers cost: pausing, deleting a snapshot.
    expect((await t.bob("POST", `/v1/environments/${env.envId}:pause`, {})).status).toBe(202);
    expect((await t.carol("DELETE", `/v1/snapshots/${snapshot}`)).status).toBe(200);
    // Not resuming it: that is using it.
    for (const as of [t.bob, t.carol]) {
      const resumed = await as<{ error?: { code: string; message: string } }>("POST", `/v1/environments/${env.envId}:resume`, {});
      expect([resumed.status, resumed.body.error?.code]).toEqual([402, "plan_required"]);
      expect(resumed.body.error?.message).toStartWith("resuming it needs Team");
    }
    // Nor opening anything again.
    for (const [path, body] of [
      [`/v1/environments/${env.envId}/ports`, { port: 3001 }],
      [`/v1/environments/${env.envId}/ports/3000/links`, {}],
    ] as const) {
      const refused = await t.bob("POST", path, body);
      expect([refused.status, refused.body.error?.code], path).toEqual([402, "plan_required"]);
    }
    // Its maker resumes it.
    expect((await t.alice("POST", `/v1/environments/${env.envId}:resume`, {})).status).toBe(202);
  });

  it("a share link an admin made stops working the moment Team is gone, and billing-sync closes what they opened, once, telling the gateways", async () => {
    const t = await setup({ links: true });
    const env = await lapsing(t);
    // bob (an admin) opens port 3000 and makes a link; alice (its maker) opens 4000 and makes one; bob makes one to 4000 too.
    expect((await t.bob("POST", `/v1/environments/${env.envId}/ports`, { port: 3000, visibility: "link" })).status).toBe(200);
    const bobs = (await t.bob<PreviewLink>("POST", `/v1/environments/${env.envId}/ports/3000/links`, { expiresIn: "24h" })).body;
    expect((await t.alice("POST", `/v1/environments/${env.envId}/ports`, { port: 4000, visibility: "link" })).status).toBe(200);
    const alices = (await t.alice<PreviewLink>("POST", `/v1/environments/${env.envId}/ports/4000/links`, { expiresIn: "24h" })).body;
    const bobsOnHers = (await t.bob<PreviewLink>("POST", `/v1/environments/${env.envId}/ports/4000/links`, { expiresIn: "24h" })).body;
    for (const [port, link] of [[3000, bobs], [4000, alices], [4000, bobsOnHers]] as const) expect((await redeem(t, env.envId, port, link)).status).toBe(200);
    const { cursor } = (await gateway(t)<{ cursor: string }>("GET", "/v1/internal/revocations")).body;

    t.advance(2 * HOUR);
    expect((await t.view()).status).toBe("none");
    // At once, before any sync: a link made through an org role no longer opens anything.
    expect((await redeem(t, env.envId, 3000, bobs)).status).toBe(401);
    expect((await redeem(t, env.envId, 4000, bobsOnHers)).status).toBe(401);
    expect((await redeem(t, env.envId, 4000, alices)).status).toBe(200);

    // billing-sync: bob's port is closed and his links revoked; the gateways learn of the links and of every member
    // but the maker.
    const ran = await t.sync();
    expect(ran).toMatchObject({ ran: true, counts: { teamLost: 1 } });
    expect((await t.alice<{ items: ExposedPort[] }>("GET", `/v1/environments/${env.envId}/ports`)).body.items.map((p) => p.port)).toEqual([4000]);
    expect((await t.query("select id from env_port_links where env_id = $1 and revoked_at is null", [env.envId])).map((r) => r.id)).toEqual([alices.id]);
    const revocations = (await gateway(t)<{ items: { envId: string; user: string; scope: string }[] }>("GET", `/v1/internal/revocations?after=${cursor}`)).body.items;
    expect(revocations.map((r) => r.user).sort()).toEqual([`link:${bobs.id}`, `link:${bobsOnHers.id}`, "bob", "carol"].sort());
    expect(revocations.every((r) => r.envId === env.envId && r.scope === "all")).toBe(true);
    expect((await redeem(t, env.envId, 4000, alices)).status).toBe(200);
    // Once per lapse.
    t.advance(2000);
    const again = await t.sync();
    expect(again).toMatchObject({ ran: true });
    expect(again).not.toMatchObject({ counts: { teamLost: expect.anything() } });

    // Subscribed again, the lapse is forgotten (a later one cuts again), and bob makes links again.
    await t.subscribe();
    t.advance(2000);
    await t.sync();
    expect(await t.query("select org_id from billing_team_lapses")).toEqual([]);
    expect((await t.bob("POST", `/v1/environments/${env.envId}/ports`, { port: 3000, visibility: "link" })).status).toBe(200);
    const relinked = (await t.bob<PreviewLink>("POST", `/v1/environments/${env.envId}/ports/3000/links`, {})).body;
    expect((await redeem(t, env.envId, 3000, relinked)).status).toBe(200);
  });
});
