import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Policy, type Environment, type Snapshot, type StorageUsage, type StoreTestResult, type StoreView } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { api, sandboxKind, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { filesystemStore, s3Store } from "./snapshot-store.ts";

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
const MINIO = `${process.env.HANGAR_TEST_PREFIX ?? "hangar-test"}-minio-${process.pid}`;
const MINIO_IMAGE = "mirror.gcr.io/bitnamilegacy/minio:2024.11.7";
const KEY = "hangar-minio-key";
const SECRET = "minio-secret-0123456789-abcdef";
let endpoint = "";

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
      if (request.hangar) tokens.set(out.envId, request.hangar.token);
      return out;
    },
  });
  const policy = Policy.parse({ ...testPolicy({ running: 10, total: 20 }), snapshots: { enabled: true, retention: "7d", keep: 3, maxSize: "1mb" } });
  const config = testConfig(dataDir, {
    ...(options.cloud ? { mode: "cloud" } : {}),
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
    providerKinds: [sandboxKind(options.bucket ? { onCreate: (envId, token) => void (token && tokens.set(envId, token)), bucket: { endpoint, region: "us-east-1", bucket: "provider-snaps", prefix: "envs/", forcePathStyle: true, credentials: () => ({ accessKeyId: KEY, secretAccessKey: SECRET }) } } : {})],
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
  const upload = async (envId: string, body: string, reason = "periodic") => {
    const response = await fetch(`${broker.url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${await token(envId)}` }, body });
    expect(response.status).toBe(201);
    return (await response.json()) as Snapshot;
  };
  const restore = async (envId: string) => (await fetch(`${broker.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${await token(envId)}` } })).text();
  return { ...broker, dataDir, alice, bob, carol, upload, restore, hosted };
}

const bucketInput = (extra: Record<string, unknown> = {}) => ({ name: "mine", endpoint, bucket: "alice-snaps", prefix: "hangar/", accessKeyId: KEY, secretAccessKey: SECRET, ...extra });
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
    for (let i = 0; i < 120; i++) {
      const puts = await Promise.all(["alice-snaps", "acme-snaps", "provider-snaps"].map((bucket) => store(bucket).put(".ready", Buffer.from("ok")).then(() => true, () => false)));
      if (puts.every(Boolean)) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`MinIO did not start: ${docker("logs", MINIO).stderr}`);
  }, 90_000);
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
  });

  it("routes an owner's snapshots to their bucket, reads and deletes them there, and keeps keys write-only", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    const created = await t.alice<StoreView>("POST", "/v1/stores", bucketInput());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "mine", owner: "alice", ref: "bucket:alice/mine", bucket: "alice-snaps", prefix: "hangar/", snapshots: 0 });
    expect(JSON.stringify(created.body)).not.toContain(SECRET);
    const raw = await t.broker.store.db.query<{ credentials: string }>("select credentials from snapshot_stores");
    expect(raw.rows[0]!.credentials).not.toContain(SECRET);
    // One per owner: where snapshots go is never a guess.
    expect((await t.alice("POST", "/v1/stores", bucketInput({ name: "other" }))).body.error?.code).toBe("conflict");

    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    const snapshot = await t.upload(env.envId, "state of app");
    expect(snapshot.store).toBe("bucket:alice/mine");
    const row = (await t.broker.store.getSnapshot(snapshot.id))!;
    // In the bucket, under its prefix; not in the broker's own store.
    expect((await object("alice-snaps", `hangar/${row.key}`))?.toString()).toBe("state of app");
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
    expect(await object("alice-snaps", `hangar/${row.key}`)).toBeUndefined();
    expect((await t.bob("DELETE", "/v1/stores/mine")).status).toBe(404);
    expect((await t.alice("DELETE", "/v1/stores/mine")).status).toBe(200);
    expect((await t.upload(env.envId, "after")).store).toBe("filesystem");
  });

  it("an org's bucket is set by its admins and takes the org's environments' snapshots", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"] });
    expect((await t.carol("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await t.carol("POST", "/v1/orgs/acme/members", { user: "alice" })).status).toBe(200);
    const member = await t.alice("POST", "/v1/stores", bucketInput({ name: "team", bucket: "acme-snaps", org: "acme" }));
    expect([member.status, member.body.error?.code]).toEqual([403, "forbidden"]);
    expect((await t.bob("POST", "/v1/stores", bucketInput({ org: "acme" }))).body.error?.code).toBe("not_found");
    expect((await t.carol<StoreView>("POST", "/v1/stores", bucketInput({ name: "team", bucket: "acme-snaps", org: "acme" }))).body.ref).toBe("bucket:org:acme/team");

    const orgEnv = (await t.alice<Environment>("POST", "/v1/environments", { name: "shared-app", org: "acme" })).body;
    expect((await t.upload(orgEnv.envId, "org state")).store).toBe("bucket:org:acme/team");
    const own = (await t.alice<Environment>("POST", "/v1/environments", { name: "own" })).body;
    expect((await t.upload(own.envId, "alice state")).store).toBe("filesystem");
    // Members see where their org's snapshots go.
    expect((await t.alice<Items<StoreView>>("GET", "/v1/stores")).body.items.map((s) => s.ref)).toEqual(["bucket:org:acme/team"]);
  });

  it("an environment on a provider with a bucket keeps its snapshots there, with the provider's credentials", async () => {
    const t = await setup({ allowPrivate: ["127.0.0.1/32"], bucket: true });
    expect((await t.alice("POST", "/v1/providers", { name: "lab", kind: "sandbox", region: "lab-1", auth: { accessKey: "open-sesame-0123456789" } })).status).toBe(201);
    // Even with a bucket of her own: the provider's comes first.
    expect((await t.alice("POST", "/v1/stores", bucketInput())).status).toBe(201);
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "on-lab", provider: "lab" })).body;
    const snapshot = await t.upload(env.envId, "lab state");
    expect(snapshot.store).toBe("provider:alice/lab");
    const row = (await t.broker.store.getSnapshot(snapshot.id))!;
    expect((await object("provider-snaps", `envs/${row.key}`))?.toString()).toBe("lab state");
    expect((await t.alice<StorageUsage>("GET", "/v1/storage")).body.items.find((i) => i.envId === env.envId)!.stores).toEqual(["Provider lab's bucket"]);
  });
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

  it("is not used outside cloud mode: snapshots go to the broker's store and there is no quota", async () => {
    const t = await setup({ limit: 1 });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app" })).body;
    expect((await t.upload(env.envId, "self-hosted")).store).toBe("filesystem");
    const usage = (await t.alice<StorageUsage>("GET", "/v1/storage")).body;
    expect(usage.quotas).toEqual([]);
    expect(usage.defaultStore).toBe("This Hangar's store");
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
    expect(usage.items.find((i) => i.name === "big")).toMatchObject({ owner: "alice", stores: ["This Hangar's store"], diskSnapshots: 0, lastSnapshotAt: expect.any(String) });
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
});
