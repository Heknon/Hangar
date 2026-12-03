import { afterEach, describe, expect, it } from "bun:test";
import { HangarError, type ApiToken, type LoginResponse, type Me } from "@hangar/protocol";
import { readAudit, tempDir, testBroker, testConfig, TOKENS } from "../testkit.ts";
import type { IncomingMessage } from "node:http";
import { LoginLimiter, safeReturnPath } from "./accounts.ts";
import { clientAddress } from "./http.ts";
import { INVALID_LOGIN, type PasswordBackend } from "./ldap.ts";

const USERS: Record<string, { password: string; name: string; email?: string; admin?: boolean }> = {
  carol: { password: "carol-pass", name: "Carol C", email: "carol@example.test" },
  dave: { password: "dave-pass", name: "Dave", admin: true },
};

/** A directory in a map; the real LDAP backend is tested in ldap.test.ts. */
const fakeDirectory = (): PasswordBackend & { calls: number; delayMs: number } => {
  const backend = {
    calls: 0,
    delayMs: 0,
    async verify(username: string, password: string) {
      backend.calls++;
      if (backend.delayMs) await Bun.sleep(backend.delayMs);
      // As LDAP does: case, width and insignificant spaces do not tell two names apart.
      username = username.normalize("NFKC").trim().toLowerCase();
      const user = USERS[username];
      if (!user || user.password !== password) throw new HangarError("unauthorized", INVALID_LOGIN);
      return { id: username, name: user.name, email: user.email, admin: user.admin ?? false };
    },
  };
  return backend;
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup(options: Parameters<typeof testBroker>[0] = {}) {
  const directory = fakeDirectory();
  const t = await testBroker({ passwordBackend: directory, ...options });
  closers.push(t.close);
  return { ...t, directory, anon: t.as(undefined) };
}

describe("sign-in and sessions", () => {
  it("logs in with a password, authenticates the session everywhere, and logs out", async () => {
    const t = await setup();
    const wellKnown = await t.anon<{ auth: { kind: string; password: boolean } }>("GET", "/.well-known/hangar");
    expect(wellKnown.body.auth).toEqual({ kind: "token", password: true });

    const login = await t.anon<LoginResponse>("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" });
    expect(login.status).toBe(200);
    expect(login.body.token).toMatch(/^hgs_[\w-]{43}$/);
    expect(login.body.user).toEqual({ id: "carol", name: "Carol C", email: "carol@example.test", admin: false, via: "session" });
    expect(Date.parse(login.body.expiresAt) - Date.now()).toBeGreaterThan(11.9 * 3_600_000);

    const carol = t.as(login.body.token);
    expect((await carol<Me>("GET", "/v1/me")).body).toEqual(login.body.user);
    expect((await carol("GET", "/v1/environments")).status).toBe(200);
    const stored = await t.broker.store.db.query<{ token_hash: string }>("select token_hash from sessions");
    expect(stored.rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.rows[0]!.token_hash).not.toContain(login.body.token);

    expect((await carol("POST", "/v1/auth/logout")).status).toBe(200);
    const after = await carol("GET", "/v1/me");
    expect([after.status, after.body.error?.code]).toEqual([401, "unauthorized"]);

    const admin = await t.anon<LoginResponse>("POST", "/v1/auth/login", { username: "dave", password: "dave-pass" });
    expect(admin.body.user.admin).toBe(true);

    const audit = readAudit(t.dataDir).filter((e) => e.action.startsWith("auth."));
    expect(audit.map((e) => `${e.user}:${e.action}:${e.result}`)).toEqual(["carol:auth.login:ok", "carol:auth.logout:ok", "dave:auth.login:ok"]);
    expect(JSON.stringify(readAudit(t.dataDir))).not.toContain("pass");
  });

  it("fails every wrong credential the same way and rate-limits by username and address", async () => {
    const t = await setup();
    const wrongPassword = await t.anon("POST", "/v1/auth/login", { username: "carol", password: "nope" });
    const noUser = await t.anon("POST", "/v1/auth/login", { username: "mallory", password: "nope" });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body).toEqual(noUser.body);
    expect(wrongPassword.body.error).toEqual({ code: "unauthorized", message: INVALID_LOGIN, retryable: false });
    const empty = await t.anon("POST", "/v1/auth/login", { username: "carol", password: "" });
    expect([empty.status, empty.body.error?.code]).toEqual([400, "invalid_spec"]);

    for (let i = 0; i < 4; i++) await t.anon("POST", "/v1/auth/login", { username: "carol", password: "nope" });
    const calls = t.directory.calls;
    const limited = await fetch(`${t.url}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "carol", password: "carol-pass" }) });
    const limitedBody = (await limited.json()) as { error: { code: string; retryable: boolean } };
    expect([limited.status, limitedBody.error.code, limitedBody.error.retryable]).toEqual([429, "quota_exceeded", true]);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(800);
    expect(t.directory.calls).toBe(calls);
    expect((await t.anon("POST", "/v1/auth/login", { username: "dave", password: "dave-pass" })).status).toBe(200);
    expect(readAudit(t.dataDir).filter((e) => e.user === "carol").map((e) => e.result)).toEqual([
      "unauthorized",
      "invalid_spec",
      "unauthorized",
      "unauthorized",
      "unauthorized",
      "unauthorized",
      "quota_exceeded",
    ]);
  });

  it("pads failed sign-ins to a minimum duration", async () => {
    const t = await setup({ failureFloorMs: 150 });
    for (const username of ["carol", "nobody"]) {
      const started = Date.now();
      await t.anon("POST", "/v1/auth/login", { username, password: "wrong" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(145);
    }
  });

  it("expires sessions and says password sign-in is off when no backend is configured", async () => {
    let clock = Date.now();
    const t = await setup({ now: () => clock });
    const { body } = await t.anon<LoginResponse>("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" });
    clock += 13 * 3_600_000;
    expect((await t.as(body.token)("GET", "/v1/me")).status).toBe(401);
    // The retention job forgets ended sessions.
    await t.broker.prune();
    expect((await t.broker.store.db.query("select * from sessions")).rows).toEqual([]);

    const plain = await testBroker();
    closers.push(plain.close);
    const off = await plain.as(undefined)("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" });
    expect([off.status, off.body.error?.code]).toEqual([404, "not_found"]);
    expect((await plain.as(undefined)<{ auth: { password: boolean } }>("GET", "/.well-known/hangar")).body.auth.password).toBe(false);
  });
});

describe("the path to go back to after signing in", () => {
  const PUBLIC = "https://hangar.test";
  /** Where a browser goes from a redirect to `location`, from any page of the console: this origin, or it is not safe. */
  const staysHome = (location: string) => {
    if (location.startsWith("//") || location.startsWith("/\\")) return false;
    return ["https://hangar.test/", "https://hangar.test/a/b/", "https://hangar.test/v1/auth/oidc/callback?x=1"].every((from) => new URL(location, from).origin === PUBLIC);
  };

  it("is never another origin after dot segments are resolved (round 2, R3)", () => {
    for (const value of ["/.//evil.example", "/a/..//evil.example", "/%2e//evil.example", "/%2E%2E//evil.example", "/./%2e/..//evil.example/x", "/a/b/../..//evil.example?q=1", "/.\\evil.example"]) {
      const path = safeReturnPath(value, PUBLIC);
      expect([value, path, staysHome(path)]).toEqual([value, expect.any(String), true]);
    }
    expect(safeReturnPath("/a/../environments?x=1#y", PUBLIC)).toBe("/environments?x=1#y");
  });

  it("stays home whatever it is made of (a fuzz of slashes, dots and their escapes)", () => {
    const parts = ["/", "/", ".", "..", "%2e", "%2E", "%2f", "%5c", "\\", "evil.example", "a", "?", "#", ":", "@", "%00", "https:"];
    let seed = 42;
    // xorshift32: every bit of it varies, so each part is picked as often.
    const next = () => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), seed >>> 0);
    for (let i = 0; i < 20_000; i++) {
      let value = "/";
      for (let n = next() % 8; n >= 0; n--) value += parts[next() % parts.length];
      const path = safeReturnPath(value, PUBLIC);
      if (!staysHome(path)) throw new Error(`${JSON.stringify(value)} gives ${JSON.stringify(path)}`);
    }
  });
});

describe("static tokens", () => {
  it("name their user by an id like any other: lowercase, so no second spelling of a taken one (round 2, N-b)", () => {
    for (const user of ["Alice", "ACME", "alice bob", "-alice", "a".repeat(64)]) {
      expect(() => testConfig(tempDir(), { auth: { tokens: { [TOKENS.alice]: { user } } } })).toThrow(/user id/);
    }
    for (const user of ["alice", "ci-bot", "a.b@example.org"]) expect(testConfig(tempDir(), { auth: { tokens: { [TOKENS.alice]: { user } } } }).auth.tokens?.[TOKENS.alice]?.user).toBe(user);
  });
});

describe("a directory's email addresses", () => {
  const ldap = (extra: Record<string, unknown> = {}) => ({
    config: { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [{ kind: "ldap", id: "ldap", url: "ldap://directory.test", bindDN: "cn=hangar", bindPassword: "x", userSearchBase: "dc=test", ...extra }] } },
  });
  const verified = async (t: Awaited<ReturnType<typeof setup>>) => (await t.broker.store.db.query<{ email_verified: boolean }>("select email_verified from users where id = 'carol'")).rows[0]?.email_verified;

  it("count as verified by default, and not when ldap.emailVerified is false (round 2, L3)", async () => {
    const trusted = await setup(ldap());
    expect((await trusted.anon("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" })).status).toBe(200);
    expect(await verified(trusted)).toBe(true);
    // A directory where people edit their own mail attribute: an address there proves nothing.
    const editable = await setup(ldap({ emailVerified: false }));
    expect((await editable.anon("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" })).status).toBe(200);
    expect(await verified(editable)).toBe(false);
  });
});

describe("personal API tokens", () => {
  it("creates, uses, lists and deletes tokens; the value is returned once", async () => {
    const t = await setup();
    const { body: session } = await t.anon<LoginResponse>("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" });
    const carol = t.as(session.token);

    const created = await carol<ApiToken & { token: string }>("POST", "/v1/me/tokens", { name: "laptop", expiresInDays: 30 });
    expect(created.status).toBe(201);
    // A copy: bun test's toMatchObject writes its asymmetric matchers into the object it checks.
    expect({ ...created.body }).toMatchObject({ id: expect.stringMatching(/^tok_[0-9a-f]{16}$/), name: "laptop", token: expect.stringMatching(/^hgr_/) });
    expect(Date.parse(created.body.expiresAt!) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const duplicate = await carol("POST", "/v1/me/tokens", { name: "laptop" });
    expect([duplicate.status, duplicate.body.error?.code]).toEqual([409, "conflict"]);

    const viaToken = t.as(created.body.token);
    expect((await viaToken<Me>("GET", "/v1/me")).body).toEqual({ ...session.user, via: "api-token", tokenId: created.body.id, scopes: ["admin"] });
    const listed = await carol<{ items: ApiToken[] }>("GET", "/v1/me/tokens");
    expect(listed.body.items).toHaveLength(1);
    expect(listed.body.items[0]).not.toHaveProperty("token");
    expect(listed.body.items[0]!.lastUsedAt).toBeDefined();

    expect((await t.as(TOKENS.bob)("DELETE", `/v1/me/tokens/${created.body.id}`)).status).toBe(404);
    expect((await carol("DELETE", `/v1/me/tokens/${created.body.id}`)).status).toBe(200);
    expect((await viaToken("GET", "/v1/me")).status).toBe(401);
    expect(readAudit(t.dataDir).filter((e) => e.action.startsWith("tokens.")).map((e) => `${e.user}:${e.action}:${e.result}`)).toEqual([
      `carol:tokens.create:${created.body.id}:ok`,
      expect.stringMatching(/^carol:tokens\.create:tok_\w+:conflict$/),
      `bob:tokens.delete:${created.body.id}:not_found`,
      `carol:tokens.delete:${created.body.id}:ok`,
    ]);
  });

  it("lets static-token users mint tokens that keep their identity", async () => {
    const t = await setup();
    const root = t.as(TOKENS.root);
    expect((await root<Me>("GET", "/v1/me")).body).toEqual({ id: "root", admin: true, via: "static-token" });
    const { body } = await root<{ token: string; id: string }>("POST", "/v1/me/tokens", { name: "ci" });
    expect((await t.as(body.token)<Me>("GET", "/v1/me")).body).toEqual({ id: "root", admin: true, via: "api-token", tokenId: expect.stringMatching(/^tok_/), scopes: ["admin"] });
    expect((await t.as("hgr_not-a-real-token")("GET", "/v1/me")).status).toBe(401);
  });
});

describe("the client's address", () => {
  const req = (remoteAddress: string, forwarded?: string) => ({ socket: { remoteAddress }, headers: forwarded ? { "x-forwarded-for": forwarded } : {} }) as unknown as IncomingMessage;
  it("is the connection's unless proxies are trusted, and never what the client wrote further left", () => {
    expect(clientAddress(req("10.0.0.9", "6.6.6.6"), 0)).toBe("10.0.0.9");
    expect(clientAddress(req("10.0.0.9", "6.6.6.6, 203.0.113.7"), 1)).toBe("203.0.113.7");
    expect(clientAddress(req("10.0.0.9", "6.6.6.6, 203.0.113.7, 10.0.0.8"), 2)).toBe("203.0.113.7");
    expect(clientAddress(req("10.0.0.9"), 1)).toBe("10.0.0.9");
  });
});

describe("LoginLimiter", () => {
  it("counts in Postgres, so a second broker on the same database sees the same failures", async () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    // Replicas share the database and its encryption key.
    const encryptionKey = Buffer.alloc(32, 7).toString("base64");
    const first = await setup({ now: () => clock, config: { encryptionKey } });
    const second = await testBroker({ db: first.broker.store.db, passwordBackend: first.directory, failureFloorMs: 0, now: () => clock, config: { encryptionKey } });
    for (let i = 0; i < 5; i++) await (i % 2 ? first : second).as(undefined)("POST", "/v1/auth/login", { username: "carol", password: "nope" });
    const limited = await second.as(undefined)("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" });
    expect([limited.status, limited.body.error?.code]).toEqual([429, "quota_exceeded"]);
    // No username or address is stored: only hashes.
    const rows = (await first.broker.store.db.query<{ key_hash: string }>("select key_hash from login_failures")).rows;
    expect(rows.length).toBe(2);
    expect(JSON.stringify(rows)).not.toContain("carol");
    // The window ends: allowed again, and the retention job forgets it.
    clock += 16 * 60_000;
    expect((await first.as(undefined)("POST", "/v1/auth/login", { username: "carol", password: "carol-pass" })).status).toBe(200);
    await first.broker.reap();
    expect((await first.broker.store.db.query("select * from login_failures")).rows).toEqual([]);
    second.server.closeAllConnections();
    second.server.close();
  });

  it("slows one account guessed from many addresses, after more tries than one address gets", async () => {
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const t = await setup({ now: () => clock });
    const limiter = new LoginLimiter(t.broker.store, { max: 2, accountMax: 3, windowMs: 1000, now: () => clock });
    // Each reserve counts a try before it is checked; 0 means it may go ahead.
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(0);
    expect(await limiter.reserve("carol", "10.0.0.2")).toBe(0);
    expect(await limiter.reserve("Carol", "10.0.0.3")).toBe(0);
    expect(await limiter.reserve("carol", "10.0.0.4")).toBe(1);
    expect(await limiter.reserve("dave", "10.0.0.4")).toBe(0);
    clock += 1001;
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(0);
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(0);
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(1);
    await limiter.succeeded("carol", "10.0.0.1");
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(0);
    // A try the directory could not answer is given back.
    await limiter.release("carol", "10.0.0.1");
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(0);
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(0);
    expect(await limiter.reserve("carol", "10.0.0.1")).toBe(1);
  });

  it("keeps one count for every spelling of a name the directory treats alike", async () => {
    const t = await setup();
    for (const variant of [" carol", "CAROL", "\uff43\uff41\uff52\uff4f\uff4c", "carol  ", "\u3000carol"]) {
      expect((await t.anon("POST", "/v1/auth/login", { username: variant, password: "wrong" })).status, JSON.stringify(variant)).toBe(401);
    }
    const limited = await t.anon("POST", "/v1/auth/login", { username: "c a r o l".replaceAll(" ", ""), password: "carol-pass" });
    expect([limited.status, limited.body.error?.code]).toEqual([429, "quota_exceeded"]);
  });

  it("counts a burst of tries before any is checked, so only the allowed number reach the directory", async () => {
    const t = await setup();
    // A directory that takes a moment to answer, as a real one does: every try in the burst is in flight at once.
    t.directory.delayMs = 50;
    const statuses = await Promise.all(Array.from({ length: 30 }, (_, i) => t.anon("POST", "/v1/auth/login", { username: "carol", password: `wrong-${i}` }).then((r) => r.status)));
    expect(statuses.filter((status) => status === 401).length).toBe(5);
    expect(statuses.filter((status) => status === 429).length).toBe(25);
    expect(t.directory.calls).toBe(5);
  });
});
