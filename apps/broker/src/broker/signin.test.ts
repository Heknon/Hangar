import { afterEach, describe, expect, it } from "bun:test";
import type { ConsoleSession, Invite, Me } from "@hangar/protocol";
import { startFakeIdp, type FakeIdp } from "../fake-idp.ts";
import { readAudit, testBroker, TOKENS } from "../testkit.ts";

/** On an https publicUrl the console's cookie is host-only and Secure, by its `__Host-` prefix. */
const SESSION = "__Host-hangar_session";
/** And so is the sign-in flow's: a sibling host cannot set one of its own (cookie tossing) (round 2, O1). */
const FLOW = "__Host-hangar_oidc";
const CLIENT = { id: "hangar-console", secret: "console-secret-0123456789" };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup(options: { person?: Parameters<typeof startFakeIdp>[0]["person"]; oidc?: Record<string, unknown>; password?: boolean; now?: () => number } = {}) {
  const idp = await startFakeIdp({ clientId: CLIENT.id, clientSecret: CLIENT.secret, cliClientId: "hangar-cli", person: options.person ?? { sub: "g-1001", preferred_username: "ada", email: "ada@example.test", email_verified: true, name: "Ada L" } });
  closers.push(idp.close);
  const providers: Record<string, unknown>[] = [
    { kind: "oidc", id: "idp", label: "Example IdP", issuer: idp.issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret, cliClientId: "hangar-cli", ...options.oidc },
    ...(options.password ? [{ kind: "password", label: "Hangar account" }] : []),
  ];
  const t = await testBroker({ config: { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true }, [TOKENS.bob]: { user: "bob" } }, providers } }, ...(options.now ? { now: options.now } : {}) });
  closers.push(t.close);
  return { ...t, idp };
}

const cookieOf = (response: Response, name: string) => {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const [key, ...value] = pair!.split("=");
    if (key === name) return { value: value.join("="), header };
  }
  return undefined;
};

/** The browser's part of the code flow: start at the broker, through the IdP, back to the callback with the flow cookie. */
async function browserSignIn(t: Awaited<ReturnType<typeof setup>>, options: { returnTo?: string; dropFlowCookie?: boolean; replay?: boolean; cookie?: (flow: string) => string } = {}) {
  const start = await fetch(`${t.url}/v1/auth/oidc/idp/start?return=${encodeURIComponent(options.returnTo ?? "/environments")}`, { redirect: "manual" });
  expect(start.status).toBe(302);
  const flow = cookieOf(start, FLOW)!;
  expect(flow.header).toContain("HttpOnly");
  expect(flow.header).toContain("Secure");
  expect(flow.header).toContain("Path=/;");
  const authorize = new URL(start.headers.get("location")!);
  expect(authorize.origin).toBe(t.idp.url);
  const atIdp = await fetch(authorize, { redirect: "manual" });
  const back = new URL(atIdp.headers.get("location")!);
  // The IdP sends the browser to publicUrl; the test's broker listens elsewhere.
  const callback = `${t.url}${back.pathname}${back.search}`;
  const headers: Record<string, string> = options.dropFlowCookie ? {} : { cookie: options.cookie ? options.cookie(flow.value) : `${FLOW}=${flow.value}` };
  const done = await fetch(callback, { redirect: "manual", headers });
  if (options.replay) await fetch(callback, { redirect: "manual", headers }).then((r) => Object.assign(done, { replayed: r }));
  return { done, authorize, callback, headers, session: cookieOf(done, SESSION) };
}

