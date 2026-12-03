import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { acme, cleanup, KEY, PRICES, setup } from "../../../broker/src/billing/testing.ts";
import { TOKENS } from "../../../broker/src/testkit.ts";
import { cli } from "../test-helpers.ts";

/** hangar admin billing, against a cloud-mode broker and the fake of Paddle: an operator's path for a subscription Hangar refused. */

afterEach(cleanup);
setDefaultTimeout(30_000);

describe("hangar admin billing", () => {
  it("lists a conflict, binds its subscription to an org and resolves another", async () => {
    const t = await setup();
    await acme(t);
    const as = (token: string) => ({ env: { HANGAR_URL: t.url, HANGAR_TOKEN: token } });
    // Support makes two subscriptions in Paddle's dashboard, naming acme.
    const acmeId = (await t.query("select id from orgs where slug = 'acme'"))[0]!.id as string;
    const made = [];
    for (const quantity of [3, 4]) {
      const res = await fetch(`${t.fake.url}/transactions`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "paddle-version": "1", "content-type": "application/json" },
        body: JSON.stringify({ items: [{ price_id: PRICES.year, quantity }], custom_data: { hangar_org: acmeId } }),
      });
      made.push(await t.fake.completeCheckout(((await res.json()) as { data: { checkout: { url: string } } }).data.checkout.url));
    }
    const [first, second] = made;

    const listed = await cli(["admin", "billing", "conflicts"], as(TOKENS.root));
    expect(listed.code).toBe(0);
    expect(listed.out).toMatch(/^ID\s+KIND\s+SUBSCRIPTION\s+ORG\s+AT\s+REFUND\s+RESOLVED\n/);
    expect(listed.out).toContain(first!.id);
    const items = JSON.parse((await cli(["admin", "billing", "conflicts", "--json"], as(TOKENS.root))).out).items as { id: string; subscription: string }[];
    expect(items.map((c) => c.subscription).sort()).toEqual([first!.id, second!.id].sort());

    const bound = await cli(["admin", "billing", "bind", first!.id, "acme"], as(TOKENS.root));
    expect([bound.code, bound.out]).toEqual([0, `${first!.id} is acme's (active); its conflicts are resolved\n`]);
    expect((await t.view()).status).toBe("active");

    const other = items.find((c) => c.subscription === second!.id)!;
    const resolved = await cli(["admin", "billing", "resolve", other.id], as(TOKENS.root));
    expect([resolved.code, resolved.out]).toEqual([0, `conflict ${other.id} (unbound) is resolved\n`]);
    expect((await cli(["admin", "billing", "conflicts"], as(TOKENS.root))).err).toBe("no open billing conflicts\n");
    expect(JSON.parse((await cli(["admin", "billing", "conflicts", "--all", "--json"], as(TOKENS.root))).out).items).toHaveLength(2);

    // Not an operator: refused by the broker.
    const refused = await cli(["admin", "billing", "conflicts"], as(TOKENS.alice));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("operator admins");
    // A verb it does not have.
    const unknown = await cli(["admin", "billing", "refund"], as(TOKENS.root));
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("hangar admin billing has no refund");
  });
});
