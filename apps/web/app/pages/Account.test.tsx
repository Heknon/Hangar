import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "bun:test";
import { InviteLink, InviteResetChoice } from "./Account.tsx";

describe("invites", () => {
  it("says when a link resets an existing account's password rather than making an account (round 3, R6b)", () => {
    const fresh = renderToStaticMarkup(<InviteLink link={{ user: "erin", url: "https://hangar.test/invite#hgi_x", expiresAt: "2026-12-06T10:00:00Z", reset: false }} />);
    expect(fresh).toContain("Invite for erin");
    expect(fresh).not.toContain("resets");
    const reset = renderToStaticMarkup(<InviteLink link={{ user: "dave", url: "https://hangar.test/invite#hgi_y", expiresAt: "2026-12-06T10:00:00Z", reset: true }} />);
    expect(reset).toContain("Password reset for dave");
    expect(reset).toContain("This resets the password of the existing account dave");
  });

  it("offers a reset, with the broker's reason, when the account signs in elsewhere", () => {
    const html = renderToStaticMarkup(<InviteResetChoice message="dave is an existing account that signs in with Corp SSO" onReset={() => {}} />);
    expect(html).toContain("signs in with Corp SSO");
    expect(html).toContain("Create a password reset link instead");
  });
});