const withCookie = (t: { url: string }, session: string, csrf?: string) => (method: string, path: string, body?: unknown) =>
  fetch(`${t.url}${path}`, {
    method,
    headers: { cookie: `${SESSION}=${session}`, ...(csrf ? { "x-hangar-csrf": csrf } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("OIDC sign-in (authorization code with PKCE, state and nonce)", () => {
  it("signs the console in with an HttpOnly session cookie, and needs the CSRF token for changes", async () => {
    const t = await setup();
    const providers = await (await fetch(`${t.url}/v1/auth/providers`)).json();
    expect(providers).toEqual({ items: [{ id: "idp", kind: "oidc", label: "Example IdP" }] });

    const { done, authorize, session } = await browserSignIn(t);
    // What the broker asked the IdP for: the code flow, S256 PKCE, a state and a nonce, its own redirect URI.
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      response_type: "code",
      client_id: CLIENT.id,
      redirect_uri: "https://hangar.test/v1/auth/oidc/callback",
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
    expect(authorize.searchParams.get("state")).toMatch(/^[\w-]{43}$/);
    expect(authorize.searchParams.get("nonce")).toMatch(/^[\w-]{43}$/);
    // The token request carried the PKCE verifier that matches the challenge.
    expect(t.idp.tokenRequests[0]!.get("code_verifier")).toMatch(/^[\w-]{43}$/);

    expect([done.status, done.headers.get("location")]).toEqual([302, "/environments"]);
    expect(session!.value).toMatch(/^hgc_/);
    expect(session!.header).toMatch(/; Path=\/(;|$)/);
    expect(session!.header).not.toMatch(/Domain=/i);
    expect(session!.header).toMatch(/HttpOnly/);
    expect(session!.header).toMatch(/SameSite=Lax/);
    expect(session!.header).toMatch(/Secure/);
    // Without "remember", the cookie ends with the browser.
    expect(session!.header).not.toMatch(/Max-Age/);

    const asCookie = withCookie(t, session!.value);
    const view = (await (await asCookie("GET", "/v1/auth/session")).json()) as ConsoleSession;
    expect(view.user).toEqual({ id: "ada", name: "Ada L", email: "ada@example.test", admin: false, via: "session" });
    expect(view.csrf).toMatch(/^[\w-]{43}$/);
    // The token itself never comes back in a body.
    expect(JSON.stringify(view)).not.toContain(session!.value);

    // A change through the cookie without the CSRF token is refused; with it, it goes through.
    const forged = await asCookie("POST", "/v1/me/tokens", { name: "x" });
    expect([forged.status, ((await forged.json()) as { error: { code: string } }).error.code]).toEqual([403, "forbidden"]);
    const wrong = await withCookie(t, session!.value, "x".repeat(43))("POST", "/v1/me/tokens", { name: "x" });
    expect(wrong.status).toBe(403);
    const made = await withCookie(t, session!.value, view.csrf)("POST", "/v1/me/tokens", { name: "laptop" });
    expect(made.status).toBe(201);
    // Reads need no CSRF token.
    expect((await asCookie("GET", "/v1/environments")).status).toBe(200);
    // A console session is the console's cookie and nothing else: copied into a bearer token, it is refused.
    const bearer = await fetch(`${t.url}/v1/me/tokens`, { method: "POST", headers: { authorization: `Bearer ${session!.value}`, "content-type": "application/json" }, body: JSON.stringify({ name: "stolen" }) });
    expect(bearer.status).toBe(401);
    expect((await fetch(`${t.url}/v1/me`, { headers: { authorization: `Bearer ${session!.value}` } })).status).toBe(401);

    const out = await withCookie(t, session!.value, view.csrf)("DELETE", "/v1/auth/session");
    expect(cookieOf(out, SESSION)!.header).toContain("Max-Age=0");
    expect((await asCookie("GET", "/v1/me")).status).toBe(401);
    expect(readAudit(t.dataDir).filter((e) => e.action.startsWith("auth.")).map((e) => `${e.user}:${e.action}:${e.result}`)).toEqual(["oidc:idp:auth.oidc:ok", "ada:auth.logout:ok"]);
  });

  it("refuses a state used twice, a flow started in another browser, and an open redirect", async () => {
    const t = await setup();
    const replayed = await browserSignIn(t, { replay: true });
    expect(replayed.done.status).toBe(302);
    const second = (replayed.done as Response & { replayed: Response }).replayed;
    expect(decodeURIComponent(second.headers.get("location")!)).toMatch(/^\/\?signin_error=the sign-in did not complete: it is unknown, already used or expired/);
    expect(cookieOf(second, SESSION)).toBeUndefined();

    const elsewhere = await browserSignIn(t, { dropFlowCookie: true });
    expect(decodeURIComponent(elsewhere.done.headers.get("location")!)).toContain("it was started in another browser");
    expect(elsewhere.session).toBeUndefined();

    // Browsers drop TAB, CR and LF from a URL, so `/\t/evil` is `//evil`; any control character, or a path that
    // resolves to another origin however it is spelled, goes home instead.
    for (const target of ["//evil.example/x", "https://evil.example/", "/\\evil.example", "/\t/evil.example/phish", "/\n/evil.example", "/\u0000/x", "/\u007f"]) {
      const { done } = await browserSignIn(t, { returnTo: target });
      expect(done.headers.get("location"), JSON.stringify(target)).toBe("/");
    }
    const { done: kept } = await browserSignIn(t, { returnTo: "/open/env-1/p3000?path=%2Fa%3Fb%3D1" });
    expect(kept.headers.get("location")).toBe("/open/env-1/p3000?path=%2Fa%3Fb%3D1");
  });

  it("takes the flow cookie only by its __Host- name, and refuses a callback that carries two (round 2, O1)", async () => {
    const t = await setup();
    // Set by a sibling host (`hangar_oidc` is all one can set): not this browser's flow.
    const tossed = await browserSignIn(t, { cookie: (flow) => `hangar_oidc=${flow}` });
    expect(decodeURIComponent(tossed.done.headers.get("location")!)).toContain("it was started in another browser");
    expect(tossed.session).toBeUndefined();
    // Two flow cookies: one may be someone else's, so neither is taken.
    const twice = await browserSignIn(t, { cookie: (flow) => `${FLOW}=${flow}; ${FLOW}=attackers-own-flow` });
    expect(decodeURIComponent(twice.done.headers.get("location")!)).toContain("more than one");
    expect(twice.session).toBeUndefined();
    const reversed = await browserSignIn(t, { cookie: (flow) => `${FLOW}=attackers-own-flow; ${FLOW}=${flow}` });
    expect(reversed.session).toBeUndefined();
    // This browser's one flow cookie signs it in.
    expect((await browserSignIn(t)).session).toBeDefined();
  });

  const bad: [string, FakeIdp["tamper"], RegExp][] = [
    ["another issuer", { claims: { iss: "https://evil.example" } }, /unexpected "iss"/],
    ["another audience", { claims: { aud: "someone-else" } }, /unexpected "aud"/],
    ["several audiences without azp", { claims: { aud: [CLIENT.id, "other"] } }, /several audiences/],
    ["azp of another client", { claims: { azp: "other" } }, /azp is another client/],
    ["a wrong nonce", { claims: { nonce: "not-this-flow" } }, /nonce does not match/],
    ["expired beyond the clock skew", { claims: { exp: Math.floor(Date.now() / 1000) - 120 } }, /"exp" claim timestamp check failed/],
    ["issued in the future", { claims: { iat: Math.floor(Date.now() / 1000) + 600 } }, /issued in the future/],
    ["no subject", { claims: { sub: null } }, /missing required "sub" claim/],
    ["alg none", { alg: "none" }, /did not return an ID token|Unsupported|alg/i],
    ["a discovery document naming another issuer", { issuerInDiscovery: "https://evil.example" }, /discovery document names issuer/],
    ["no S256 PKCE", { noS256: true }, /does not support PKCE with S256/],
  ];
  for (const [what, tamper, message] of bad) {
    it(`refuses an ID token with ${what}`, async () => {
      const t = await setup();
      t.idp.tamper = tamper;
      const start = await fetch(`${t.url}/v1/auth/oidc/idp/start`, { redirect: "manual" });
      if (start.status !== 302) {
        // A bad discovery document stops the flow before the browser leaves.
        const body = (await start.json()) as { error: { message: string } };
        expect(body.error.message).toMatch(message);
        return;
      }
      const atIdp = await fetch(start.headers.get("location")!, { redirect: "manual" });
      const back = new URL(atIdp.headers.get("location")!);
      const done = await fetch(`${t.url}${back.pathname}${back.search}`, { redirect: "manual", headers: { cookie: `${FLOW}=${cookieOf(start, FLOW)!.value}` } });
      expect(decodeURIComponent(done.headers.get("location") ?? "")).toMatch(message);
      expect(cookieOf(done, SESSION)).toBeUndefined();
    });
  }

  it("accepts a token within the clock skew", async () => {
    const t = await setup();
    t.idp.tamper = { claims: { exp: Math.floor(Date.now() / 1000) - 30 } };
    const { session } = await browserSignIn(t);
    expect(session?.value).toMatch(/^hgc_/);
  });

  it("only lets in verified addresses at allowed domains", async () => {
    const t = await setup({ oidc: { allowedDomains: ["corp.example"] } });
    const outside = await browserSignIn(t);
    expect(decodeURIComponent(outside.done.headers.get("location")!)).toContain("only lets in verified addresses at corp.example");
    t.idp.person = { sub: "g-2", preferred_username: "cy", email: "cy@corp.example", email_verified: false };
    expect(decodeURIComponent((await browserSignIn(t)).done.headers.get("location")!)).toContain("only lets in verified addresses");
    t.idp.person = { ...t.idp.person, email_verified: true };
    expect((await browserSignIn(t)).session?.value).toMatch(/^hgc_/);
  });
});

describe("identities", () => {
  it("never makes one provider's identity another's user of the same name; links by verified email only when allowed", async () => {
    const t = await setup({ password: true });
    const root = t.as(TOKENS.root);
    // A local account `ada` exists first.
    const invite = await root<Invite>("POST", "/v1/auth/invites", { user: "ada", email: "ada@example.test", name: "Ada Local" });
    const token = new URL(invite.body.url).hash.slice(1);
    expect((await t.as(undefined)("POST", "/v1/auth/invites:accept", { token, password: "correct horse battery" })).status).toBe(200);

    // The IdP's `ada` is someone else unless linking by email is on: a user of its own.
    const first = await browserSignIn(t);
    const me = (await (await withCookie(t, first.session!.value)("GET", "/v1/me")).json()) as Me;
    expect(me.id).toBe("ada-2");
    // Signing in again is the same identity, the same user.
    const again = await browserSignIn(t);
    expect(((await (await withCookie(t, again.session!.value)("GET", "/v1/me")).json()) as Me).id).toBe("ada-2");
    const rows = (await t.broker.store.db.query<{ provider_id: string; subject: string; user_id: string }>("select provider_id, subject, user_id from identities order by provider_id")).rows;
    expect(rows).toEqual([
      { provider_id: "idp", subject: "g-1001", user_id: "ada-2" },
      { provider_id: "password", subject: "ada", user_id: "ada" },
    ]);
  });

  it("never gives a new identity the id of a pending invite, nor an invite someone else's account (round 2, R6)", async () => {
    const t = await setup({ password: true });
    const root = t.as(TOKENS.root);
    const accept = (invite: Invite) => t.as(undefined)<{ error?: { code: string; message: string } }>("POST", "/v1/auth/invites:accept", { token: new URL(invite.url).hash.slice(1), password: "correct horse battery" });
    // Invited as ada, not yet accepted: the IdP's ada is someone else, and gets another id.
    const forAda = (await root<Invite>("POST", "/v1/auth/invites", { user: "ada", name: "Ada Local" })).body;
    const first = await browserSignIn(t);
    expect(((await (await withCookie(t, first.session!.value)("GET", "/v1/me")).json()) as Me).id).toBe("ada-2");
    expect((await accept(forAda)).status).toBe(200);
    expect((await t.broker.store.db.query("select user_id from identities where provider_id = 'idp'")).rows).toEqual([{ user_id: "ada-2" }]);

    // An invite for a new account, whose id an identity of another provider has since come to hold (made before
    // this fix, say): accepting it would hand that person's account to whoever holds the link.
    const forGrace = (await root<Invite>("POST", "/v1/auth/invites", { user: "grace" })).body;
    await t.broker.store.upsertUser({ id: "grace", name: "Grace", email: undefined, admin: false, source: "oidc" }, false);
    await t.broker.store.insertIdentity("idp", "g-2002", "grace");
    const refused = await accept(forGrace);
    expect([refused.status, refused.body.error?.code]).toEqual([409, "conflict"]);
    expect(refused.body.error?.message).toContain("grace");
    expect(await t.broker.store.passwordHash("grace")).toBeUndefined();
    // An admin's invite for that account as it is now is a reset of it, by their stated choice: that is accepted.
    const reset = (await root<Invite>("POST", "/v1/auth/invites", { user: "grace", reset: true })).body;
    expect(reset.reset).toBe(true);
    expect((await accept(reset)).status).toBe(200);
    expect(await t.broker.store.passwordHash("grace")).toBeDefined();
  });

  it("makes an invite for an account that signs in elsewhere only as a reset the admin asks for (round 3, R6b)", async () => {
    const t = await setup({ password: true, person: { sub: "mallory-sub", preferred_username: "dave" } });
    const root = t.as(TOKENS.root);
    // Mallory signs in first, through the IdP, and is given the id dave; the admin then invites the real Dave.
    expect(((await (await withCookie(t, (await browserSignIn(t)).session!.value)("GET", "/v1/me")).json()) as Me).id).toBe("dave");
    const refused = await root<{ error?: { code: string; message: string; path?: string } }>("POST", "/v1/auth/invites", { user: "dave" });
    expect([refused.status, refused.body.error?.code, refused.body.error?.path]).toEqual([409, "conflict", "reset"]);
    expect(refused.body.error?.message).toBe("dave is an existing account that signs in with Example IdP: an invite for it resets its password, and whoever signs in there keeps the account; send reset: true if that is meant, or invite another id");
    expect((await t.broker.store.db.query("select count(*)::int as n from invites")).rows).toEqual([{ n: 0 }]);
    // Asked for, it is a reset, and says so.
    const reset = await root<Invite>("POST", "/v1/auth/invites", { user: "dave", reset: true });
    expect([reset.status, reset.body.reset]).toEqual([201, true]);
    // A new account's invite says it is none; a local account's is a reset without asking; nobody's cannot be one.
    expect((await root<Invite>("POST", "/v1/auth/invites", { user: "erin" })).body.reset).toBe(false);
    const erin = (await root<Invite>("POST", "/v1/auth/invites", { user: "erin" })).body;
    expect((await t.as(undefined)("POST", "/v1/auth/invites:accept", { token: new URL(erin.url).hash.slice(1), password: "correct horse battery" })).status).toBe(200);
    expect((await root<Invite>("POST", "/v1/auth/invites", { user: "erin" })).body.reset).toBe(true);
    const nobody = await root<{ error?: { code: string; path?: string } }>("POST", "/v1/auth/invites", { user: "zed", reset: true });
    expect([nobody.status, nobody.body.error?.code, nobody.body.error?.path]).toEqual([404, "not_found", "reset"]);
  });

  it("links a first sign-in to the user with the same verified email when the provider allows it", async () => {
    const t = await setup({ password: true, oidc: { linkByEmail: true }, person: { sub: "g-7", preferred_username: "lin", email: "Lin@Example.test", email_verified: true } });
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "lin", email: "lin@example.test" });
    await t.as(undefined)("POST", "/v1/auth/invites:accept", { token: new URL(invite.body.url).hash.slice(1), password: "correct horse battery" });
    const { session } = await browserSignIn(t);
    expect(((await (await withCookie(t, session!.value)("GET", "/v1/me")).json()) as Me).id).toBe("lin");

    // An unverified email links nothing.
    t.idp.person = { sub: "g-8", preferred_username: "lin", email: "lin@example.test", email_verified: false };
    const other = await browserSignIn(t);
    expect(((await (await withCookie(t, other.session!.value)("GET", "/v1/me")).json()) as Me).id).toBe("lin-2");
  });

  it("never links to an account whose email was itself never verified (no pre-account takeover)", async () => {
    const t = await setup({ oidc: { linkByEmail: true }, person: { sub: "mallory-sub", preferred_username: "mallory", email: "victim@corp.test", email_verified: false } });
    // Mallory signs up at the IdP with the victim's address, unverified: her account holds that email, unverified.
    const mallory = ((await (await withCookie(t, (await browserSignIn(t)).session!.value)("GET", "/v1/me")).json()) as Me).id;
    expect(mallory).toBe("mallory");
    // The address's real owner signs in later, verified: a user of their own, not Mallory's.
    t.idp.person = { sub: "victim-sub", preferred_username: "victim", email: "victim@corp.test", email_verified: true };
    const victim = ((await (await withCookie(t, (await browserSignIn(t)).session!.value)("GET", "/v1/me")).json()) as Me).id;
    expect(victim).toBe("victim");
    const rows = (await t.broker.store.db.query<{ id: string; email_verified: boolean }>("select id, email_verified from users where id in ('mallory', 'victim') order by id")).rows;
    expect(rows).toEqual([{ id: "mallory", email_verified: false }, { id: "victim", email_verified: true }]);
  });

  it("accepts the CLI's ID tokens as bearer tokens, for the CLI's client only", async () => {
    const t = await setup();
    const wellKnown = (await (await fetch(`${t.url}/.well-known/hangar`)).json()) as { auth: unknown; mode: string };
    expect(wellKnown).toMatchObject({ auth: { kind: "oidc", issuer: t.idp.issuer, clientId: "hangar-cli" }, mode: "self-hosted" });
    const cli = await t.idp.idToken();
    expect(((await t.as(cli)<Me>("GET", "/v1/me")).body)).toMatchObject({ id: "ada", via: "oidc" });
    // A token for the console's confidential client is not a bearer token.
    const consoleToken = await t.idp.idToken({}, CLIENT.id);
    expect((await t.as(consoleToken)("GET", "/v1/me")).status).toBe(401);
    // Expired, or alg none: refused.
    expect((await t.as(await t.idp.idToken({ exp: Math.floor(Date.now() / 1000) - 600 }))("GET", "/v1/me")).status).toBe(401);
    t.idp.tamper = { alg: "none" };
    expect((await t.as(await t.idp.idToken())("GET", "/v1/me")).status).toBe(401);
    // An access token is not an ID token, whatever its audience: refused by its type, or by the client it names.
    t.idp.tamper = { typ: "at+jwt" };
    expect((await t.as(await t.idp.idToken())("GET", "/v1/me")).status).toBe(401);
    t.idp.tamper = { typ: "application/at+JWT" };
    expect((await t.as(await t.idp.idToken())("GET", "/v1/me")).status).toBe(401);
    t.idp.tamper = {};
    expect((await t.as(await t.idp.idToken({ client_id: "some-other-app" }))("GET", "/v1/me")).status).toBe(401);
    expect((await t.as(await t.idp.idToken({ client_id: "hangar-cli" }))("GET", "/v1/me")).status).toBe(200);
  });
});

describe("local accounts", () => {
  it("invites with a one-time link, hashes with argon2id, signs in with a cookie, and changes the password", async () => {
    const t = await setup({ password: true });
    const anon = t.as(undefined);
    expect((await t.as(TOKENS.bob)("POST", "/v1/auth/invites", { user: "eve" })).status).toBe(403);
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "carol", name: "Carol C", email: "carol@example.test" });
    expect(invite.status).toBe(201);
    expect(invite.body.url).toMatch(/^https:\/\/hangar\.test\/invite#hgi_/);
    const token = new URL(invite.body.url).hash.slice(1);

    // Refused passwords leave the invite usable; the one that is set uses it up.
    expect((await anon("POST", "/v1/auth/invites:accept", { token, password: "short" })).status).toBe(400);
    expect((await anon("POST", "/v1/auth/invites:accept", { token, password: "carol carol? no: correct horse" })).status).toBe(400);
    const ok = await fetch(`${t.url}/v1/auth/invites:accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, password: "correct horse battery" }) });
    expect(ok.status).toBe(200);
    expect((await anon("POST", "/v1/auth/invites:accept", { token, password: "correct horse battery" })).status).toBe(401);
    // An expired link does nothing.
    const stale = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "dan", expiresInHours: 1 });
    await t.broker.store.db.query("update invites set expires_at = now() - interval '1 minute'");
    expect((await anon("POST", "/v1/auth/invites:accept", { token: new URL(stale.body.url).hash.slice(1), password: "correct horse battery" })).status).toBe(401);
    expect(cookieOf(ok, SESSION)!.value).toMatch(/^hgc_/);

    const hash = (await t.broker.store.db.query<{ hash: string }>("select hash from passwords where user_id = 'carol'")).rows[0]!.hash;
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);

    const signIn = (password: string, remember = false) =>
      fetch(`${t.url}/v1/auth/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "password", username: "carol", password, remember }) });
    const wrong = await signIn("wrong password here");
    const nobody = await fetch(`${t.url}/v1/auth/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "password", username: "nobody", password: "wrong password here" }) });
    expect([wrong.status, await wrong.json()]).toEqual([nobody.status, await nobody.json()]);
    const signed = await signIn("correct horse battery", true);
    expect(signed.status).toBe(200);
    const cookie = cookieOf(signed, SESSION)!;
    expect(cookie.header).toMatch(/Max-Age=4\d{4}/);
    const session = (await signed.json()) as ConsoleSession;
    expect(session.user).toMatchObject({ id: "carol", name: "Carol C" });

    // A password change ends the other sessions, not this one.
    const other = cookieOf(await signIn("correct horse battery"), SESSION)!.value;
    const change = await withCookie(t, cookie.value, session.csrf)("PUT", "/v1/me/password", { current: "correct horse battery", password: "a whole new passphrase" });
    expect(change.status).toBe(200);
    expect((await withCookie(t, other)("GET", "/v1/me")).status).toBe(401);
    expect((await withCookie(t, cookie.value)("GET", "/v1/me")).status).toBe(200);
    expect((await signIn("a whole new passphrase")).status).toBe(200);
    // The CLI's password sign-in names the provider too.
    expect((await anon("POST", "/v1/auth/login", { provider: "password", username: "carol", password: "a whole new passphrase" })).status).toBe(200);
    expect((await anon("POST", "/v1/auth/login", { provider: "idp", username: "carol", password: "a whole new passphrase" })).status).toBe(400);
    // No password ever reaches the audit trail.
    expect(JSON.stringify(readAudit(t.dataDir))).not.toMatch(/horse|passphrase/);
  });
});

describe("the console's cookie and the gateway's host", () => {
  it("warns when the gateway shares the console's host name, whatever the ports, and examples/local does not", async () => {
    const { sharedCookieHost } = await import("../server.ts");
    expect(sharedCookieHost("http://127.0.0.1:8080", "ws://127.0.0.1:8081")).toBe("127.0.0.1");
    expect(sharedCookieHost("https://Hangar.example.com", "wss://hangar.example.com:8443")).toBe("hangar.example.com");
    expect(sharedCookieHost("https://hangar.example.com", "wss://gw.example.com")).toBeUndefined();
    const local = await Bun.file(new URL("../../../../examples/local/broker.yaml", import.meta.url)).text();
    const field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)`, "m").exec(local)![1]!;
    expect(sharedCookieHost(field("publicUrl"), field("gatewayUrl"))).toBeUndefined();
  });

  it("stops the broker from starting when shared, unless allowSharedHost says the operator knows (round 2, N-a)", async () => {
    const shared = { publicUrl: "http://127.0.0.1:8080", gatewayUrl: "ws://127.0.0.1:8081" };
    const refused = await testBroker({ config: shared }).then(
      (t) => (closers.push(t.close), "started"),
      (error: Error) => error.message,
    );
    expect(refused).toContain("127.0.0.1");
    expect(refused).toContain("allowSharedHost");
    const allowed = await testBroker({ config: { ...shared, allowSharedHost: true } });
    closers.push(allowed.close);
    expect((await fetch(`${allowed.url}/healthz`)).status).toBe(200);
  });

  it("on plain http, refuses preview hosts under the console's parent domain unless allowSharedHost (round 3, H1)", async () => {
    const { sharedCookieParent } = await import("../server.ts");
    // Without __Host- cookies, a preview's page could set a cookie for the parent domain the console is under.
    expect(sharedCookieParent("http://hangar.example.com", "apps.example.com")).toBe("example.com");
    expect(sharedCookieParent("http://example.com:8080", "apps.example.com")).toBe("example.com");
    expect(sharedCookieParent("http://localhost:8080", "localhost")).toBe("localhost");
    // On https the console's cookies are __Host-, which no sibling can set; elsewhere, or on an address, none is shared.
    expect(sharedCookieParent("https://hangar.example.com", "apps.example.com")).toBeUndefined();
    expect(sharedCookieParent("http://hangar.example.com", "apps.example.net")).toBeUndefined();
    expect(sharedCookieParent("http://hangar.corp.example", "apps.other.example")).toBeUndefined();
    expect(sharedCookieParent("http://127.0.0.1:8080", "localhost")).toBeUndefined();
    expect(sharedCookieParent("http://hangar.example.com", undefined)).toBeUndefined();
    // Host names compare as a browser has them: in punycode, lowercase, without a trailing dot (round 4).
    expect(sharedCookieParent("http://app.bücher.test", "preview.bücher.test")).toBe("xn--bcher-kva.test");
    expect(sharedCookieParent("http://app.xn--bcher-kva.test", "preview.bücher.test")).toBe("xn--bcher-kva.test");
    expect(sharedCookieParent("http://app.bücher.test", "preview.xn--bcher-kva.test")).toBe("xn--bcher-kva.test");
    expect(sharedCookieParent("http://app.rv.test.", "preview.rv.test")).toBe("rv.test");
    expect(sharedCookieParent("http://app.rv.test", "preview.rv.test.")).toBe("rv.test");
    expect(sharedCookieParent("http://APP.RV.test", "Preview.rv.TEST")).toBe("rv.test");
    expect(sharedCookieParent("http://app.bücher.test", "preview.bucher.test")).toBeUndefined();
    const local = await Bun.file(new URL("../../../../examples/local/broker.yaml", import.meta.url)).text();
    const field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)`, "m").exec(local)![1]!;
    expect(sharedCookieParent(field("publicUrl"), field("gatewayHostSuffix"))).toBeUndefined();

    const shared = { publicUrl: "http://hangar.example.test:8080", gatewayUrl: "ws://gw.example.test:8081", gatewayHostSuffix: "apps.example.test" };
    const refused = await testBroker({ config: shared }).then(
      (t) => (closers.push(t.close), "started"),
      (error: Error) => error.message,
    );
    expect(refused).toContain("example.test");
    expect(refused).toContain("allowSharedHost");
    const allowed = await testBroker({ config: { ...shared, allowSharedHost: true } });
    closers.push(allowed.close);
    expect((await fetch(`${allowed.url}/healthz`)).status).toBe(200);
    for (const config of [
      { publicUrl: "http://app.bücher.test:8080", gatewayUrl: "ws://gw.bücher.test:8081", gatewayHostSuffix: "preview.bücher.test" },
      { publicUrl: "http://app.rv.test.:8080", gatewayUrl: "ws://gw.rv.test:8081", gatewayHostSuffix: "preview.rv.test" },
    ]) {
      const started = await testBroker({ config }).then(
        (t) => (closers.push(t.close), "started"),
        (error: Error) => error.message,
      );
      expect(started).toContain("allowSharedHost");
    }
  });

  it("is one per request: two session or flow cookies are refused, not one picked (round 2, N-a)", async () => {
    const t = await setup({ password: true });
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "carol" });
    const ok = await fetch(`${t.url}/v1/auth/invites:accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(invite.body.url).hash.slice(1), password: "correct horse battery" }) });
    const session = cookieOf(ok, SESSION)!.value;
    expect((await fetch(`${t.url}/v1/me`, { headers: { cookie: `${SESSION}=${session}` } })).status).toBe(200);
    for (const cookie of [`${SESSION}=${session}; ${SESSION}=hgc_someone-elses`, `${SESSION}=hgc_someone-elses; ${SESSION}=${session}`]) {
      const twice = await fetch(`${t.url}/v1/me`, { headers: { cookie } });
      const body = (await twice.json()) as { error: { code: string; message: string } };
      expect([twice.status, body.error.code]).toEqual([401, "unauthorized"]);
      expect(body.error.message).toContain("more than one");
    }
    // The forge connection's flow cookie, likewise (forges.test.ts, F1): back to the account page, connecting nothing.
    const forge = await fetch(`${t.url}/v1/oauth/callback?state=x&code=y`, { redirect: "manual", headers: { cookie: "__Host-hangar_oauth=a; __Host-hangar_oauth=b" } });
    expect(forge.status).toBe(302);
  });

  it("is hangar_session, host-only and not Secure, on a plain-http publicUrl", async () => {
    const t = await testBroker({ config: { publicUrl: "http://127.0.0.1:8080", auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [{ kind: "password", label: "Hangar account" }] } } });
    closers.push(t.close);
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "carol" });
    const ok = await fetch(`${t.url}/v1/auth/invites:accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(invite.body.url).hash.slice(1), password: "correct horse battery" }) });
    const cookie = cookieOf(ok, "hangar_session")!;
    expect(cookie.value).toMatch(/^hgc_/);
    expect(cookie.header).not.toMatch(/Secure|Domain/i);
    expect((await fetch(`${t.url}/v1/me`, { headers: { cookie: `hangar_session=${cookie.value}` } })).status).toBe(200);
  });
});

describe("changing a password", () => {
  it("is rate-limited like a sign-in, so the current password cannot be guessed through it", async () => {
    const t = await setup({ password: true });
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "dora" });
    const accepted = await fetch(`${t.url}/v1/auth/invites:accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(invite.body.url).hash.slice(1), password: "correct horse battery" }) });
    const session = cookieOf(accepted, SESSION)!.value;
    const { csrf } = (await accepted.json()) as ConsoleSession;
    const change = (current: string) => withCookie(t, session, csrf)("PUT", "/v1/me/password", { current, password: "another long password" }).then((r) => r.status);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push(await change(`guess-${i}`));
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    // Blocked for the window, even with the right one.
    expect(await change("correct horse battery")).toBe(429);
  });
});

