import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type StorageUsage } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { startFakeIdp } from "../fake-idp.ts";
import { startBroker } from "../server.ts";
import { api, removeContainers, startPostgresContainer, tempDir, testConfig, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { postgresDb } from "./db.ts";
import { brokerMetrics } from "./metrics.ts";
import { MIGRATIONS } from "./migrations.ts";
import { secretBox } from "./secretbox.ts";
import { filesystemStore } from "./snapshot-store.ts";
import { Store } from "./store.ts";

const NAME = `islet-test-broker-pg-${process.pid}`;
const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const dockerOk = docker("info").status === 0;
if (!dockerOk) console.warn("postgres.test.ts: Docker is unavailable, skipping the real Postgres test (the rest of the suite uses PGlite)");

let url = "";

describe.skipIf(!dockerOk)("against a real Postgres server", () => {
  beforeAll(async () => {
    url = await startPostgresContainer(NAME);
  }, 120_000);

  afterAll(() => {
    removeContainers(NAME);
  });

  it("removes a test container with its anonymous volumes, so test runs fill no disk", () => {
    // The Postgres image declares a volume: a container made from it has one, even before it starts.
    const name = `${NAME}-volume`;
    expect(docker("create", "--name", name, "mirror.gcr.io/library/postgres:16").status).toBe(0);
    const volumes = docker("inspect", "-f", "{{range .Mounts}}{{.Name}} {{end}}", name).stdout.trim().split(" ").filter(Boolean);
    expect(volumes).toHaveLength(1);
    removeContainers(name);
    expect(docker("volume", "inspect", volumes[0]!).status).not.toBe(0);
  });

  it("migrates once from concurrent replicas, refuses a wrong key, and runs the broker", async () => {
    const key = randomBytes(32);
    const replicas = [postgresDb(url), postgresDb(url), postgresDb(url)];
    const stores = await Promise.all(replicas.map((db) => Store.open(db, secretBox(key))));
    const { rows } = await replicas[0]!.query<{ version: number }>("select version from schema_migrations order by version");
    expect(rows.map((r) => r.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    await stores[0]!.setCredential("alice", "gitlab", "glpat-1");
    expect(await stores[1]!.getCredential("alice", "gitlab")).toBe("glpat-1");
    const raw = await replicas[0]!.query<{ value: string }>("select value from credentials");
    expect(raw.rows[0]!.value).not.toContain("glpat");
    const keys = await Promise.all(stores.map((s) => s.signingKey(async () => JSON.stringify({ kid: randomBytes(4).toString("hex") }))));
    expect(new Set(keys).size).toBe(1);
    // The provider kinds' key (an AWS ExternalId's): one for every replica, random, kept encrypted.
    const kindKeys = await Promise.all(stores.map((s) => s.stableSecret("provider_kinds_key")));
    expect(new Set(kindKeys.map((k) => k.toString("hex"))).size).toBe(1);
    expect(kindKeys[0]!).toHaveLength(32);
    const stored = await replicas[0]!.query<{ value: string }>("select value from meta where key = 'provider_kinds_key'");
    expect(stored.rows[0]!.value).not.toContain(kindKeys[0]!.toString("base64"));
    await replicas[0]!.query("delete from signing_keys");
    await Promise.all(stores.map((s) => s.close()));
    await expect(Store.open(postgresDb(url, { max: 1 }), secretBox(randomBytes(32)))).rejects.toThrow(/encryption key does not match/);

    const config = testConfig(tempDir(), { database: { url }, encryptionKey: key.toString("base64") });
    // One provider behind both replicas, as a real backend would be.
    const options = { providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, policy: testPolicy(), templates: testTemplates(), reaper: false };
    const [one, two] = [await startBroker(config, options), await startBroker(config, options)];
    try {
      const { body: env, status } = await api(one.url, TOKENS.alice)<Environment>("POST", "/v1/environments", { requestId: "pg-1", labels: { a: "b" } });
      expect(status).toBe(202);
      const seen = await api(two.url, TOKENS.alice)<{ items: Environment[] }>("GET", "/v1/environments");
      expect(seen.body.items.map((e) => e.envId)).toContain(env.envId);
      expect((await one.broker.store.getEnv(env.envId))!.labels).toEqual({ a: "b" });
      expect(one.broker.signer.jwks).toEqual(two.broker.signer.jwks);
    } finally {
      await one.close();
      await two.close();
    }
  });

  it("never makes two identities signing in at once with the same preferred id one user", async () => {
    const idp = await startFakeIdp({ clientId: "c", clientSecret: "s", cliClientId: "islet-cli", person: { sub: "x" } });
    // A database of its own, so the broker starts from nothing.
    const admin = postgresDb(url, { max: 1 });
    await admin.query("create database identity_race");
    await admin.close();
    const db = postgresDb(url.replace(/\/islet$/, "/identity_race"), { max: 10 });
    const broker = await startBroker(testConfig(tempDir(), { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [{ kind: "oidc", id: "idp", label: "IdP", issuer: idp.issuer, clientId: "c", clientSecret: "s", cliClientId: "islet-cli" }] } }), {
      db,
      providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) },
      policy: testPolicy(),
      templates: testTemplates(),
      reaper: false,
    });
    try {
      for (let i = 0; i < 20; i++) {
        const tokens = await Promise.all(["a", "b", "c"].map((who) => idp.idToken({ sub: `${who}-${i}`, preferred_username: `zed${i}` })));
        const ids = await Promise.all(tokens.map(async (token) => (await api(broker.url, token)<{ id: string }>("GET", "/v1/me")).body.id));
        expect(new Set(ids).size, `round ${i}: ${JSON.stringify(ids)}`).toBe(3);
      }
    } finally {
      await broker.close();
      await idp.close();
    }
  }, 120_000);

  it("holds at most two probe backends, each for at most the statement timeout, while a table is locked", async () => {
    const db = postgresDb(url);
    const locker = postgresDb(url, { max: 1 });
    await db.query("create table if not exists probe_lock (n int)");
    let release: () => void = () => {};
    const held = locker.transaction(async (tx) => {
      await tx.query("lock table probe_lock in access exclusive mode");
      await new Promise<void>((resolve) => (release = resolve));
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const backends = async () =>
      Number((await db.query<{ n: string }>("select count(*) as n from pg_stat_activity where query like '/* islet probe */%' and state <> 'idle'")).rows[0]!.n);
    try {
      let most = 0;
      for (let i = 0; i < 25; i++) {
        await db.probe!("select count(*) from probe_lock", 100).catch(() => undefined);
        most = Math.max(most, await backends());
      }
      expect(most).toBeLessThanOrEqual(2);
      // The server ends what is left within its statement and lock timeouts.
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(await backends()).toBe(0);
      // And the API's pool was never taken.
      expect((await db.query<{ one: number }>("select 1 as one")).rows[0]!.one).toBe(1);
    } finally {
      release();
      await held;
      await Promise.all([db.close(), locker.close()]);
    }
  }, 30_000);

  it("keeps a connection for readiness while gauge refreshes wait on locked tables", async () => {
    const db = postgresDb(url);
    const locker = postgresDb(url, { max: 1 });
    await Store.open(db, secretBox(randomBytes(32))).catch(() => undefined);
    let release: () => void = () => {};
    const held = locker.transaction(async (tx) => {
      await tx.query("lock table environments, zones in access exclusive mode");
      await new Promise<void>((resolve) => (release = resolve));
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const metrics = brokerMetrics({ db, env: {} });
    let refreshing = true;
    const refreshes = (async () => {
      while (refreshing) await metrics.refresh().catch(() => undefined);
    })();
    try {
      const results: boolean[] = [];
      for (let i = 0; i < 20; i++) {
        results.push(await db.probe!("select 1", 1000).then(() => true, () => false));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(results.filter((ok) => !ok)).toEqual([]);
    } finally {
      refreshing = false;
      release();
      await held;
      await refreshes;
      await metrics.metrics.shutdown();
      await Promise.all([db.close(), locker.close()]);
    }
  }, 30_000);

  it("pages revocations without losing one that commits after a later id, from two brokers inserting at once (round 3, S2c)", async () => {
    const admin = postgresDb(url, { max: 1 });
    await admin.query("create database revocation_paging");
    await admin.close();
    const box = secretBox(randomBytes(32));
    const dbUrl = url.replace(/\/islet$/, "/revocation_paging");
    const a = await Store.open(postgresDb(dbUrl, { max: 2 }), box);
    const b = await Store.open(postgresDb(dbUrl, { max: 2 }), box);
    const reader = await Store.open(postgresDb(dbUrl, { max: 2 }), box);
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      // A gateway's reading, as gateway.ts does it: page after page while full.
      let cursor = (await reader.revocationsAfter(undefined, undefined, 1000)).cursor;
      const seen = new Set<string>();
      const read = async () => {
        for (let pages = 0; pages < 1000; pages++) {
          const page = await reader.revocationsAfter(cursor, undefined, 1000);
          for (const item of page.items) seen.add(`${item.envId} ${item.user}`);
          const moved = page.cursor !== cursor;
          cursor = page.cursor;
          if (page.items.length < 1000 || !moved) break;
        }
      };

      // Broker A's insert has its id and has not committed; broker B's, made after it, would commit first.
      let commit: () => void = () => {};
      const inFlight = a.db.transaction(async (tx) => {
        await tx.query("insert into revocations (env_id, user_id, scope) values ('env-a', 'early', 'all')");
        await new Promise<void>((resolve) => (commit = resolve));
      });
      await sleep(200);
      const later = b.addRevocations([{ envId: "env-b", user: "late", scope: "all" }]);
      await sleep(300);
      await read();
      commit();
      await inFlight;
      await later;
      await read();
      expect([...seen].sort()).toEqual(["env-a early", "env-b late"]);

      // Both through addRevocations: a big one (an org share removed) and a small one meanwhile, read all along.
      for (let round = 0; round < 3; round++) {
        seen.clear();
        let polling = true;
        const poller = (async () => {
          while (polling) {
            await read();
            await sleep(5);
          }
        })();
        const big = a.addRevocations(Array.from({ length: 30_000 }, (_, i) => ({ envId: `env-big-${round}`, user: `u-${i}`, scope: "all" as const })));
        await sleep(20 + round * 30);
        await b.addRevocations([{ envId: `env-small-${round}`, user: "bob", scope: "all" }]);
        await big;
        polling = false;
        await poller;
        await read();
        expect(seen.size).toBe(30_001);
      }
    } finally {
      await Promise.all([a.close(), b.close(), reader.close()]);
    }
  }, 60_000);

  it("two brokers on one database save against one owner's hosted quota one at a time (review 6a N8)", async () => {
    const admin = postgresDb(url, { max: 1 });
    await admin.query("create database hosted_quota");
    await admin.close();
    const dir = tempDir();
    const config = testConfig(dir, { mode: "cloud", agents: { custody: "broker" }, database: { url: url.replace(/\/islet$/, "/hosted_quota") }, encryptionKey: randomBytes(32).toString("base64") });
    const tokens = new Map<string, string>();
    const memory = memoryProvider({ readyAfterMs: 0 });
    const provider = inProcessClient({
      ...memory,
      async create(request) {
        const out = await memory.create(request);
        if (request.islet) tokens.set(out.envId, request.islet.token);
        return out;
      },
    });
    // Each copy takes a while, so the two saves overlap unless something makes them take turns.
    const disk = filesystemStore(`${dir}/hosted`);
    const puts = { count: 0, inFlight: 0, most: 0 };
    const hosted = {
      ...disk,
      kind: "hosted",
      async put(key: string, body: Buffer) {
        puts.count++;
        puts.most = Math.max(puts.most, ++puts.inFlight);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await disk.put(key, body).finally(() => puts.inFlight--);
      },
    };
    const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } });
    const options = { providers: { local: provider }, policy, templates: testTemplates(), reaper: false, eventPollMs: 20, hostedStore: hosted, hostedLimit: async () => 220 };
    const [one, two] = [await startBroker(config, options), await startBroker(config, options)];
    try {
      const alice = [api(one.url, TOKENS.alice), api(two.url, TOKENS.alice)] as const;
      // Two environments of one owner (saves of one environment already take turns, under its own lock).
      for (const name of ["app", "web"]) {
        const env = (await alice[0]<Environment>("POST", "/v1/environments", { name })).body;
        for (let i = 0; i < 200 && !tokens.has(env.envId); i++) await new Promise((resolve) => setTimeout(resolve, 10));
        const put = await fetch(`${one.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${tokens.get(env.envId)}` }, body: "x".repeat(70) });
        expect(put.status).toBe(201);
        expect((await alice[0]("POST", `/v1/environments/${name}:pause`, {})).status).toBe(202);
        for (let i = 0; i < 200 && (await alice[0]<Environment>("GET", `/v1/environments/${name}`)).body.state !== "paused"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const uploads = puts.count;
      // Each copy of 70 bytes fits alone (140 + 70 of 220); together they would not. One broker each.
      const saves = await Promise.all([alice[0]("POST", "/v1/environments/app/snapshots", { name: "save" }), alice[1]("POST", "/v1/environments/web/snapshots", { name: "save" })]);
      expect(saves.map((s) => s.status).sort()).toEqual([201, 429]);
      // One at a time: the second saw the first's 70 bytes and was refused before it copied anything.
      expect([puts.count - uploads, puts.most]).toEqual([1, 1]);
      const quota = (await alice[1]<StorageUsage>("GET", "/v1/storage")).body.quotas.find((q) => q.owner === "alice")!;
      expect(quota.usedBytes).toBe(210);
    } finally {
      await one.close();
      await two.close();
    }
  }, 60_000);

  it("twenty owners saving at once, on two brokers, all finish, and the API answers meanwhile (review 6a r3 B1)", async () => {
    const admin = postgresDb(url, { max: 1 });
    await admin.query("create database many_saves");
    await admin.close();
    const dir = tempDir();
    const users = Array.from({ length: 20 }, (_, i) => `saver${String(i).padStart(2, "0")}`);
    const token = (user: string) => `token-${user}-0123456789abcdef`;
    const config = testConfig(dir, {
      mode: "cloud",
      agents: { custody: "broker" },
      database: { url: url.replace(/\/islet$/, "/many_saves") },
      encryptionKey: randomBytes(32).toString("base64"),
      auth: { tokens: Object.fromEntries(users.map((user) => [token(user), { user }])) },
    });
    const tokens = new Map<string, string>();
    const memory = memoryProvider({ readyAfterMs: 0 });
    const provider = inProcessClient({
      ...memory,
      async create(request) {
        const out = await memory.create(request);
        if (request.islet) tokens.set(out.envId, request.islet.token);
        return out;
      },
    });
    // A copy takes a while, so every save is in flight at once.
    const disk = filesystemStore(`${dir}/hosted`);
    const hosted = { ...disk, kind: "hosted", put: async (key: string, body: Buffer) => (await new Promise((resolve) => setTimeout(resolve, 200)), disk.put(key, body)) };
    const policy = Policy.parse({ ...testPolicy({ running: 10, total: 40 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } });
    const options = { providers: { local: provider }, policy, templates: testTemplates(), reaper: false, eventPollMs: 1000, hostedStore: hosted, hostedLimit: async () => 1_000_000 };
    const brokers = [await startBroker(config, options), await startBroker(config, options)];
    try {
      const as = (i: number) => api(brokers[i % 2]!.url, token(users[i]!));
      for (const [i, user] of users.entries()) {
        await as(i)("GET", "/v1/me");
        const env = (await as(i)<Environment>("POST", "/v1/environments", { name: "app" })).body;
        for (let k = 0; k < 200 && !tokens.has(env.envId); k++) await new Promise((resolve) => setTimeout(resolve, 10));
        const put = await fetch(`${brokers[0]!.url}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${tokens.get(env.envId)}` }, body: `state of ${user}` });
        expect(put.status).toBe(201);
        expect((await as(i)("POST", "/v1/environments/app:pause", {})).status).toBe(202);
        for (let k = 0; k < 200 && (await as(i)<Environment>("GET", "/v1/environments/app")).body.state !== "paused"; k++) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const late = <T,>(work: Promise<T>, ms: number) => Promise.race([work, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), ms))]);
      const saves = users.map((_, i) => as(i)("POST", "/v1/environments/app/snapshots", { name: "save" }).then((r) => r.status, () => "cut off"));
      // Meanwhile, on each broker, a request that needs the database answers.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await Promise.all(brokers.map((_, i) => late(as(i)("GET", "/v1/environments").then((r) => r.status), 10_000)))).toEqual([200, 200]);
      expect(await late(Promise.all(saves), 30_000)).toEqual(users.map(() => 201));
    } finally {
      // Bounded: a broker whose pool is stuck would never finish closing.
      await Promise.race([Promise.all(brokers.map((broker) => broker.close())), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    }
  }, 120_000);
});
