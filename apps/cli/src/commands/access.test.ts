import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Environment } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { testBroker, TOKENS } from "../../../broker/src/testkit.ts";
import { cli } from "../test-helpers.ts";

/** share, token create with scopes and limits, and list and list --all, against a real broker. */

let t: Awaited<ReturnType<typeof testBroker>>;
const as = (token: string) => ({ env: { HANGAR_URL: t.url, HANGAR_TOKEN: token } });

beforeAll(async () => {
  t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) } });
  await t.as(TOKENS.alice)<Environment>("POST", "/v1/environments", { template: "default", name: "app" });
  await t.as(TOKENS.bob)<Environment>("POST", "/v1/environments", { template: "default", name: "bobs" });
});
afterAll(() => t.close());

describe("hangar share", () => {
  it("adds, lists and removes a share, printing the broker's notes", async () => {
    const added = await cli(["share", "add", "app", "bob", "--role", "user"], as(TOKENS.alice));
    expect(added.code).toBe(0);
    expect(added.out).toStartWith("app is shared with bob as user\nnote: ");
    expect(added.out).toEndWith("next: hangar share list app\n");
    const listed = await cli(["share", "list", "app"], as(TOKENS.alice));
    expect(listed.out).toMatch(/^WITH\s+ROLE\s+BY\s+SINCE\nbob\s+user\s+alice\s+\d+s ago\n$/);
    expect(JSON.parse((await cli(["share", "list", "app", "--json"], as(TOKENS.alice))).out).items).toMatchObject([{ with: "bob", kind: "user", role: "user" }]);

    // Bob sees it with --all, as alice/app; his plain list is his own.
    expect((await cli(["list"], as(TOKENS.bob))).out).not.toContain("alice/app");
    expect((await cli(["list", "--all"], as(TOKENS.bob))).out).toMatch(/alice\/app\s+/);
    // A user may not re-share; the broker says so.
    const refused = await cli(["share", "add", "alice/app", "carol", "--role", "viewer"], as(TOKENS.bob));
    expect([refused.code, refused.err]).toEqual([4, "error forbidden: sharing it needs the admin role, and you have user access to alice/app; ask its owner to share it with you at that role\n"]);

    expect(await cli(["share", "add", "app", "bob", "--role", "owner"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("--role is one of viewer, user, admin") });
    expect(await cli(["share", "remove", "app", "bob"], as(TOKENS.alice))).toMatchObject({ code: 2 });
    // --json prints only JSON: the API's list after add, a small result after remove.
    expect(JSON.parse((await cli(["share", "add", "app", "bob", "--role", "viewer", "--json"], as(TOKENS.alice))).out)).toMatchObject({ items: [{ with: "bob", role: "viewer" }] });
    expect(JSON.parse((await cli(["share", "remove", "app", "bob", "--yes", "--json"], as(TOKENS.alice))).out)).toEqual({ env: "app", with: "bob", removed: true });
    await cli(["share", "add", "app", "bob", "--role", "user"], as(TOKENS.alice));
    const removed = await cli(["share", "remove", "app", "bob", "--yes"], as(TOKENS.alice));
    expect(removed.out).toBe("app is no longer shared with bob\nnext: hangar share list app\n");
    expect((await cli(["share", "list", "app"], as(TOKENS.alice))).err).toBe("app is shared with no one\nnext: hangar share add app <user> --role user\n");
    expect((await cli(["list", "--all"], as(TOKENS.bob))).out).not.toContain("alice/app");
  });
});

describe("hangar token", () => {
  it("creates a scoped, limited token that can do only that, and lists its scopes", async () => {
    const created = await cli(["token", "create", "ci", "--scope", "envs:read,envs:create", "--scope", "envs:run", "--template", "default", "--names", "ci-*", "--expires", "7d"], as(TOKENS.alice));
    expect(created.code).toBe(0);
    const token = created.out.trim();
    expect(token).toStartWith("hgr_");
    const listed = await cli(["token", "list"], as(TOKENS.alice));
    expect(listed.out).toMatch(/\nt\S+\s+ci\s+envs:read,envs:create,envs:run\s+template default, names ci-\*\s+never\s+\d{4}-\d\d-\d\d\n$/);

    // Inside its limits it creates; outside them, and for verbs it lacks, the broker refuses.
    expect((await cli(["new", "ci-one", "--no-wait"], as(token))).code).toBe(0);
    expect((await cli(["new", "other", "--no-wait"], as(token))).err).toMatch(/^error forbidden: .*ci-\*/);
    expect((await cli(["delete", "ci-one", "--yes"], as(token))).err).toMatch(/^error forbidden: .*envs:delete/);

    expect(await cli(["token", "create", "--scope", "envs:fly"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("not envs:fly") });
    expect(await cli(["token", "create", "--names", "ci"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("--names is a name prefix ending in *") });
    // Without a name it is named for the day.
    const unnamed = await cli(["token", "create", "--json"], as(TOKENS.alice));
    expect(JSON.parse(unnamed.out)).toMatchObject({ name: `token-${new Date().toISOString().slice(0, 10)}`, scopes: ["admin"] });
  });
});