describe("a new password and API tokens", () => {
  it("revokes the account's API tokens when asked on a change, and by default on an admin's reset", async () => {
    const t = await setup({ password: true });
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "erin" });
    const accepted = await fetch(`${t.url}/v1/auth/invites:accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(invite.body.url).hash.slice(1), password: "correct horse battery" }) });
    const session = cookieOf(accepted, SESSION)!.value;
    const { csrf } = (await accepted.json()) as ConsoleSession;
    const asErin = withCookie(t, session, csrf);
    const mint = async (name: string) => ((await (await asErin("POST", "/v1/me/tokens", { name })).json()) as { token: string }).token;
    const works = async (token: string) => (await t.as(token)("GET", "/v1/me")).status === 200;

    // A change keeps them unless asked.
    const kept = await mint("kept");
    expect((await asErin("PUT", "/v1/me/password", { current: "correct horse battery", password: "a second long password" })).status).toBe(200);
    expect(await works(kept)).toBe(true);
    expect((await asErin("PUT", "/v1/me/password", { current: "a second long password", password: "a third long password", revokeTokens: true })).status).toBe(200);
    expect(await works(kept)).toBe(false);

    // An admin's reset (an invite for an existing account) revokes them unless the admin says to keep them.
    const before = await mint("before-reset");
    const reset = async (body: Record<string, unknown>) => {
      const again = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "erin", ...body });
      expect(again.status).toBe(201);
      const done = await fetch(`${t.url}/v1/auth/invites:accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(again.body.url).hash.slice(1), password: "a reset long password" }) });
      expect(done.status).toBe(200);
      return { session: cookieOf(done, SESSION)!.value, csrf: ((await done.json()) as ConsoleSession).csrf };
    };
    const after = await reset({});
    expect(await works(before)).toBe(false);
    const survivor = ((await (await withCookie(t, after.session, after.csrf)("POST", "/v1/me/tokens", { name: "survivor" })).json()) as { token: string }).token;
    await reset({ keepTokens: true });
    expect(await works(survivor)).toBe(true);
  });
});

