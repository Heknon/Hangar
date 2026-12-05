import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Policy, type AgentEnrollment, type Environment, type Snapshot, type StorageUsage, type StoreTestResult, type StoreView } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, sandboxKind, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { enroll, startAgent } from "../agent/agent.ts";
import { AgentPolicy } from "../agent/config.ts";
import { AgentState } from "../agent/state.ts";
import { silentLogger } from "@islet/telemetry";
import { filesystemStore, s3Store } from "./snapshot-store.ts";
import { scrubText, withContext } from "@islet/telemetry";

/**
 * Snapshot store routing (next.md section 9, "Snapshot stores") and storage usage (section 6): a provider's bucket,
 * then the owner's, then the hosted store in cloud mode, then the broker's own; each row records where it went.
 * Buckets are tested against a real S3-compatible server (MinIO, in Docker).
 */

const CAROL = "carol-token-0123456789a";
type Items<T> = { items: T[] };

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const dockerOk = docker("info").status === 0;
if (!dockerOk) console.warn("stores.test.ts: Docker is unavailable, skipping the MinIO bucket tests");
const MINIO = `${process.env.ISLET_TEST_PREFIX ?? "islet-test"}-minio-${process.pid}`;
const MINIO_IMAGE = "mirror.gcr.io/bitnamilegacy/minio:2024.11.7";
const KEY = "islet-minio-key";
const SECRET = "minio-secret-0123456789-abcdef";
/** A MinIO test can take a while on a loaded machine (each bucket call is a real request). */
const MINIO_MS = 60_000;
let endpoint = "";
/** Runs MinIO's own client in its container (users and their keys). */
const mc = (...args: string[]) => {
  const out = docker("exec", MINIO, "mc", ...args);
  if (out.status !== 0) throw new Error(`mc ${args.join(" ")}: ${out.stderr || out.stdout}`);
  return out.stdout;
};
/** A MinIO user that may read and write every bucket: keys that work until removeUser. */
const addUser = (key: string, secret: string) => {
  mc("admin", "user", "add", "local", key, secret);
  mc("admin", "policy", "attach", "local", "readwrite", "--user", key);
};
const removeUser = (key: string) => void mc("admin", "user", "remove", "local", key);

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(options: { cloud?: boolean; limit?: number; allowPrivate?: string[]; bucket?: boolean } = {}) {
  const dataDir = tempDir();
  /** Each environment's credential, from its create. */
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
  const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } });
  const config = testConfig(dataDir, {
    ...(options.cloud ? { mode: "cloud", agents: { custody: "broker" } } : {}),
    userProviders: { enabled: true },
    snapshots: { stores: { allowPrivate: options.allowPrivate ?? [] } },
    auth: { tokens: { [TOKENS.alice]: { user: "alice" }, [TOKENS.bob]: { user: "bob" }, [CAROL]: { user: "carol" }, [TOKENS.root]: { user: "root", admin: true } } },
  });
  const hosted = { ...filesystemStore(`${dataDir}/hosted`), kind: "hosted" };
  const broker = await startBroker(config, {
    db: testDb(),
    providers: { local: provider },
    policy,
    templates: testTemplates(),
    reaper: false,
    eventPollMs: 20,
    hostedStore: hosted,
    hostedLimit: async () => options.limit ?? 1_000_000,
    providerKinds: [
      sandboxKind(
        options.bucket
          ? {
              onCreate: (envId, token) => void (token && tokens.set(envId, token)),
              // Each region of the provider keeps its snapshots under a prefix of its own.
              bucket: (settings) => ({ endpoint, region: "us-east-1", bucket: "provider-snaps", prefix: `envs/${String(settings.region)}/`, forcePathStyle: true, credentials: () => ({ accessKeyId: KEY, secretAccessKey: SECRET }) }),
            }
          : {},
      ),
    ],
  });
  running.push(broker);
  const [alice, bob, carol] = [api(broker.url, TOKENS.alice), api(broker.url, TOKENS.bob), api(broker.url, CAROL)];
  for (const as of [alice, bob, carol]) await as("GET", "/v1/me");
  /** Each environment's credential, from its create. */
  const token = async (envId: string) => {
    // The provider is asked to create it just after the create is answered.
    for (let i = 0; i < 200; i++) {
      const found = tokens.get(envId);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`${envId} was never created`);
  };
  const uploadRaw = async (envId: string, body: string, reason = "periodic") => fetch(`${broker.url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${await token(envId)}` }, body });
  const upload = async (envId: string, body: string, reason = "periodic") => {
    const response = await uploadRaw(envId, body, reason);
    expect(response.status).toBe(201);
    return (await response.json()) as Snapshot;
  };
  const restore = async (envId: string) => (await fetch(`${broker.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${await token(envId)}` } })).text();
  return { ...broker, dataDir, alice, bob, carol, upload, uploadRaw, restore, hosted };
}

const bucketInput = (extra: Record<string, unknown> = {}) => ({ name: "mine", endpoint, bucket: "alice-snaps", prefix: "islet/", accessKeyId: KEY, secretAccessKey: SECRET, ...extra });
/** Reads an object straight from MinIO, past the broker. */
const object = (bucket: string, key: string) => s3Store({ endpoint, region: "us-east-1", bucket, prefix: "", forcePathStyle: true, credentials: () => ({ accessKeyId: KEY, secretAccessKey: SECRET }) }).get(key);

