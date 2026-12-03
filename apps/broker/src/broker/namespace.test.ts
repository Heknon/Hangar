import { afterEach, describe, expect, it } from "bun:test";
import type { Environment, Me } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startFakeIdp } from "../fake-idp.ts";
import { testBroker, TOKENS } from "../testkit.ts";

/**
 * One namespace for user ids and org slugs (`slug/name` must mean one thing), and ids the operator named in
 * broker.yaml (static tokens' users, `auth.admins`) that no new identity can claim first.
 */
const CLIENT = { id: "hangar-console", secret: "console-secret-0123456789", cli: "hangar-cli" };
const CI = "ci-static-token-0123456789";
const ACME = "acme-static-token-01234567";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup(auth: { admins?: string[]; tokens?: Record<string, { user: string; admin?: boolean }> } = {}) {
  const idp = await startFakeIdp({ clientId: CLIENT.id, clientSecret: CLIENT.secret, cliClientId: CLIENT.cli, person: { sub: "s-0" } });
  closers.push(idp.close);
  const t = await testBroker({
    config: {
      auth: {
        tokens: { [TOKENS.root]: { user: "root", admin: true }, [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "carol" }, ...auth.tokens },
        providers: [
          { kind: "oidc", id: "idp", label: "IdP", issuer: idp.issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret, cliClientId: CLIENT.cli },
          { kind: "password", label: "Hangar account" },
        ],
        ...(auth.admins ? { admins: auth.admins } : {}),
      },
    },
    providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
  });
  closers.push(t.close);
  /** Signs in at the IdP as `sub` claiming `preferred` and returns the Hangar user it became. */
  const signIn = async (sub: string, preferred: string) => {
    const token = await idp.idToken({ sub, preferred_username: preferred, email: undefined, email_verified: undefined });
    const me = await t.as(token)<Me>("GET", "/v1/me");
    expect(me.status).toBe(200);
    return me.body;
  };
  return { ...t, idp, signIn };
}

describe("user ids and org slugs", () => {
  it("are one namespace: a new identity, an invite or a static user never takes an org's slug, nor an org a user's id", async () => {
    const t = await setup({ tokens: { [ACME]: { user: "globex" } } });
    const alice = t.as(TOKENS.alice);
    await alice("GET", "/v1/me");
    expect((await alice("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    // The static token's user exists from startup, never used: its id is taken.
    expect((await alice("POST", "/v1/orgs", { slug: "globex", name: "Globex" })).status).toBe(409);
    expect((await alice("POST", "/v1/orgs", { slug: "alice", name: "Alice" })).status).toBe(409);

    expect((await t.signIn("s-acme", "acme")).id).toBe("acme-2");
    const invite = await t.as(TOKENS.root)("POST", "/v1/auth/invites", { user: "acme" });
    expect([invite.status, invite.body.error?.code]).toEqual([409, "conflict"]);
  });

  it("resolve `slug/name` to the org's environment, whatever a user of that id shares with the caller", async () => {
    const t = await setup({ tokens: { [ACME]: { user: "acme" } } });
    const [alice, carol, acme] = [t.as(TOKENS.alice), t.as(TOKENS.bob), t.as(ACME)];
    await Promise.all([alice, carol, acme].map((as) => as("GET", "/v1/me")));
    // A database from before the namespace was one: an org whose slug is also a user's id.
    await t.broker.store.insertOrg({ id: "org_legacy", slug: "acme", name: "Acme", createdBy: "carol" });
    await t.broker.store.putOrgMember("org_legacy", "carol", "owner");
    await t.broker.store.putOrgMember("org_legacy", "alice", "member");
    const orgApp = (await alice<Environment>("POST", "/v1/environments", { template: "default", name: "app", org: "acme" })).body;
    const shadow = (await acme<Environment>("POST", "/v1/environments", { template: "default", name: "app" })).body;
    expect((await acme("POST", `/v1/environments/${shadow.envId}/shares`, { with: "alice", role: "user" })).status).toBe(200);
    expect((await alice<Environment>("GET", `/v1/environments/${encodeURIComponent("acme/app")}`)).body.envId).toBe(orgApp.envId);
    // Someone who cannot see the org's still reaches the user's environment shared with them.
    expect((await acme("POST", `/v1/environments/${shadow.envId}/shares`, { with: "carol", role: "viewer" })).status).toBe(200);
    await t.broker.store.removeOrgMember("org_legacy", "carol");
    await t.broker.store.putOrgMember("org_legacy", "root", "owner");
    expect((await carol<Environment>("GET", `/v1/environments/${encodeURIComponent("acme/app")}`)).body.envId).toBe(shadow.envId);
  });
});

describe("ids broker.yaml names", () => {
  it("are never a new identity's: an auth.admins id or a static token's user is not claimed by whoever signs in first", async () => {
    const t = await setup({ admins: ["alice", "dana"], tokens: { [CI]: { user: "ci" } } });
    const dana = await t.signIn("attacker", "dana");
    expect(dana).toMatchObject({ id: "dana-2", admin: false });
    expect((await t.signIn("attacker-2", "ci")).id).toBe("ci-2");
    // The CI token's environments stay the CI token's.
    const made = await t.as(CI)<Environment>("POST", "/v1/environments", { template: "default", name: "ci-build" });
    expect(made.status).toBe(202);
    expect(made.body.owner).toBe("ci");
  });

  it("make an identity an admin when bound as provider:subject, with the id it asks for", async () => {
    const t = await setup({ admins: ["idp:sub-dana"] });
    expect(await t.signIn("sub-dana", "dana")).toMatchObject({ id: "dana", admin: true });
    expect(await t.signIn("sub-other", "eve")).toMatchObject({ id: "eve", admin: false });
  });
});
