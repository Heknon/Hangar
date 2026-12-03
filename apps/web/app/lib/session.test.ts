import { describe, expect, it, mock } from "bun:test";
import { createClient, type Fetch } from "./api.ts";
import { clearSession, loadSession, saveSession } from "./session.ts";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const session = { user: { id: "ada", admin: false, via: "session" as const }, expiresAt: "2099-01-01T00:00:00Z", csrf: "c".repeat(43) };

describe("the console's cookie session", () => {
  it("signs in with the cookie the broker sets, keeps only the CSRF token, and sends it on changes alone", async () => {
    const fetchImpl = mock<Fetch>(async () => json(200, session));
    const client = createClient({ fetch: fetchImpl });
    const started = await client.login("ada", "a long passphrase", { provider: "corp", remember: true });
    const [path, init] = fetchImpl.mock.calls[0]!;
    expect([path, init!.method, init!.credentials]).toEqual(["/v1/auth/session", "POST", "same-origin"]);
    expect(JSON.parse(String(init!.body))).toEqual({ username: "ada", password: "a long passphrase", remember: true, provider: "corp" });
    // No bearer token anywhere: the session is the HttpOnly cookie.
    expect((init!.headers as Record<string, string>).authorization).toBeUndefined();

    saveSession(started);
    await client.me().catch(() => undefined);
    await client.tokens.revoke("tok_1").catch(() => undefined);
    const [, get] = fetchImpl.mock.calls[1]!;
    const [, del] = fetchImpl.mock.calls[2]!;
    expect((get!.headers as Record<string, string>)["x-hangar-csrf"]).toBeUndefined();
    expect((del!.headers as Record<string, string>)["x-hangar-csrf"]).toBe(session.csrf);
    expect(del!.credentials).toBe("same-origin");

    // Nothing of it in web storage, and a legacy bearer session there is cleared.
    window.localStorage.setItem("hangar.session", JSON.stringify({ token: "hgs_old" }));
    saveSession(started);
    expect(window.localStorage.getItem("hangar.session")).toBeNull();
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(session.csrf);
    clearSession();
    expect(loadSession()).toBeUndefined();
  });

  it("asks the broker whose cookie it is, signs out with DELETE, and builds identity-provider links on this origin", async () => {
    const fetchImpl = mock<Fetch>(async () => json(200, session));
    const client = createClient({ fetch: fetchImpl });
    expect(await client.session()).toEqual(session);
    await client.logout();
    expect(fetchImpl.mock.calls.map(([path, init]) => `${init!.method} ${String(path)}`)).toEqual(["GET /v1/auth/session", "DELETE /v1/auth/session"]);
    expect(client.oidcStartUrl("corp sso", "/environments/env-1", true)).toBe("/v1/auth/oidc/corp%20sso/start?return=%2Fenvironments%2Fenv-1&remember=1");
  });

  it("creates scoped, limited tokens", async () => {
    const fetchImpl = mock<Fetch>(async () => json(201, { id: "tok_1", name: "ci", createdAt: "2026-01-01T00:00:00Z", scopes: ["envs:create", "envs:run"], limits: { template: "ci", name: "ci-*" }, token: "hgr_x" }));
    const client = createClient({ fetch: fetchImpl });
    await client.tokens.create("ci", { expiresInDays: 7, scopes: ["envs:create", "envs:run"], limits: { template: "ci", name: "ci-*" } });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({ name: "ci", expiresInDays: 7, scopes: ["envs:create", "envs:run"], limits: { template: "ci", name: "ci-*" } });
  });
});
