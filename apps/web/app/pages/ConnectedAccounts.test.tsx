import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ForgeView } from "@hangar/protocol";
import { createClient } from "../lib/api.ts";
import { ForgeList, oauthOutcome } from "./ConnectedAccounts.tsx";

const NOW = Date.parse("2026-11-01T10:00:00Z");
const forges: ForgeView[] = [
  { host: "gitlab.internal", kind: "gitlab", label: "GitLab (gitlab.internal)", oauth: true, connected: true, via: "oauth", account: "alice", expiresAt: "2026-11-01T12:00:00Z", lastRefreshedAt: "2026-11-01T09:58:00Z" },
  { host: "github.com", kind: "github", label: "GitHub", oauth: false, connected: false },
  { host: "ghe.internal", kind: "github", label: "GitHub Enterprise (ghe.internal)", oauth: true, connected: true, via: "oauth", account: "alice-ghe", error: "ghe.internal refused the token request: bad_refresh_token" },
  { host: "old.internal", kind: "gitlab", label: "Old GitLab", oauth: true, connected: false, via: "token", account: "al", expiresAt: "2026-10-30T00:00:00Z" },
];

const render = () => renderToStaticMarkup(<ForgeList forges={forges} now={NOW} onConnect={() => {}} onToken={() => {}} onDisconnect={() => {}} />);
const row = (html: string, host: string) => html.split("<li>").find((item) => item.includes(`>${host}<`)) ?? "";

describe("connected accounts", () => {
  it("shows each forge's account, status, expiry and refresh error with the actions that apply", () => {
    const html = render();
    const gitlab = row(html, "gitlab.internal");
    expect(gitlab).toContain("Connected");
    expect(gitlab).toContain('<span class="mono">alice</span>');
    expect(gitlab).toContain("signed in with OAuth");
    expect(gitlab).toContain("expires in 2 hours");
    expect(gitlab).toContain("Reconnect");
    expect(gitlab).toContain("Disconnect");

    const github = row(html, "github.com");
    expect(github).toContain("Not connected");
    expect(github).not.toContain("Connect</button>");
    expect(github).toContain("Use a token");
    expect(github).not.toContain("Disconnect");

    const ghe = row(html, "ghe.internal");
    expect(ghe).toContain("Refresh failing");
    expect(ghe).toContain("bad_refresh_token");

    const old = row(html, "old.internal");
    expect(old).toContain("Expired");
    expect(old).toContain("personal access token");
  });

  it("reads the OAuth callback's outcome from the query", () => {
    expect(oauthOutcome(new URLSearchParams("forge=gitlab.internal&connected=1"))).toEqual({ host: "gitlab.internal", ok: true });
    expect(oauthOutcome(new URLSearchParams("forge=gitlab.internal&error=The+user+denied+access"))).toEqual({ host: "gitlab.internal", ok: false, error: "The user denied access" });
    expect(oauthOutcome(new URLSearchParams("error=This+sign-in+link+expired"))).toEqual({ ok: false, error: "This sign-in link expired" });
    expect(oauthOutcome(new URLSearchParams("tab=tokens"))).toBeUndefined();
  });

  it("starts OAuth with a POST to the forge's start route and returns the authorize URL", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ authorizeUrl: "https://gitlab.internal/oauth/authorize?state=s" }), { status: 200 }));
    const client = createClient({ fetch, token: () => "hgs_x" });
    expect(await client.forges.startOAuth("gitlab.internal:8443")).toEqual({ authorizeUrl: "https://gitlab.internal/oauth/authorize?state=s" });
    expect(fetch).toHaveBeenCalledWith("/v1/forges/gitlab.internal%3A8443/oauth:start", expect.objectContaining({ method: "POST", headers: expect.objectContaining({ authorization: "Bearer hgs_x" }) }));
  });
});
