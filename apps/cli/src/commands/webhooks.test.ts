import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { testBroker, TOKENS } from "../../../broker/src/testkit.ts";
import { cli } from "../test-helpers.ts";

/** hangar webhook add, list, test, deliveries, redeliver, rotate and remove, against a real broker and receiver. */

let t: Awaited<ReturnType<typeof testBroker>>;
let receiver: Server;
let url = "";
let status = 204;
const as = (token: string) => ({ env: { HANGAR_URL: t.url, HANGAR_TOKEN: token } });

beforeAll(async () => {
  receiver = createServer((req, res) => (req.resume(), req.on("end", () => res.writeHead(status).end())));
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks`;
  t = await testBroker({ providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, config: { webhooks: { allowPrivate: ["127.0.0.1/32"], testsPerMinute: 60 } } });
});
afterAll(async () => {
  await t.close();
  await new Promise((done) => receiver.close(done));
});

describe("hangar webhook", () => {
  it("adds one, printing its secret once, lists it, tests it, and shows and resends its deliveries", async () => {
    const added = await cli(["webhook", "add", url, "--events", "env.ready,env.failed", "--events", "env.deleted", "--description", "ops"], as(TOKENS.alice));
    expect(added.code, added.err).toBe(0);
    const id = /^webhook (wh-\S+) sends env\.ready, env\.failed, env\.deleted to /.exec(added.out)![1]!;
    expect(added.out).toMatch(/\nsecret whsec_\S+\nThis secret is shown once\. Your receiver checks X-Hangar-Signature with it\.\nnext: hangar webhook test wh-\S+\n$/);

    const listed = await cli(["webhook", "list"], as(TOKENS.alice));
    expect(listed.out).toMatch(new RegExp(`^ID\\s+OWNER\\s+URL\\s+EVENTS\\s+LAST DELIVERY\\n${id}\\s+alice\\s+${url.replace(/[.]/g, "\\.")}\\s+env\\.ready,env\\.failed,env\\.deleted\\s+-\\n$`));
    expect(listed.out).not.toContain("whsec_");

    const tested = await cli(["webhook", "test", id], as(TOKENS.alice));
    expect([tested.code, tested.out]).toEqual([0, expect.stringMatching(/^delivery  whd-\S+\nresult    delivered 204\ntook      \d+ ms\n$/)]);
    expect((await cli(["webhook", "list"], as(TOKENS.alice))).out).toMatch(/delivered 204, \d+s ago\n$/);

    status = 503;
    const failed = await cli(["webhook", "test", id], as(TOKENS.alice));
    expect([failed.code, failed.out]).toEqual([1, expect.stringMatching(/\nresult    failed: answered 503\n.*next: check the receiver, then hangar webhook test wh-/s)]);
    const tests = await cli(["webhook", "deliveries", id], as(TOKENS.alice));
    // A failed test is not sent again: a new test is.
    expect(tests.out).toMatch(/^DELIVERY\s+EVENT\s+ATTEMPTS\s+RESULT\s+WHEN\nwhd-\S+\s+webhook\.test\s+1\s+failed: answered 503\s+\d+s ago\nwhd-\S+\s+webhook\.test\s+1\s+delivered 204\s+\d+s ago\nnext: hangar webhook test wh-\S+\n$/);
    // An event the receiver failed waits for its next attempt; it is the one to send again.
    await t.broker.webhooks.emit("alice", "env.ready", { environment: { envId: "env-cli" } });
    await t.broker.webhooks.deliverDue(100);
    const log = await cli(["webhook", "deliveries", id], as(TOKENS.alice));
    expect(log.out).toMatch(/^DELIVERY\s+EVENT\s+ATTEMPTS\s+RESULT\s+WHEN\nwhd-\S+\s+env\.ready\s+1\s+retrying: answered 503\s+\d+s ago\n.*next: hangar webhook redeliver wh-\S+ whd-\S+\n$/s);
    const stuck = /next: hangar webhook redeliver \S+ (whd-\S+)/.exec(log.out)![1]!;
    status = 200;
    expect(await cli(["webhook", "redeliver", id, stuck], as(TOKENS.alice))).toMatchObject({ code: 0, out: `${stuck} delivered 200\n` });

    const rotated = await cli(["webhook", "rotate", id], as(TOKENS.alice));
    expect(rotated.out).toMatch(/^secret whsec_\S+\nThis secret is shown once\. Deliveries are signed with it from now on\.\n$/);
    expect(JSON.parse((await cli(["webhook", "list", "--json"], as(TOKENS.alice))).out).items).toMatchObject([{ id, description: "ops", enabled: true }]);

    // Someone else cannot see it, test it or remove it.
    expect(await cli(["webhook", "test", id], as(TOKENS.bob))).toMatchObject({ code: 3, err: `error not_found: no webhook ${id}\n` });
    expect(await cli(["webhook", "remove", id], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("pass --yes when there is no terminal") });
    expect(JSON.parse((await cli(["webhook", "remove", id, "--yes", "--json"], as(TOKENS.alice))).out)).toEqual({ id, removed: true });
    expect((await cli(["webhook", "list"], as(TOKENS.alice))).err).toBe("you have no webhooks\nnext: hangar webhook add <url> --events env.ready,env.failed\n");
  });

  it("refuses unknown events and a missing --events before calling the broker, and says why the broker refuses a URL", async () => {
    expect(await cli(["webhook", "add", url, "--events", "env.ready,env.exploded"], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("error usage: env.exploded is not an event; the events are env.ready, ") });
    expect(await cli(["webhook", "add", url], as(TOKENS.alice))).toMatchObject({ code: 2, err: expect.stringContaining("missing --events") });
    const refused = await cli(["webhook", "add", "ftp://example.test/x", "--events", "env.ready"], as(TOKENS.alice));
    expect([refused.code, refused.err]).toEqual([1, expect.stringMatching(/^error invalid_spec: .*http or https/)]);
  });

  it("prints only JSON with --json, for every verb", async () => {
    status = 204;
    const run = async (...argv: string[]) => {
      const result = await cli([...argv, "--json"], as(TOKENS.alice));
      expect(result.code, `${argv.join(" ")}: ${result.err}`).toBe(0);
      return JSON.parse(result.out);
    };
    const hook = await run("webhook", "add", url, "--events", "env.ready");
    expect([hook.id, hook.secret, hook.events]).toEqual([expect.stringMatching(/^wh-/), expect.stringMatching(/^whsec_/), ["env.ready"]]);
    expect(await run("webhook", "list")).toMatchObject({ items: [{ id: hook.id }] });
    const delivery = await run("webhook", "test", hook.id);
    expect(delivery).toMatchObject({ state: "delivered", statusCode: 204 });
    expect(await run("webhook", "deliveries", hook.id)).toMatchObject({ items: [{ id: delivery.id }] });
    status = 500;
    const failed = (await cli(["webhook", "test", hook.id, "--json"], as(TOKENS.alice)));
    expect([failed.code, JSON.parse(failed.out).state]).toEqual([1, "failed"]);
    await t.broker.webhooks.emit("alice", "env.ready", { environment: { envId: "env-cli-json" } });
    await t.broker.webhooks.deliverDue(100);
    const waiting = (await run("webhook", "deliveries", hook.id)).items.find((each: { type: string }) => each.type === "env.ready");
    status = 204;
    expect(await run("webhook", "redeliver", hook.id, waiting.id)).toMatchObject({ state: "delivered" });
    expect((await run("webhook", "rotate", hook.id)).secret).not.toBe(hook.secret);
    expect(await run("webhook", "remove", hook.id, "--yes")).toEqual({ id: hook.id, removed: true });
  });

  it("fits its help in 80 columns", async () => {
    for (const command of ["add", "list", "test", "deliveries", "redeliver", "rotate", "remove"]) {
      const help = await cli(["webhook", command, "--help"], as(TOKENS.alice));
      expect(help.code, command).toBe(0);
      for (const line of help.out.split("\n")) expect(line.length, `${command}: ${line}`).toBeLessThanOrEqual(80);
    }
  });
});