describe("login CSRF", () => {
  it("signs in only from the console's own origin, with a JSON body", async () => {
    const t = await setup({ password: true });
    const invite = await t.as(TOKENS.root)<Invite>("POST", "/v1/auth/invites", { user: "mal" });
    const token = new URL(invite.body.url).hash.slice(1);
    const post = (path: string, body: string, headers: Record<string, string>) => fetch(`${t.url}${path}`, { method: "POST", headers, body });
    const json = { "content-type": "application/json" };

    // Another site's page posts the invite (or a sign-in) to set its session in the victim's browser.
    const crossAccept = await post("/v1/auth/invites:accept", JSON.stringify({ token, password: "correct horse battery" }), { ...json, origin: "https://evil.example" });
    expect([crossAccept.status, cookieOf(crossAccept, SESSION)]).toEqual([403, undefined]);
    const accepted = await post("/v1/auth/invites:accept", JSON.stringify({ token, password: "correct horse battery" }), { ...json, origin: "https://hangar.test" });
    expect(accepted.status).toBe(200);

    const signIn = JSON.stringify({ provider: "password", username: "mal", password: "correct horse battery" });
    // A form can send text/plain without a preflight: never taken as JSON.
    const form = await post("/v1/auth/session", signIn, { "content-type": "text/plain" });
    expect([form.status, cookieOf(form, SESSION)]).toEqual([400, undefined]);
    for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }] as Record<string, string>[]) {
      const refused = await post("/v1/auth/session", signIn, { ...json, ...headers });
      expect([refused.status, cookieOf(refused, SESSION)], JSON.stringify(headers)).toEqual([403, undefined]);
    }
    for (const headers of [{ origin: "https://hangar.test", "sec-fetch-site": "same-origin" }, {}] as Record<string, string>[]) {
      expect((await post("/v1/auth/session", signIn, { ...json, ...headers })).status, JSON.stringify(headers)).toBe(200);
    }
    // Any JSON route wants JSON, not a form's body.
    const plain = await fetch(`${t.url}/v1/me/tokens`, { method: "POST", headers: { authorization: `Bearer ${TOKENS.root}`, "content-type": "text/plain" }, body: JSON.stringify({ name: "x" }) });
    expect([plain.status, ((await plain.json()) as { error: { code: string } }).error.code]).toEqual([400, "unsupported_protocol"]);
  });
});
