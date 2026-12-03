import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { silentLogger } from "@hangar/telemetry";
import { principal, removeContainers, startPostgresContainer } from "../testkit.ts";
import { postgresDb } from "./db.ts";
import { secretBox } from "./secretbox.ts";
import { Store } from "./store.ts";
import { Webhooks } from "./webhooks.ts";

/**
 * Webhooks on a real Postgres with three brokers (review round 2): the per-owner cap and the one-URL rule hold for
 * creates racing across them, and a webhook's deliveries go one at a time, in order, whichever broker sends them.
 */

const NAME = `${process.env.HANGAR_TEST_PREFIX ?? "hangar-test"}-webhooks-pg-${process.pid}`;
const dockerOk = spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
if (!dockerOk) console.warn("webhooks.postgres.test.ts: Docker is unavailable, skipping the real Postgres webhook tests (webhooks-delivery.test.ts runs on PGlite)");

const stores: Store[] = [];
const orgs = { memberships: async () => new Map() } as never;
const audited = (async (_user: string, _action: string, run: () => unknown) => run()) as never;
const brokers = () => stores.map((store) => new Webhooks({ store, audited, orgs, now: Date.now, logger: silentLogger, allowPrivate: ["127.0.0.1/32"], timeoutMs: 2000, maxPerOwner: 25 }));
const codes = (results: PromiseSettledResult<unknown>[]) => results.map((result) => (result.status === "fulfilled" ? "201" : ((result.reason as { code?: string }).code ?? String(result.reason))));

describe.skipIf(!dockerOk)("webhooks with three brokers on one Postgres", () => {
  beforeAll(async () => {
    const url = await startPostgresContainer(NAME);
    const key = randomBytes(32);
    for (let n = 0; n < 3; n++) stores.push(await Store.open(postgresDb(url), secretBox(key)));
  }, 120_000);

  afterAll(async () => {
    await Promise.all(stores.map((store) => store.close()));
    removeContainers(NAME);
  });

  it("store at most maxPerOwner webhooks of 40 creates racing across them (round 2, 1)", async () => {
    const hooks = brokers();
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, n) => hooks[n % 3]!.create(principal("pg-alice"), { url: `https://hooks.example.test/cap?n=${n}`, events: ["env.ready"] })));
    expect(await stores[0]!.webhooksOf(["pg-alice"])).toHaveLength(25);
    expect(codes(results).filter((code) => code === "201")).toHaveLength(25);
    expect(codes(results).filter((code) => code === "quota_exceeded")).toHaveLength(15);
    // Many more on one broker, its pool's connections racing: still 25.
    const one = hooks[0]!;
    await Promise.allSettled(Array.from({ length: 100 }, (_, n) => one.create(principal("pg-dave"), { url: `https://hooks.example.test/cap-one?n=${n}`, events: ["env.ready"] })));
    expect(await stores[0]!.webhooksOf(["pg-dave"])).toHaveLength(25);
  }, 60_000);

  it("store one webhook of a URL created at once on every broker, however it is spelled (round 2, 1)", async () => {
    const hooks = brokers();
    const spellings = ["https://hooks.example.test/one", "HTTPS://hooks.example.test/one", "https://hooks.example.test/one?", "https://hooks.example.test//one", "https://hooks.example.test/./one", "https://Hooks.Example.Test:443/one"];
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, n) => hooks[n % 3]!.create(principal("pg-bob"), { url: spellings[n % spellings.length]!, events: ["env.ready"] })));
    expect(await stores[0]!.webhooksOf(["pg-bob"])).toHaveLength(1);
    expect(codes(results).sort()).toEqual(["201", ...Array<string>(11).fill("conflict")]);
  }, 60_000);

  it("send a webhook's deliveries one at a time and in order, whichever broker takes them (round 2, ordering)", async () => {
    let posts = 0;
    const open = new Map<string, number>();
    const order = new Map<string, number[]>();
    let most = 0;
    const server = createServer((req, res) => {
      posts++;
      const hook = String(req.headers["x-hangar-webhook"]);
      open.set(hook, (open.get(hook) ?? 0) + 1);
      most = Math.max(most, open.get(hook)!);
      order.set(hook, [...(order.get(hook) ?? []), Number(/-(\d+)$/.exec(String(req.headers["x-hangar-delivery"]))?.[1])]);
      req.resume();
      setTimeout(() => (open.set(hook, open.get(hook)! - 1), res.writeHead(200).end()), 20);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
      const hooks = brokers();
      const ids: string[] = [];
      for (let n = 0; n < 5; n++) ids.push((await hooks[0]!.create(principal("pg-carol"), { url: `${base}?n=${n}`, events: ["env.ready"] })).id);
      const at = new Date(Date.now() - 1000).toISOString();
      for (let n = 0; n < 60; n++) await stores[0]!.insertDeliveries([{ id: `whd-pg-${n}`, webhookId: ids[n % 5]!, eventId: `evt-pg-${n}`, type: "env.ready", payload: "{}" }], at);
      for (let round = 0; round < 20 && posts < 60; round++) await Promise.all([...hooks, ...hooks].map((each) => each.deliverDue(25)));
      expect(posts).toBe(60);
      expect(most).toBe(1);
      for (const sent of order.values()) expect(sent).toEqual([...sent].sort((a, b) => a - b));
      const { rows } = await stores[0]!.db.query<{ state: string; n: number }>("select state, count(*)::int as n from webhook_deliveries where id like 'whd-pg-%' group by state");
      expect(rows).toEqual([{ state: "delivered", n: 60 }]);
    } finally {
      await new Promise((done) => server.close(done));
    }
  }, 60_000);
});
