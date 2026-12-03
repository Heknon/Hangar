import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type EnvironmentForgeToken, type ForgeView, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { fakeRepoReader, readAudit, spyClient, testBroker, testPolicy, TOKENS } from "../testkit.ts";
import { silentLogger } from "@hangar/telemetry";

type Items<T> = { items: T[] };

/** A GitLab- or GitHub-shaped OAuth server and user API, just enough for the broker. */
async function fakeForge(kind: "gitlab" | "github") {
  const state = {
    codes: new Map<string, { challenge: string; user: string }>(),
    access: new Map<string, string>(),
    refresh: new Map<string, string>(),
    revoked: [] as string[],
    requests: [] as string[],
    failRefresh: false,
    expiresIn: 7200,
    n: 0,
  };
  const issue = (user: string) => {
    state.n++;
    const access = `${kind}-access-${state.n}`;
    const refresh = `${kind}-refresh-${state.n}`;
    state.access.set(access, user);
    state.refresh.set(refresh, user);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: state.expiresIn, scope: kind === "gitlab" ? "api write_repository" : "repo,read:org,workflow" };
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://forge");
      const body = await text(req);
      state.requests.push(`${req.method} ${url.pathname}`);
      const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (req.method === "POST" && url.pathname.endsWith("/token")) {
        const form = new URLSearchParams(body);
        if (form.get("client_id") !== "app-id" || form.get("client_secret") !== "app-secret") return json(401, { error: "invalid_client" });
        if (form.get("grant_type") === "authorization_code") {
          const code = state.codes.get(form.get("code") ?? "");
          state.codes.delete(form.get("code") ?? "");
          const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
          if (!code || code.challenge !== challenge) return json(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return json(200, issue(code.user));
        }
        if (form.get("grant_type") === "refresh_token") {
          const user = state.refresh.get(form.get("refresh_token") ?? "");
          if (state.failRefresh || !user) return json(400, { error: "invalid_grant", error_description: "The refresh token is invalid" });
          state.refresh.delete(form.get("refresh_token")!);
          return json(200, issue(user));
        }
      }
      if (req.method === "POST" && url.pathname.endsWith("/revoke")) {
        state.revoked.push(new URLSearchParams(body).get("token") ?? "");
        return json(200, {});
      }
      if (req.method === "DELETE" && url.pathname.endsWith("/applications/app-id/grant")) {
        if (req.headers.authorization !== `Basic ${Buffer.from("app-id:app-secret").toString("base64")}`) return json(401, {});
        state.revoked.push((JSON.parse(body) as { access_token: string }).access_token);
        return json(204, {});
      }
      const user = state.access.get(bearer) ?? (bearer.startsWith("pat-") ? bearer.slice(4) : undefined);
      if (url.pathname === "/api/user") {
        if (!user) return json(401, { message: "401 Unauthorized" });
        if (kind === "gitlab") return json(200, { id: 1, username: user });
        return json(200, { login: user }, bearer.startsWith("pat-") ? { "x-oauth-scopes": "repo, workflow", "github-authentication-token-expiration": "2027-01-01 00:00:00 UTC" } : {});
      }
      if (url.pathname === "/api/personal_access_tokens/self" && user) return json(200, { scopes: ["api"], expires_at: "2027-02-01" });
      json(404, { message: "not found" });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    base,
    /** What the forge does when the user approves: a code bound to the PKCE challenge in the authorize URL. */
    approve(authorizeUrl: string, user: string, challenge?: string) {
      const params = new URL(authorizeUrl).searchParams;
      const code = `code-${state.codes.size}-${Math.random()}`;
      state.codes.set(code, { challenge: challenge ?? params.get("code_challenge")!, user });
      return { code, state: params.get("state")! };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function setup(options: { policy?: Policy } = {}) {
  const gitlab = await fakeForge("gitlab");
  const github = await fakeForge("github");
  closers.push(gitlab.close, github.close);
  let now = Date.parse("2026-11-01T10:00:00Z");
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
  const repoReader = fakeRepoReader({});
  const oauth = (base: string, prefix: string) => ({ clientId: "app-id", clientSecretEnv: "FORGE_SECRET", authorizeUrl: `${base}${prefix}/authorize`, tokenUrl: `${base}${prefix}/token` });
  const t = await testBroker({
    providers: { local: provider },
    repoReader,
    now: clock.now,
    env: { FORGE_SECRET: "app-secret" },
    logger: silentLogger,
    policy: options.policy ?? testPolicy({ running: 10, total: 10 }),
    config: {
      environmentBrokerUrl: "http://10.0.0.5:8080",
      forges: [
        { host: "gitlab.test", kind: "gitlab", apiUrl: `${gitlab.base}/api`, oauth: oauth(gitlab.base, "/oauth") },
        { host: "github.test", kind: "github", label: "GitHub (test)", apiUrl: `${github.base}/api`, oauth: oauth(github.base, "/login/oauth") },
      ],
    },
  });
  closers.push(t.close);
  const alice = t.as(TOKENS.alice);
  const bob = t.as(TOKENS.bob);
  const start = async (token: string, host: string) => {
    const response = await fetch(`${t.url}/v1/forges/${host}/oauth:start`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const setCookie = response.headers.get("set-cookie") ?? "";
    const cookie = /^__Host-hangar_oauth=([^;]+)/.exec(setCookie)?.[1];
    return { status: response.status, body: (await response.json()) as { authorizeUrl: string }, cookie, setCookie };
  };
  /** `cookie`: this browser's flow cookie; `raw`, a Cookie header as sent instead. */
  const callback = async (query: Record<string, string>, cookie: string | undefined, raw?: string) => {
    const header = raw ?? (cookie ? `other=1; __Host-hangar_oauth=${cookie}` : undefined);
    const response = await fetch(`${t.url}/v1/oauth/callback?${new URLSearchParams(query)}`, { redirect: "manual", headers: header ? { cookie: header } : {} });
    return { status: response.status, location: new URL(response.headers.get("location") ?? "") };
  };
  const connect = async (token: string, host: string, user: string) => {
    const forge = host === "gitlab.test" ? gitlab : github;
    const started = await start(token, host);
    return callback(forge.approve(started.body.authorizeUrl, user), started.cookie);
  };
  const forges = async (api = alice) => (await api<Items<ForgeView>>("GET", "/v1/forges")).body.items;
  const envTokens = async (token: string) => {
    const response = await fetch(`${t.url}/v1/environment/forge-tokens`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: (await response.json()) as Items<EnvironmentForgeToken> & { error?: { code: string } } };
  };
  const hangarOf = (verb: "create" | "resume", index = -1) => (provider.calls.filter((c) => c.verb === verb).at(index)!.request as VerbRequest<"create">).hangar!;
  return { ...t, gitlab, github, clock, provider, repoReader, alice, bob, start, callback, connect, forges, envTokens, hangarOf };
}

describe("forge accounts", () => {
  it("connects GitLab and GitHub with OAuth and PKCE, then lists the accounts", async () => {
    const t = await setup();
    expect(await t.forges()).toEqual([
      { host: "gitlab.test", kind: "gitlab", label: "GitLab (gitlab.test)", oauth: true, connected: false },
      { host: "github.test", kind: "github", label: "GitHub (test)", oauth: true, connected: false },
    ]);

    const started = await t.start(TOKENS.alice, "gitlab.test");
    const authorize = new URL(started.body.authorizeUrl);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      client_id: "app-id",
      redirect_uri: "https://hangar.test/v1/oauth/callback",
      response_type: "code",
      scope: "api write_repository",
      code_challenge_method: "S256",
    });
    expect(started.cookie).toBeTruthy();
    const done = await t.callback(t.gitlab.approve(started.body.authorizeUrl, "alice-gl"), started.cookie);
    expect(done.status).toBe(302);
    expect(`${done.location.pathname}${done.location.search}`).toBe("/account?forge=gitlab.test&connected=1");

    expect((await t.connect(TOKENS.alice, "github.test", "alice-gh")).location.searchParams.get("connected")).toBe("1");
    expect(new URL((await t.start(TOKENS.alice, "github.test")).body.authorizeUrl).searchParams.get("scope")).toBe("repo read:org workflow");

    const [gitlab, github] = await t.forges();
    expect(gitlab).toMatchObject({ connected: true, via: "oauth", account: "alice-gl", scopes: ["api", "write_repository"], expiresAt: "2026-11-01T12:00:00.000Z", lastRefreshedAt: "2026-11-01T10:00:00.000Z" });
    expect(github).toMatchObject({ connected: true, via: "oauth", account: "alice-gh" });
    expect(await t.forges(t.bob)).toMatchObject([{ connected: false }, { connected: false }]);

    const stored = await t.broker.store.db.query<{ access_token: string }>("select access_token from forge_accounts");
    expect(stored.rows.map((r) => r.access_token).join()).not.toContain("access-");
    const audit = readAudit(t.dataDir).map((e) => `${e.action} ${e.result}`);
    expect(audit).toContain("forges.connect:gitlab.test ok");
    expect(JSON.stringify(readAudit(t.dataDir))).not.toContain("access-");
  });

  it("refuses an unknown or reused state, another browser, a denied grant and a PKCE mismatch", async () => {
    const t = await setup();
    const error = (r: { location: URL }) => r.location.searchParams.get("error") ?? "";

    expect(error(await t.callback({ code: "x", state: "forged" }, "cookie"))).toMatch(/expired or was already used/);

    const one = await t.start(TOKENS.alice, "gitlab.test");
    const approved = t.gitlab.approve(one.body.authorizeUrl, "alice-gl");
    expect(error(await t.callback(approved, "another-browser"))).toMatch(/same browser/);
    expect(error(await t.callback(approved, one.cookie))).toMatch(/expired or was already used/);

    const two = await t.start(TOKENS.alice, "gitlab.test");
    const denied = await t.callback({ state: t.gitlab.approve(two.body.authorizeUrl, "x").state, error: "access_denied", error_description: "The user denied access" }, two.cookie);
    expect([denied.location.searchParams.get("forge"), error(denied)]).toEqual(["gitlab.test", "The user denied access"]);

    const three = await t.start(TOKENS.alice, "gitlab.test");
    const tampered = await t.callback(t.gitlab.approve(three.body.authorizeUrl, "alice-gl", "not-the-challenge"), three.cookie);
    expect(error(tampered)).toMatch(/refused the token request: PKCE verification failed/);

    expect((await t.forges())[0]).toMatchObject({ connected: false });
    expect((await t.alice("POST", "/v1/forges/nope.test/oauth:start")).status).toBe(404);
  });

  it("keeps its flow cookie __Host-, so a sibling host cannot plant one, and takes no flow from two (round 3, F1)", async () => {
    const t = await setup();
    const error = (r: { location: URL }) => r.location.searchParams.get("error") ?? "";
    const started = await t.start(TOKENS.bob, "github.test");
    expect(started.setCookie).toBe(`__Host-hangar_oauth=${started.cookie}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`);
    // Bob's flow, approved by the victim at the forge, with bob's nonce tossed into the victim's browser by a preview
    // page (document.cookie, Domain= the parent): it can be no __Host- cookie, so it is not this browser's flow.
    const tossed = await t.callback(t.github.approve(started.body.authorizeUrl, "victim-gh"), undefined, `hangar_oauth=${started.cookie}`);
    expect(error(tossed)).toMatch(/same browser/);
    expect((await t.forges(t.bob)).find((f) => f.host === "github.test")).toMatchObject({ connected: false });
    // Two flow cookies: neither is taken.
    const again = await t.start(TOKENS.bob, "github.test");
    const approved = t.github.approve(again.body.authorizeUrl, "bob-gh");
    const twice = await t.callback(approved, undefined, `__Host-hangar_oauth=${again.cookie}; __Host-hangar_oauth=${started.cookie}`);
    expect([twice.status, error(twice)]).toEqual([302, "This browser sent more than one connection cookie, so which is its own cannot be told. Connect again from your account page."]);
    expect((await t.forges(t.bob)).find((f) => f.host === "github.test")).toMatchObject({ connected: false });
    // Refused before its state is used: the flow still finishes in the browser that holds only its own cookie.
    expect((await t.callback(approved, again.cookie)).location.searchParams.get("connected")).toBe("1");
  });

  it("refreshes tokens near expiry, records failures, and shows the account disconnected once the token expires", async () => {
    const t = await setup();
    await t.connect(TOKENS.alice, "gitlab.test", "alice-gl");
    await t.broker.forges.refreshDue();
    expect(t.gitlab.state.requests.filter((r) => r.endsWith("/token"))).toHaveLength(1);

    t.clock.advance(115 * 60_000);
    await Promise.all([t.broker.forges.refreshDue(), t.broker.forges.refresh("alice", "gitlab.test")]);
    expect(t.gitlab.state.requests.filter((r) => r.endsWith("/token"))).toHaveLength(2);
    expect((await t.forges())[0]).toMatchObject({ connected: true, lastRefreshedAt: "2026-11-01T11:55:00.000Z", expiresAt: "2026-11-01T13:55:00.000Z" });
    const row = await t.broker.store.getForgeAccount("alice", "gitlab.test");
    expect([row?.accessToken, row?.refreshToken]).toEqual(["gitlab-access-2", "gitlab-refresh-2"]);

    t.gitlab.state.failRefresh = true;
    t.clock.advance(115 * 60_000);
    await t.broker.forges.refreshDue();
    t.clock.advance(60_001);
    await t.broker.forges.refreshDue();
    expect((await t.forges())[0]).toMatchObject({ connected: true, error: "gitlab.test refused the token request: The refresh token is invalid" });
    expect(readAudit(t.dataDir).filter((e) => e.action === "forges.refresh:gitlab.test").map((e) => e.result)).toEqual(["forbidden"]);

    t.clock.advance(10 * 60_000);
    expect((await t.forges())[0]).toMatchObject({ connected: false, error: expect.any(String) });
  });

  it("accepts a personal access token the forge confirms and refuses one it rejects", async () => {
    const t = await setup();
    const ok = await t.alice<ForgeView>("PUT", "/v1/forges/github.test/token", { token: "pat-alice-gh" });
    expect(ok.body).toMatchObject({ host: "github.test", connected: true, via: "token", account: "alice-gh", scopes: ["repo", "workflow"], expiresAt: "2027-01-01T00:00:00.000Z" });
    const gl = await t.alice<ForgeView>("PUT", "/v1/forges/gitlab.test/token", { token: "pat-alice-gl" });
    expect(gl.body).toMatchObject({ via: "token", account: "alice-gl", scopes: ["api"], expiresAt: "2027-02-01T23:59:59.000Z" });
    const bad = await t.alice("PUT", "/v1/forges/gitlab.test/token", { token: "glpat-wrong" });
    expect([bad.status, bad.body.error?.code, bad.body.error?.path]).toEqual([400, "invalid_spec", "token"]);
    expect((await t.forges())[0]).toMatchObject({ account: "alice-gl" });
  });

  it("disconnect revokes OAuth grants at the forge, never personal tokens", async () => {
    const t = await setup();
    await t.connect(TOKENS.alice, "gitlab.test", "alice-gl");
    await t.connect(TOKENS.alice, "github.test", "alice-gh");
    expect((await t.alice("DELETE", "/v1/forges/gitlab.test")).status).toBe(200);
    expect((await t.alice("DELETE", "/v1/forges/github.test")).status).toBe(200);
    expect(t.gitlab.state.revoked).toEqual(["gitlab-access-1"]);
    expect(t.github.state.revoked).toEqual(["github-access-1"]);
    expect(await t.forges()).toMatchObject([{ connected: false }, { connected: false }]);
    expect((await t.alice("DELETE", "/v1/forges/gitlab.test")).status).toBe(404);

    await t.alice("PUT", "/v1/forges/gitlab.test/token", { token: "pat-alice-gl" });
    await t.alice("DELETE", "/v1/forges/gitlab.test");
    expect(t.gitlab.state.revoked).toHaveLength(1);
    expect(readAudit(t.dataDir).filter((e) => e.action.startsWith("forges.disconnect")).map((e) => e.result)).toEqual(["ok", "ok", "not_found", "ok"]);
  });
});

describe("environment forge tokens", () => {
  it("gives an environment its owner's tokens only, rotates the credential on start and revokes it on delete", async () => {
    const t = await setup();
    await t.connect(TOKENS.alice, "gitlab.test", "alice-gl");
    await t.alice("PUT", "/v1/forges/github.test/token", { token: "pat-alice-gh" });
    await t.connect(TOKENS.bob, "gitlab.test", "bob-gl");

    const env = (await t.alice<Environment>("POST", "/v1/environments", { requestId: "e1" })).body;
    const created = t.hangarOf("create");
    expect(created.url).toBe("http://10.0.0.5:8080");
    expect(created.token).toMatch(/^hgv_[\w-]{43}$/);
    const stored = await t.broker.store.db.query<{ env_token_hash: string }>("select env_token_hash from environments");
    expect(stored.rows[0]!.env_token_hash).not.toContain(created.token);

    const fetched = await t.envTokens(created.token);
    expect(fetched.body.items).toEqual([
      { host: "github.test", kind: "github", token: "pat-alice-gh", username: "x-access-token", account: "alice-gh", apiHost: new URL(t.github.base).host, expiresAt: "2027-01-01T00:00:00.000Z" },
      { host: "gitlab.test", kind: "gitlab", token: "gitlab-access-1", username: "oauth2", account: "alice-gl", apiHost: new URL(t.gitlab.base).host, expiresAt: "2026-11-01T12:00:00.000Z" },
    ]);
    expect((await t.envTokens(TOKENS.alice)).status).toBe(401);
    expect((await t.alice("GET", "/v1/environments")).status).toBe(200);
    expect((await t.as(created.token)("GET", "/v1/environments")).status).toBe(401);

    await t.alice("POST", `/v1/environments/${env.envId}:resume`);
    expect(t.provider.calls.filter((c) => c.verb === "resume").at(-1)!.request).not.toHaveProperty("hangar");
    expect((await t.envTokens(created.token)).status).toBe(200);

    await t.alice("POST", `/v1/environments/${env.envId}:pause`);
    await t.alice("POST", `/v1/environments/${env.envId}:resume`);
    const rotated = t.hangarOf("resume");
    expect(rotated.token).not.toBe(created.token);
    expect((await t.envTokens(created.token)).status).toBe(401);
    expect((await t.envTokens(rotated.token)).body.items).toHaveLength(2);

    t.clock.advance(115 * 60_000);
    expect((await t.envTokens(rotated.token)).body.items.find((i) => i.host === "gitlab.test")?.token).toBe("gitlab-access-3");

    await t.alice("DELETE", `/v1/environments/${env.envId}`);
    expect((await t.envTokens(rotated.token)).status).toBe(401);
  });

  it("narrows to the spec's forges and policy's allow list, and rate-limits each environment", async () => {
    const policy = Policy.parse({ ...testPolicy({ running: 10, total: 10 }), forges: { allow: ["gitlab.*"] } });
    const t = await setup({ policy });
    await t.alice("PUT", "/v1/forges/gitlab.test/token", { token: "pat-alice-gl" });
    await t.alice("PUT", "/v1/forges/github.test/token", { token: "pat-alice-gh" });

    await t.alice("POST", "/v1/environments", { requestId: "p1" });
    const byPolicy = await t.envTokens(t.hangarOf("create").token);
    expect(byPolicy.body.items.map((i) => i.host)).toEqual(["gitlab.test"]);

    const denied = await t.alice("POST", "/v1/environments", { requestId: "p2", spec: { customizations: { hangar: { forges: ["github.test"] } } } });
    expect([denied.status, denied.body.error?.code, denied.body.error?.path]).toEqual([403, "policy_denied", "customizations.hangar.forges"]);

    let last = 0;
    for (let i = 0; i < 31; i++) last = (await t.envTokens(t.hangarOf("create").token)).status;
    expect(last).toBe(429);
  });

  it("an empty spec list gets nothing; a named forge only that one", async () => {
    const t = await setup();
    await t.alice("PUT", "/v1/forges/gitlab.test/token", { token: "pat-alice-gl" });
    await t.alice("PUT", "/v1/forges/github.test/token", { token: "pat-alice-gh" });
    await t.alice("POST", "/v1/environments", { requestId: "s1", spec: { customizations: { hangar: { forges: ["github.test"] } } } });
    expect((await t.envTokens(t.hangarOf("create").token)).body.items.map((i) => i.host)).toEqual(["github.test"]);
    await t.alice("POST", "/v1/environments", { requestId: "s2", spec: { customizations: { hangar: { forges: [] } } } });
    expect((await t.envTokens(t.hangarOf("create").token)).body.items).toEqual([]);
  });

  it("clones with the forge account first and falls back to a credential named by the host", async () => {
    const t = await setup();
    await t.alice("PUT", "/v1/me/credentials/gitlab.test", { value: "old-credential" });
    await t.alice("PUT", "/v1/me/credentials/other.test", { value: "other-credential" });
    await t.alice("PUT", "/v1/forges/github.test/token", { token: "pat-alice-gh" });
    await t.connect(TOKENS.alice, "gitlab.test", "alice-gl");

    const clone = async (requestId: string, url: string) => {
      await t.alice("POST", "/v1/environments", { requestId, repo: { url } });
      const request = t.provider.calls.filter((c) => c.verb === "create").at(-1)!.request as VerbRequest<"create">;
      return { git: request.git, value: request.secrets?.["hangar-git"] };
    };
    expect(await clone("c1", "https://gitlab.test/a/b.git")).toEqual({ git: { username: "oauth2", secret: "hangar-git" }, value: "gitlab-access-1" });
    expect(await clone("c2", "https://github.test/a/b.git")).toEqual({ git: { username: "x-access-token", secret: "hangar-git" }, value: "pat-alice-gh" });
    expect(await clone("c3", "https://other.test/a/b.git")).toEqual({ git: { username: "oauth2", secret: "hangar-git" }, value: "other-credential" });
    expect(t.repoReader.credentials).toEqual(["gitlab-access-1", "pat-alice-gh", "other-credential"]);
  });
});