describe.skipIf(!dockerOk)("buckets of your own, on a real S3-compatible server", () => {
  beforeAll(async () => {
    docker("rm", "-fv", MINIO);
    const run = docker("run", "-d", "--name", MINIO, "-p", "127.0.0.1::9000", "-e", `MINIO_ROOT_USER=${KEY}`, "-e", `MINIO_ROOT_PASSWORD=${SECRET}`, "-e", "MINIO_DEFAULT_BUCKETS=alice-snaps,acme-snaps,provider-snaps", MINIO_IMAGE);
    if (run.status !== 0) throw new Error(`could not start MinIO: ${run.stderr}`);
    endpoint = `http://${docker("port", MINIO, "9000").stdout.trim().split("\n")[0]}`;
    // Its default buckets are made a little after it first answers: ready once each takes an object.
    const store = (bucket: string) => s3Store({ endpoint, region: "us-east-1", bucket, prefix: "", forcePathStyle: true, credentials: () => ({ accessKeyId: KEY, secretAccessKey: SECRET }) });
    // Its image starts MinIO, makes the buckets, stops it and starts it again: wait for the second start.
    for (let i = 0; i < 120 && !/MinIO setup finished/.test((({ stdout, stderr }) => stdout + stderr)(docker("logs", MINIO))); i++) await new Promise((resolve) => setTimeout(resolve, 500));
    for (let i = 0; i < 120; i++) {
      const puts = await Promise.all(["alice-snaps", "acme-snaps", "provider-snaps"].map((bucket) => store(bucket).put(".ready", Buffer.from("ok")).then(() => true, () => false)));
      if (puts.every(Boolean)) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`MinIO did not start: ${docker("logs", MINIO).stderr}`);
  }, 90_000);
  // Its image restarts the server once its default buckets are made: tried until it answers.
  beforeAll(async () => {
    for (let i = 0; ; i++) {
      try {
        return void mc("alias", "set", "local", "http://127.0.0.1:9000", KEY, SECRET);
      } catch (error) {
        if (i >= 60) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }, 60_000);
  afterAll(() => void docker("rm", "-fv", MINIO));

  it("tests a bucket step by step, refuses a private address unless allowed, and never says where it is", async () => {
    const closed = await setup();
    const refused = (await closed.alice<StoreTestResult>("POST", "/v1/stores:test", bucketInput())).body;
    expect(refused.ok).toBe(false);
    expect(refused.checks[0]!.message).toBe("the snapshot store could not be reached (PUT): refused, not a public address, and not one broker.yaml allows");
    expect(refused.checks.slice(1).map((c) => c.message)).toEqual(["skipped: an earlier step failed", "skipped: an earlier step failed"]);
    expect((await closed.alice("POST", "/v1/stores", bucketInput())).body.error).toMatchObject({ code: "invalid_spec", path: "bucket" });

    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    const ok = (await t.alice<StoreTestResult>("POST", "/v1/stores:test", bucketInput())).body;
    expect(ok).toMatchObject({ ok: true, checks: [{ name: "write", ok: true }, { name: "read", ok: true }, { name: "delete", ok: true }] });
    const wrong = (await t.alice<StoreTestResult>("POST", "/v1/stores:test", bucketInput({ secretAccessKey: "not-the-secret" }))).body;
    expect(wrong.checks[0]).toEqual({ name: "write", ok: false, message: "the snapshot store's PUT failed: 403 SignatureDoesNotMatch" });
    const missing = (await t.alice<StoreTestResult>("POST", "/v1/stores:test", bucketInput({ bucket: "no-such-bucket" }))).body;
    expect(missing.checks[0]!.message).toBe("the snapshot store's PUT failed: 404 NoSuchBucket");
    for (const result of [refused, wrong, missing]) {
      const text = JSON.stringify(result);
      for (const secret of [endpoint, new URL(endpoint).port, "alice-snaps", "no-such-bucket", SECRET, "not-the-secret"]) expect(text).not.toContain(secret);
    }
    // Neither an address with credentials nor one with a query is an endpoint.
    expect((await t.alice("POST", "/v1/stores:test", bucketInput({ endpoint: `http://u:p@${new URL(endpoint).host}` }))).status).toBe(400);
    // Nor does a prefix climb out of the bucket's path (`../acme-snaps/` would put them in another bucket).
    for (const prefix of ["../acme-snaps/", "a/../", "./"]) {
      const climbing = await t.alice("POST", "/v1/stores", bucketInput({ prefix }));
      expect([climbing.status, climbing.body.error?.path]).toEqual([400, "prefix"]);
    }
  }, MINIO_MS);

  it("routes an owner's snapshots to their bucket, reads and deletes them there, and keeps keys write-only", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    const created = await t.alice<StoreView>("POST", "/v1/stores", bucketInput());
    expect(created.status).toBe(201);
    expect(created.body.ref).toMatch(/^bucket:st-[A-Za-z0-9]{12}$/);
    expect(created.body.ref).toBe(`bucket:${created.body.id}`);
    expect(created.body).toMatchObject({ name: "mine", owner: "alice", bucket: "alice-snaps", prefix: "islet/", snapshots: 0 });
    expect(JSON.stringify(created.body)).not.toContain(SECRET);
    const raw = await t.broker.store.db.query<{ credentials: string }>("select credentials from snapshot_stores");
    expect(raw.rows[0]!.credentials).not.toContain(SECRET);
    // One per owner: where snapshots go is never a guess.
    expect((await t.alice("POST", "/v1/stores", bucketInput({ name: "other" }))).body.error?.code).toBe("conflict");

    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    const snapshot = await t.upload(env.envId, "state of app");
    expect(snapshot.store).toBe(created.body.ref);
    const row = (await t.broker.store.getSnapshot(snapshot.id))!;
    // In the bucket, under its prefix; not in the broker's own store.
    expect((await object("alice-snaps", `islet/${row.key}`))?.toString()).toBe("state of app");
    expect(await (await t.broker.stores.open(undefined))!.get(row.key)).toBeUndefined();

    // Bob has no bucket: his go to the broker's store, as before.
    const bobs = (await t.bob<Environment>("POST", "/v1/environments", { name: "app" })).body;
    expect((await t.upload(bobs.envId, "bob's")).store).toBe("filesystem");
    expect((await t.bob<Items<StoreView>>("GET", "/v1/stores")).body.items).toEqual([]);

    // Restored from the bucket.
    const restored = (await t.alice<Environment>("POST", "/v1/environments", { name: "again", restoreFrom: snapshot.id })).body;
    expect(await t.restore(restored.envId)).toBe("state of app");

    const listed = (await t.alice<Items<StoreView>>("GET", "/v1/stores")).body.items;
    expect(listed.map((s) => [s.name, s.snapshots])).toEqual([["mine", 1]]);
    const usage = (await t.alice<StorageUsage>("GET", "/v1/storage")).body;
    expect(usage.items.find((i) => i.envId === env.envId)).toMatchObject({ snapshots: 1, bytes: 12, stores: ["Bucket mine"] });
    expect(usage.defaultStore).toBe("Bucket mine");

    // A bucket that still holds snapshots stays; deleting the snapshot deletes its object.
    expect((await t.alice("DELETE", "/v1/stores/mine")).body.error?.code).toBe("conflict");
    expect((await t.alice("DELETE", `/v1/snapshots/${snapshot.id}`)).status).toBe(200);
    expect(await object("alice-snaps", `islet/${row.key}`)).toBeUndefined();
    expect((await t.bob("DELETE", "/v1/stores/mine")).status).toBe(404);
    expect((await t.alice("DELETE", "/v1/stores/mine")).status).toBe(200);
    expect((await t.upload(env.envId, "after")).store).toBe("filesystem");
    // A new bucket of the same name is another bucket: another id.
    const again = (await t.alice<StoreView>("POST", "/v1/stores", bucketInput())).body;
    expect(again.ref).not.toBe(created.body.ref);
  }, MINIO_MS);

  it("two buckets added at once for one owner: one is, the other is refused", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    const both = await Promise.all([t.alice("POST", "/v1/stores", bucketInput({ name: "one" })), t.alice("POST", "/v1/stores", bucketInput({ name: "two" }))]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await t.alice<Items<StoreView>>("GET", "/v1/stores")).body.items).toHaveLength(1);
  }, MINIO_MS);

  it("a bucket removed while an archive is being put in it: the snapshot is refused and the archive goes, never a row pointing nowhere", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    expect((await t.alice("POST", "/v1/stores", bucketInput())).status).toBe(201);
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    // A slow put (a large archive over a slow link): it waits before writing.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let putting!: () => void;
    const started = new Promise<void>((resolve) => (putting = resolve));
    const stores = t.broker.stores;
    const choose = stores.choose.bind(stores);
    let key = "";
    stores.choose = async (e) => {
      const target = await choose(e);
      return { ...target, store: { ...target.store, put: async (k: string, b: Buffer) => ((key = k), putting(), await gate, target.store.put(k, b)) } };
    };
    const upload = t.uploadRaw(env.envId, "in flight");
    await started;
    expect((await t.alice("DELETE", "/v1/stores/mine")).status).toBe(200);
    release();
    const answer = await upload;
    stores.choose = choose;
    expect(answer.status).toBe(409);
    expect(((await answer.json()) as { error: { message: string } }).error.message).toBe("the snapshot's bucket was removed while the snapshot was being stored; it was not kept");
    expect(await t.broker.store.listSnapshots(env.envId)).toEqual([]);
    expect(await object("alice-snaps", `islet/${key}`)).toBeUndefined();
    // A bucket added again under that name holds nothing of the old one's.
    expect((await t.alice<StoreView>("POST", "/v1/stores", bucketInput())).body.snapshots).toBe(0);
  }, MINIO_MS);

  it("a bucket whose keys stop working: its snapshots are kept and say why, pruning goes on for everyone, the keys can be changed, and a snapshot can be forgotten", async () => {
    const [userKey, userSecret, newKey, newSecret] = [`alice-${process.pid}`, "alice-secret-0123456789", `alice2-${process.pid}`, "alice-secret-9876543210"];
    addUser(userKey, userSecret);
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    expect((await t.alice("POST", "/v1/stores", bucketInput({ accessKeyId: userKey, secretAccessKey: userSecret }))).status).toBe(201);
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    const named = await t.upload(env.envId, "keep me");
    await t.broker.store.db.query("update snapshots set name = 'keep' where id = $1", [named.id]);
    const auto = await t.upload(env.envId, "auto");
    const store = auto.store!;
    // Old automatic ones past keep (3), in alice's bucket and in bob's (the broker's own store).
    const day = 86_400_000;
    for (let i = 0; i < 3; i++) await t.broker.store.insertSnapshot({ id: `snap-aliceold${i}xxxxxx`, envId: env.envId, owner: "alice", key: `old/${i}`, size: 1, reason: "periodic", createdAt: new Date(Date.now() - day * (i + 1)).toISOString(), store });
    const bobs = (await t.bob<Environment>("POST", "/v1/environments", { name: "b" })).body;
    for (let i = 0; i < 3; i++) await t.upload(bobs.envId, `b${i}`);
    for (let i = 0; i < 2; i++) await t.broker.store.insertSnapshot({ id: `snap-bobold${i}xxxxxxxx`, envId: bobs.envId, owner: "bob", key: `x/${i}`, size: 1, reason: "periodic", createdAt: new Date(Date.now() - day * (i + 1)).toISOString(), store: "filesystem" });

    // The key is revoked at the bucket.
    removeUser(userKey);
    const failed = await t.alice("DELETE", `/v1/snapshots/${auto.id}`);
    expect([failed.status, failed.body.error?.message]).toEqual([403, "the snapshot store's DELETE failed: 403 InvalidAccessKeyId"]);
    expect((await t.broker.store.getSnapshot(auto.id))?.unreachable).toBe("the snapshot store's DELETE failed: 403 InvalidAccessKeyId");
    // Pruning skips what it cannot delete and goes on: bob's are pruned to keep.
    const pruned = await t.broker.snapshots.prune();
    expect(pruned.sort()).toEqual(["snap-bobold0xxxxxxxx", "snap-bobold1xxxxxxxx"]);
    expect(await t.broker.store.listSnapshots(bobs.envId)).toHaveLength(3);
    expect((await t.broker.store.getSnapshot("snap-aliceold2xxxxxx"))?.unreachable).toMatch(/InvalidAccessKeyId/);
    // Deleting the environment keeps its named snapshot, and says so.
    const deleted = await t.alice<Environment>("DELETE", `/v1/environments/${env.envId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.message).toBe("deleted; 1 named snapshot is kept, since its store could not be reached: delete it on the Storage page once it works, or forget it");
    expect((await t.broker.store.getSnapshot(named.id))?.unreachable).toMatch(/InvalidAccessKeyId/);
    const usage = (await t.alice<StorageUsage>("GET", "/v1/storage")).body.items.find((i) => i.envId === env.envId);
    // The automatic one whose delete failed, the oldest one pruning could not delete, and the named one.
    expect(usage).toMatchObject({ state: "deleted", unreachable: 3 });
    expect((await t.alice("DELETE", "/v1/stores/mine")).body.error?.code).toBe("conflict");

    // New keys: tested before they are saved, so wrong ones change nothing.
    const wrong = await t.alice("PATCH", "/v1/stores/mine", { accessKeyId: newKey, secretAccessKey: newSecret });
    expect([wrong.status, wrong.body.error?.code]).toEqual([400, "invalid_spec"]);
    expect(wrong.body.error?.message).toStartWith("the bucket did not work, so nothing changed: ");
    addUser(newKey, newSecret);
    // Its bucket and prefix stay while it holds snapshots.
    expect((await t.alice("PATCH", "/v1/stores/mine", { prefix: "elsewhere/" })).body.error).toMatchObject({ code: "conflict", path: "prefix" });
    const changed = await t.alice<StoreView>("PATCH", "/v1/stores/mine", { accessKeyId: newKey, secretAccessKey: newSecret });
    expect(changed.status).toBe(200);
    expect(JSON.stringify(changed.body)).not.toContain(newSecret);
    expect((await t.broker.store.getSnapshot(auto.id))?.unreachable).toBeUndefined();
    expect(await t.broker.snapshots.prune()).toEqual(["snap-aliceold2xxxxxx"]);
    const autoRow = (await t.broker.store.getSnapshot(auto.id))!;
    expect((await t.alice("DELETE", `/v1/snapshots/${auto.id}`)).status).toBe(200);
    expect(await object("alice-snaps", `islet/${autoRow.key}`)).toBeUndefined();

    // Forgetting is for a snapshot its bucket failed: this one's works.
    expect((await t.alice("DELETE", `/v1/snapshots/${named.id}?forget=true`)).body.error).toMatchObject({ code: "conflict", message: expect.stringContaining("has not failed to delete it") });
    // Revoked again: once a delete fails, forgetting drops the record without reaching the bucket, and says the archive may stay.
    removeUser(newKey);
    expect((await t.alice("DELETE", `/v1/snapshots/${named.id}`)).status).toBe(403);
    const namedRow = (await t.broker.store.getSnapshot(named.id))!;
    const forgot = await t.alice<{ message: string }>("DELETE", `/v1/snapshots/${named.id}?forget=true`);
    expect(forgot.status).toBe(200);
    expect(forgot.body.message).toBe(`forgot snapshot ${named.id}; its archive may remain in Bucket mine, at ${namedRow.key}`);
    expect(await t.broker.store.getSnapshot(named.id)).toBeUndefined();
    expect((await object("alice-snaps", `islet/${namedRow.key}`))?.toString()).toBe("keep me");
  }, MINIO_MS);

  it("a bucket holding snapshots keeps where it is; a change racing an upload refuses the upload and takes its archive back (review 6a N2)", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    expect((await t.alice("POST", "/v1/stores", bucketInput())).status).toBe(201);
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    const held = await t.upload(env.envId, "on the first endpoint");
    for (const [change, path] of [
      [{ endpoint: "http://127.0.0.1:1" }, "endpoint"],
      [{ region: "eu-elsewhere-1" }, "region"],
      [{ forcePathStyle: false }, "forcePathStyle"],
      [{ bucket: "acme-snaps" }, "bucket"],
    ] as const) {
      const refused = await t.alice("PATCH", "/v1/stores/mine", change);
      expect([refused.status, refused.body.error?.path]).toEqual([409, path]);
    }
    expect((await t.alice<StoreView>("GET", "/v1/stores")).body).toMatchObject({ items: [{ endpoint, region: "us-east-1", bucket: "alice-snaps" }] });
    expect(await t.restore((await t.alice<Environment>("POST", "/v1/environments", { name: "again", restoreFrom: held.id })).body.envId)).toBe("on the first endpoint");

    // Bob's holds nothing, so it may move: an upload that chose it before the move, and records after, is refused.
    expect((await t.bob("POST", "/v1/stores", bucketInput({ prefix: "race/" }))).status).toBe(201);
    const bobs = (await t.bob<Environment>("POST", "/v1/environments", { name: "app" })).body;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let putting!: () => void;
    const started = new Promise<void>((resolve) => (putting = resolve));
    const stores = t.broker.stores;
    const choose = stores.choose.bind(stores);
    let key = "";
    stores.choose = async (e) => {
      const target = await choose(e);
      return { ...target, store: { ...target.store, put: async (k: string, b: Buffer) => ((key = k), putting(), await gate, target.store.put(k, b)) } };
    };
    try {
      const upload = t.uploadRaw(bobs.envId, "racing");
      await started;
      expect((await t.bob("PATCH", "/v1/stores/mine", { bucket: "acme-snaps" })).status).toBe(200);
      release();
      const answer = await upload;
      expect([answer.status, ((await answer.json()) as { error: { message: string } }).error.message]).toEqual([409, "the snapshot's bucket was changed while the snapshot was being stored; it was not kept"]);
    } finally {
      stores.choose = choose;
    }
    expect(await t.broker.store.listSnapshots(bobs.envId)).toEqual([]);
    expect(await object("alice-snaps", `race/${key}`)).toBeUndefined();
  }, MINIO_MS);

  it("an org's bucket is set by its admins and takes the org's environments' snapshots", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" })).status).toBe(200);
    const member = await t.alice("POST", "/v1/stores", bucketInput({ name: "team", bucket: "acme-snaps", org: "acme" }));
    expect([member.status, member.body.error?.code]).toEqual([403, "forbidden"]);
    expect((await t.bob("POST", "/v1/stores", bucketInput({ org: "acme" }))).body.error?.code).toBe("not_found");
    const team = (await t.carol<StoreView>("POST", "/v1/stores", bucketInput({ name: "team", bucket: "acme-snaps", org: "acme" }))).body;
    expect(team).toMatchObject({ owner: "org:acme", name: "team" });

    const orgEnv = (await t.alice<Environment>("POST", "/v1/environments", { name: "shared-app", org: "acme" })).body;
    expect((await t.upload(orgEnv.envId, "org state")).store).toBe(team.ref);
    const own = (await t.alice<Environment>("POST", "/v1/environments", { name: "own" })).body;
    expect((await t.upload(own.envId, "alice state")).store).toBe("filesystem");
    // Members see where their org's snapshots go.
    expect((await t.alice<Items<StoreView>>("GET", "/v1/stores")).body.items.map((s) => s.ref)).toEqual([team.ref]);
  }, MINIO_MS);

  it("an environment on a provider with a bucket keeps its snapshots there, with the provider's credentials", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"], bucket: true });
    expect((await t.alice("POST", "/v1/providers", { name: "lab", kind: "sandbox", region: "lab-1", auth: { accessKey: "open-sesame-0123456789" } })).status).toBe(201);
    // Even with a bucket of her own: the provider's comes first.
    const mine = (await t.alice<StoreView>("POST", "/v1/stores", bucketInput())).body;
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "on-lab", provider: "lab" })).body;
    const snapshot = await t.upload(env.envId, "lab state");
    expect(snapshot.store).toMatch(/^bucket:st-/);
    expect(snapshot.store).not.toBe(mine.ref);
    const row = (await t.broker.store.getSnapshot(snapshot.id))!;
    expect((await object("provider-snaps", `envs/lab-1/${row.key}`))?.toString()).toBe("lab state");
    expect((await t.alice<StorageUsage>("GET", "/v1/storage")).body.items.find((i) => i.envId === env.envId)!.stores).toEqual(["Provider lab's bucket"]);
  }, MINIO_MS);

  it("a provider's bucket is only its owner's: an org's environment on a member's provider uses the org's, and the provider's settings changing strands nothing", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"], bucket: true });
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" })).status).toBe(200);
    const team = (await t.carol<StoreView>("POST", "/v1/stores", bucketInput({ name: "team", bucket: "acme-snaps", org: "acme" }))).body;
    expect((await t.alice("POST", "/v1/providers", { name: "lab", kind: "sandbox", region: "lab-1", auth: { accessKey: "open-sesame-0123456789" } })).status).toBe(201);
    const orgEnv = (await t.alice<Environment>("POST", "/v1/environments", { name: "org-app", org: "acme", provider: "lab" })).body;
    expect((await t.upload(orgEnv.envId, "org secrets")).store).toBe(team.ref);

    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "own", provider: "lab" })).body;
    const before = await t.upload(env.envId, "in lab-1");
    // The provider moves to another region, whose snapshots go under another prefix.
    expect((await t.alice("PUT", "/v1/providers/lab", { kind: "sandbox", region: "lab-2", auth: { accessKey: "open-sesame-0123456789" } })).status).toBe(200);
    const after = await t.upload(env.envId, "in lab-2");
    expect(after.store).not.toBe(before.store);
    expect((await object("provider-snaps", `envs/lab-2/${(await t.broker.store.getSnapshot(after.id))!.key}`))?.toString()).toBe("in lab-2");
    // The one before is still read where it went.
    const restored = (await t.alice<Environment>("POST", "/v1/environments", { name: "again", restoreFrom: before.id })).body;
    expect(await t.restore(restored.envId)).toBe("in lab-1");

    // While its bucket holds snapshots, the provider stays.
    for (const id of [orgEnv.envId, env.envId, restored.envId]) expect((await t.alice("DELETE", `/v1/environments/${id}`)).status).toBe(200);
    const refused = await t.alice("DELETE", "/v1/providers/lab");
    expect([refused.status, refused.body.error?.message]).toEqual([409, "provider lab's bucket still holds 2 snapshots; delete them (Storage page) first"]);
    for (const s of [before, after]) expect((await t.alice("DELETE", `/v1/snapshots/${s.id}`)).status).toBe(200);
    expect((await t.alice("DELETE", "/v1/providers/lab")).status).toBe(200);
    expect((await t.broker.store.db.query("select id from snapshot_stores where provider is not null")).rows).toEqual([]);
  }, MINIO_MS);

  it("an agent's store that is also its owner's bucket here: the control plane reads and writes it, so an environment moves and forks between the agent and this control plane's providers", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    await t.alice<StoreView>("POST", "/v1/stores", bucketInput());
    // An agent of alice's with the same bucket and prefix as its store, its keys in its own environment.
    process.env.ISLET_TEST_AGENT_S3_KEY = KEY;
    process.env.ISLET_TEST_AGENT_S3_SECRET = SECRET;
    const dir = tempDir();
    const state = new AgentState(join(dir, "state"));
    const credential = await enroll({ controlPlane: t.url, token: (await t.alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {})).body.token, name: "edge", version: "test" });
    state.saveCredential(credential);
    const edge = spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
    const agent = await startAgent({
      controlPlane: t.url,
      state,
      credential,
      providers: { edge },
      snapshots: { listen: { host: "127.0.0.1", port: 0 }, store: { name: "minio", s3: { endpoint, region: "us-east-1", bucket: "alice-snaps", prefix: "islet/", forcePathStyle: true, accessKeyIdEnv: "ISLET_TEST_AGENT_S3_KEY", secretAccessKeyEnv: "ISLET_TEST_AGENT_S3_SECRET", sessionTokenEnv: "ISLET_TEST_AGENT_S3_SESSION" } } },
      policy: AgentPolicy.parse({}),
      auditPath: join(dir, "audit.jsonl"),
      version: "test",
      logger: silentLogger,
    });
    const accessOn = () => (edge.calls.filter((c) => c.verb === "create").at(-1)!.request as { islet: { token: string; snapshotUrl: string } }).islet;
    try {
      // On the agent: its archive goes to the bucket through the agent, recorded as the agent's store.
      const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "edge-app", provider: "edge" })).body;
      const access = accessOn();
      const put = await fetch(`${access.snapshotUrl}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${access.token}` }, body: "made on the agent" });
      expect(put.status).toBe(201);
      const snapshot = (await put.json()) as Snapshot;
      expect(snapshot.store).toMatch(/^agent:[0-9a-f]{32}\/minio$/);
      const row = (await t.broker.store.getSnapshot(snapshot.id))!;
      expect((await object("alice-snaps", `islet/${row.key}`))?.toString()).toBe("made on the agent");
      expect((await t.alice<StorageUsage>("GET", "/v1/storage")).body.items.find((i) => i.envId === env.envId)!.stores).toEqual(["Agent store minio"]);

      // Moved onto this control plane's provider: restored from the bucket by the control plane.
      await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
      const moved = await t.alice("POST", `/v1/environments/${env.envId}:move`, { provider: "local" });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(await t.restore(env.envId)).toBe("made on the agent");

      // The other way: a snapshot the control plane put in the bucket, forked onto the agent, restored there.
      const here = await t.upload(env.envId, "made here");
      expect(here.store).toMatch(/^bucket:/);
      await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
      const fork = await t.alice<{ environment: Environment }>("POST", `/v1/environments/${env.envId}:fork`, { name: "back-on-edge", provider: "edge" });
      expect(fork.status, JSON.stringify(fork.body)).toBe(202);
      const forked = accessOn();
      expect(await (await fetch(`${forked.snapshotUrl}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${forked.token}` } })).text()).toBe("made here");
    } finally {
      await agent.close();
    }
  }, MINIO_MS);
});

describe("the hosted store and its quota", () => {
  it("in cloud mode takes snapshots of owners without a bucket; at 80% it warns, at 100% saves and archives are refused", async () => {
    const t = await setup({ cloud: true, limit: 100 });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    const keep = async (id: string, name: string) => void (await t.broker.store.db.query("update snapshots set name = $1 where id = $2", [name, id]));
    const first = await t.upload(env.envId, "x".repeat(50));
    expect(first.store).toBe("hosted");
    await keep(first.id, "first");
    const quota = async () => (await t.alice<StorageUsage>("GET", "/v1/storage")).body.quotas.find((q) => q.owner === "alice");
    expect(await quota()).toEqual({ owner: "alice", usedBytes: 50, limitBytes: 100, level: "ok" });
    await keep((await t.upload(env.envId, "x".repeat(35))).id, "second");
    expect((await quota())!.level).toBe("warning");
    // Below the limit a save is not refused for space (this memory environment has no control runtime to save with).
    expect((await t.alice("POST", "/v1/environments/app/snapshots", { name: "fits" })).body.error?.code).not.toBe("quota_exceeded");

    await t.upload(env.envId, "x".repeat(20));
    expect((await quota())!.level).toBe("full");
    const save = await t.alice("POST", "/v1/environments/app/snapshots", { name: "too-much" });
    expect(save.body.error?.code).toBe("quota_exceeded");
    expect(save.body.error?.message).toMatch(/^saving snapshot too-much needs hosted snapshot storage, and it is full: .+ of .+ used\. Free at least .+ on the Storage page \(\/storage\), or add a bucket of your own\.$/);
    const archive = await t.alice("POST", "/v1/environments/app:pause", { level: "archive" });
    expect(archive.body.error?.code).toBe("quota_exceeded");

    // Nothing saved is deleted, but automatic snapshots keep only the newest.
    const named = (await t.broker.snapshots.list(env.envId)).filter((s) => s.name);
    await t.upload(env.envId, "y");
    const after = await t.broker.snapshots.list(env.envId);
    expect(after.filter((s) => !s.name).map((s) => s.size)).toEqual([1]);
    expect(after.filter((s) => s.name)).toEqual(named);
  });

  it("a save that would pass the quota is refused before it is copied, and saves at once never pass it together", async () => {
    for (const [limit, expected] of [
      [100, [429, 429]],
      [150, [201, 429]],
    ] as const) {
      const t = await setup({ cloud: true, limit });
      const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
      await t.upload(env.envId, "x".repeat(70));
      expect((await t.alice("POST", "/v1/environments/app:pause", {})).status).toBe(202);
      for (let i = 0; i < 100 && (await t.alice<Environment>("GET", "/v1/environments/app")).body.state !== "paused"; i++) await new Promise((r) => setTimeout(r, 20));
      const saves = await Promise.all(["one", "two"].map((name) => t.alice("POST", "/v1/environments/app/snapshots", { name })));
      expect(saves.map((s) => s.status).sort()).toEqual([...expected]);
      for (const refused of saves.filter((s) => s.status === 429)) expect(refused.body.error?.message).toMatch(/^saving snapshot (one|two) needs 1 MB of hosted snapshot storage, and it is too full: /);
      const quota = (await t.alice<StorageUsage>("GET", "/v1/storage")).body.quotas.find((q) => q.owner === "alice")!;
      expect(quota.usedBytes).toBe(limit === 100 ? 70 : 140);
      expect(quota.usedBytes).toBeLessThanOrEqual(limit);
    }
  });

  it("never forgets a snapshot in the hosted store, whose bytes count against the quota; only an owner or org admin forgets one whose bucket failed (review 6a N1)", async () => {
    const t = await setup({ cloud: true, limit: 100 });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    const hosted = await t.upload(env.envId, "x".repeat(60));
    const refused = await t.alice("DELETE", `/v1/snapshots/${hosted.id}?forget=true`);
    expect([refused.status, refused.body.error?.message]).toEqual([409, `snapshot ${hosted.id} is in the hosted store, which Islet deletes from itself: delete it instead`]);
    const quota = async () => (await t.alice<StorageUsage>("GET", "/v1/storage")).body.quotas.find((q) => q.owner === "alice")!.usedBytes;
    expect(await quota()).toBe(60);
    // One in a bucket that is no longer set up: its owner may forget it; someone they shared it with as an admin, or an
    // instance admin, may not.
    const gone = { id: "snap-gonebucket0001", envId: env.envId, owner: "alice", key: "k/1", size: 5, reason: "periodic", createdAt: new Date().toISOString(), store: "bucket:st-removed00001" };
    await t.broker.store.db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at, kind, store) values ($1, $2, $3, $4, $5, $6, $7, 'light', $8)", [gone.id, gone.envId, gone.owner, gone.key, gone.size, gone.reason, gone.createdAt, gone.store]);
    // In cloud mode sharing is within an org.
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    for (const user of ["alice", "bob"]) expect((await t.carol("POST", "/v1/orgs/acme/members", { user })).status).toBe(200);
    expect((await t.alice("POST", `/v1/environments/${env.envId}/shares`, { with: "bob", role: "admin" })).status).toBe(200);
    for (const as of [t.bob, api(t.url, TOKENS.root)]) expect((await as("DELETE", `/v1/snapshots/${gone.id}?forget=true`)).body.error?.code).toBe("forbidden");
    expect((await t.alice<{ message: string }>("DELETE", `/v1/snapshots/${gone.id}?forget=true`)).body.message).toBe(`forgot snapshot ${gone.id}; its archive may remain in A removed bucket, at k/1`);

    // An org's: its admins forget one, a member does not.
    const orgEnv = (await t.bob<Environment>("POST", "/v1/environments", { name: "shared-app", org: "acme" })).body;
    await t.broker.store.db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at, kind, store) values ($1, $2, 'org:acme', 'k/2', 1, 'periodic', now(), 'light', $3)", ["snap-gonebucket0002", orgEnv.envId, gone.store]);
    expect((await t.bob("DELETE", "/v1/snapshots/snap-gonebucket0002?forget=true")).body.error?.code).toBe("forbidden");
    expect((await t.carol("DELETE", "/v1/snapshots/snap-gonebucket0002?forget=true")).status).toBe(200);
  });

  it("is not used outside cloud mode: snapshots go to the broker's store and there is no quota", async () => {
    const t = await setup({ limit: 1 });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    expect((await t.upload(env.envId, "self-hosted")).store).toBe("filesystem");
    const usage = (await t.alice<StorageUsage>("GET", "/v1/storage")).body;
    expect(usage.quotas).toEqual([]);
    expect(usage.defaultStore).toBe("This Islet's store");
  });
});

describe("sealed credentials", () => {
  it("are secrets of the call that seals or opens them: a database error echoing them logs neither (review 6a N6)", async () => {
    const t = await setup();
    const sealedOf = async (id: string) => String((await t.broker.store.db.query<{ credentials: string }>("select credentials from snapshot_stores where id = $1", [id])).rows[0]!.credentials);
    const [written, read] = await withContext({}, async () => {
      const row = await t.broker.store.insertSnapshotStore({ owner: "alice", name: "sealed", kind: "s3", settings: { endpoint: "https://s3.example", region: "eu-1", bucket: "b", prefix: "", forcePathStyle: true }, credentials: { accessKeyId: "AKIASEALED", secretAccessKey: "sealed-secret" }, createdBy: "alice" });
      const sealed = await sealedOf(row.id);
      return [scrubText(`could not store ["${row.id}", "${sealed}"]`), sealed] as const;
    });
    expect(written).not.toContain(read);
    expect(written).toContain("[redacted]");
    // Opened in another call: a secret of that one too.
    const opened = await withContext({}, async () => {
      await t.broker.store.getSnapshotStore("alice", "sealed");
      return scrubText(`a row: ${read}`);
    });
    expect(opened).not.toContain(read);
  });
});

describe("storage usage", () => {
  it("lists what each environment's snapshots take, to its owner and its org's admins, sorted as asked", async () => {
    const t = await setup();
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" })).status).toBe(200);
    const big = (await t.alice<Environment>("POST", "/v1/environments", { name: "big" })).body;
    const small = (await t.alice<Environment>("POST", "/v1/environments", { name: "small" })).body;
    const none = (await t.alice<Environment>("POST", "/v1/environments", { name: "none" })).body;
    const team = (await t.alice<Environment>("POST", "/v1/environments", { name: "team", org: "acme" })).body;
    await t.upload(big.envId, "b".repeat(300));
    await t.upload(big.envId, "b".repeat(200));
    await t.upload(small.envId, "s".repeat(10));
    await t.upload(team.envId, "t".repeat(40));
    // A deleted one stays listed while its snapshots are kept (its named one is).
    const gone = (await t.alice<Environment>("POST", "/v1/environments", { name: "gone" })).body;
    await t.upload(gone.envId, "g".repeat(5));
    await t.broker.store.db.query("update snapshots set name = 'keep' where env_id = $1", [gone.envId]);
    expect((await t.alice("DELETE", `/v1/environments/${gone.envId}?keepSnapshots=true`)).status).toBe(200);
    const dropped = (await t.alice<Environment>("POST", "/v1/environments", { name: "dropped" })).body;
    expect((await t.alice("DELETE", `/v1/environments/${dropped.envId}`)).status).toBe(200);

    const usage = (await t.alice<StorageUsage>("GET", "/v1/storage")).body;
    expect(usage.items.map((i) => [i.name, i.bytes, i.snapshots])).toEqual([
      ["big", 500, 2],
      ["team", 40, 1],
      ["small", 10, 1],
      ["gone", 5, 1],
      ["none", 0, 0],
    ]);
    expect(usage.items.find((i) => i.name === "gone")!.state).toBe("deleted");
    expect(usage.items.find((i) => i.name === "big")).toMatchObject({ owner: "alice", stores: ["This Islet's store"], diskSnapshots: 0, lastSnapshotAt: expect.any(String) });
    expect(usage.totalBytes).toBe(555);
    expect(none.envId).toBeDefined();
    const sorted = async (sort: string) => (await t.alice<StorageUsage>("GET", `/v1/storage?sort=${sort}`)).body.items.map((i) => i.name);
    expect(await sorted("name")).toEqual(["big", "gone", "none", "small", "team"]);
    expect(await sorted("snapshots")).toEqual(["big", "gone", "small", "team", "none"]);
    expect((await t.alice("GET", "/v1/storage?sort=colour")).body.error?.path).toBe("sort");

    // Bob sees none of it; carol, acme's owner, sees the org's environment and not alice's own.
    expect((await t.bob<StorageUsage>("GET", "/v1/storage")).body.items).toEqual([]);
    expect((await t.carol<StorageUsage>("GET", "/v1/storage")).body.items.map((i) => [i.name, i.owner])).toEqual([["team", "org:acme"]]);
    // A token that may only read environments reads it; deleting snapshots from it is the snapshot routes' own.
    const token = (await t.alice<{ token: string }>("POST", "/v1/me/tokens", { name: "read", scopes: ["envs:read"] })).body.token;
    expect((await api(t.url, token)<StorageUsage>("GET", "/v1/storage")).body.items).toHaveLength(5);
    expect((await api(t.url, token)("POST", "/v1/stores", bucketInput())).status).toBe(403);
  });

  it("keeps to a token's limits, as GET /v1/environments does", async () => {
    const t = await setup();
    for (const name of ["secret-project", "ci-1"]) await t.alice("POST", "/v1/environments", { name });
    const token = (await t.alice<{ token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:read"], limits: { name: "ci-*" } })).body.token;
    const as = api(t.url, token);
    expect((await as<Items<Environment>>("GET", "/v1/environments")).body.items.map((e) => e.name)).toEqual(["ci-1"]);
    expect((await as<StorageUsage>("GET", "/v1/storage")).body.items.map((e) => e.name)).toEqual(["ci-1"]);
  });

  it("comes a page at a time, in the same order as all at once, with the totals of all", async () => {
    const t = await setup();
    for (let i = 0; i < 9; i++) {
      const env = (await t.alice<Environment>("POST", "/v1/environments", { name: `e${i}` })).body;
      if (i % 3) await t.upload(env.envId, "z".repeat(i % 5 ? i : 7));
    }
    for (const sort of ["size", "name", "snapshots", "last"]) {
      const whole = (await t.alice<StorageUsage>("GET", `/v1/storage?sort=${sort}`)).body;
      expect(whole.nextCursor).toBeUndefined();
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await t.alice<StorageUsage>("GET", `/v1/storage?sort=${sort}&limit=2${cursor ? `&cursor=${cursor}` : ""}`)).body;
        expect(page.items.length).toBeLessThanOrEqual(2);
        expect(page.totalBytes).toBe(whole.totalBytes);
        paged.push(...page.items.map((i) => i.name));
        cursor = page.nextCursor;
      } while (cursor);
      expect(paged).toEqual(whole.items.map((i) => i.name));
    }
    expect((await t.alice("GET", "/v1/storage?cursor=nonsense")).body.error?.path).toBe("cursor");
    const first = (await t.alice<StorageUsage>("GET", "/v1/storage?limit=2")).body.nextCursor!;
    expect((await t.alice("GET", `/v1/storage?sort=name&cursor=${first}`)).body.error?.path).toBe("cursor");
    // Sealed (review 6a N7): the name it ends at cannot be read from it, and one made by hand is refused.
    const byName = (await t.alice<StorageUsage>("GET", "/v1/storage?sort=name&limit=2")).body;
    expect(Buffer.from(byName.nextCursor!, "base64url").toString("latin1")).not.toContain(byName.items[1]!.name);
    const forged = Buffer.from(JSON.stringify({ s: "name", b: 0, n: byName.items[1]!.name, c: 0, l: "", e: byName.items[1]!.envId })).toString("base64url");
    expect((await t.alice("GET", `/v1/storage?sort=name&cursor=${forged}`)).body.error?.path).toBe("cursor");
  });
});
