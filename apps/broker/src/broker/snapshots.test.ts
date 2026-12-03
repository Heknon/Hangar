import { afterEach, describe, expect, it } from "bun:test";
import { Policy, type Environment, type Snapshot, type Template, type VerbRequest } from "@hangar/protocol";
import { inProcessClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { startBroker, type RunningBroker } from "../server.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { applySnapshot, downloadSnapshot, takeSnapshot, uploadSnapshot } from "../../../../packages/bundle/src/snapshot.ts";
import { filesystemStore, type SnapshotStore } from "./snapshot-store.ts";
import type { RepoReader } from "./repo.ts";
import { api, readAudit, spyClient, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";

type Items<T> = { items: T[] };
const DAY = 86_400_000;

let running: RunningBroker[] = [];
afterEach(async () => {
  await Promise.all(running.map((r) => r.close()));
  running = [];
});

async function setup(options: { enabled?: boolean; repoReader?: RepoReader; templates?: Map<string, Template>; readyAfterMs?: number; snapshotStore?: SnapshotStore } = {}) {
  const dataDir = tempDir();
  const provider = spyClient(inProcessClient(memoryProvider({ readyAfterMs: options.readyAfterMs ?? 0 })));
  let now = Date.parse("2026-11-01T10:00:00Z");
  const policy = Policy.parse({ ...testPolicy({ running: 5, total: 20 }), snapshots: { enabled: options.enabled ?? true, retention: "7d", keep: 3, maxSize: "1mb" }, ...(options.enabled === false ? { networks: { enabled: false }, identity: { enabled: false } } : {}) });
  const broker = await startBroker(testConfig(dataDir), { db: testDb(), providers: { local: provider }, policy, templates: options.templates ?? testTemplates(), eventPollMs: 20, reaper: false, now: () => now, ...(options.repoReader ? { repoReader: options.repoReader } : {}), ...(options.snapshotStore ? { snapshotStore: options.snapshotStore } : {}) });
  running.push(broker);
  const env = (token: string | undefined) => async (method: string, path: string, body?: Buffer) => {
    const response = await fetch(`${broker.url}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/gzip" } : {}) },
      ...(body ? { body: new Uint8Array(body) } : {}),
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    return { status: response.status, buffer, json: () => JSON.parse(buffer.toString("utf8")) as Record<string, unknown> };
  };
  return {
    ...broker,
    dataDir,
    provider,
    env,
    alice: api(broker.url, TOKENS.alice),
    bob: api(broker.url, TOKENS.bob),
    advance: (ms: number) => (now += ms),
  };
}

/** The create requests the provider received, oldest first: each carries the environment's credential. */
const creates = (t: Awaited<ReturnType<typeof setup>>) => t.provider.calls.filter((c) => c.verb === "create").map((c) => c.request as VerbRequest<"create">);

describe("snapshots", () => {
  it("environments upload snapshots with their own credential; a deleted one is resumed from its newest", async () => {
    const t = await setup();
    const created = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", runtimes: ["echo"] })).body;
    const [first] = creates(t);
    const token = first!.hangar!.token;
    expect((first!.spec as { customizations: { hangar: { snapshots?: unknown } } }).customizations.hangar.snapshots).toEqual({ interval: "30m", maxSize: "1mb" });

    const put = (archive: string, reason = "pause", as = token) => t.env(as)("PUT", `/v1/environment/snapshot?reason=${reason}`, Buffer.from(archive));
    const one = await put("archive-1", "periodic");
    expect(one.status).toBe(201);
    expect(one.json()).toMatchObject({ envId: created.envId, owner: "alice", size: 9, reason: "periodic", id: expect.stringMatching(/^snap-/) });
    // No snapshot to restore into an environment that was not created from one.
    expect((await t.env(token)("GET", "/v1/environment/snapshot")).status).toBe(204);
    // A user's token is not an environment's.
    expect((await t.env(TOKENS.alice)("PUT", "/v1/environment/snapshot", Buffer.from("x"))).status).toBe(401);

    t.advance(60_000);
    expect((await t.alice("DELETE", `/v1/environments/${created.envId}`)).status).toBe(200);
    // The snapshot taken while it shut down still lands, after the row says deleted.
    t.advance(1_000);
    expect((await put("archive-final")).status).toBe(201);
    // ...but the credential reads nothing else any more.
    expect((await t.env(token)("GET", "/v1/environment/forge-tokens")).status).toBe(401);

    const listed = (await t.alice<Items<Snapshot>>("GET", `/v1/environments/${created.envId}/snapshots`)).body.items;
    expect(listed.map((s) => [s.reason, s.size])).toEqual([
      ["pause", 13],
      ["periodic", 9],
    ]);
    expect((await t.bob("GET", `/v1/environments/${created.envId}/snapshots`)).status).toBe(404);

    const resumable = (await t.alice<Items<{ environment: Environment; latest: Snapshot; snapshots: number; resumedAs?: string }>>("GET", "/v1/environments:resumable")).body.items;
    expect(resumable).toMatchObject([{ environment: { envId: created.envId, state: "deleted" }, latest: { reason: "pause", size: 13 }, snapshots: 2 }]);
    expect((await t.bob<Items<unknown>>("GET", "/v1/environments:resumable")).body.items).toEqual([]);

    const resumed = await t.alice<Environment>("POST", `/v1/environments/${created.envId}:resume`, {});
    expect(resumed.status).toBe(202);
    expect(resumed.body).toMatchObject({ template: "default", runtimes: [{ name: "control" }, { name: "echo" }], provider: "local" });
    expect(resumed.body.envId).not.toBe(created.envId);
    const second = creates(t).at(-1)!;
    // Told a snapshot is coming, as a fork is: its restore step waits for the snapshot rather than starting empty.
    expect(second.hangar!.restore).toBe(true);
    const restored = await t.env(second.hangar!.token)("GET", "/v1/environment/snapshot");
    expect([restored.status, restored.buffer.toString()]).toEqual([200, "archive-final"]);
    expect((await t.alice<Items<{ resumedAs?: string; resumedAsName?: string }>>("GET", "/v1/environments:resumable")).body.items[0]).toMatchObject({ resumedAs: resumed.body.envId, resumedAsName: resumed.body.name });
    // Resuming again is the same request: the same environment, not another one.
    expect((await t.alice<Environment>("POST", `/v1/environments/${created.envId}:resume`, {})).body.envId).toBe(resumed.body.envId);
    // Once that one is deleted too, the snapshot brings it back again: a new environment, not the deleted one.
    await t.alice("DELETE", `/v1/environments/${resumed.body.envId}`);
    const again = await t.alice<Environment>("POST", `/v1/environments/${created.envId}:resume`, {});
    expect([again.status, again.body.state]).toEqual([202, expect.not.stringMatching(/^deleted$/)]);
    expect(again.body.envId).not.toBe(resumed.body.envId);
    expect((await t.alice<Environment>("POST", `/v1/environments/${created.envId}:resume`, {})).body.envId).toBe(again.body.envId);

    const audit = readAudit(t.dataDir).map((e) => e.action);
    expect(audit.filter((a) => a.startsWith("snapshots."))).toEqual([expect.stringMatching(/^snapshots\.upload:/), expect.stringMatching(/^snapshots\.upload:/), expect.stringMatching(/^snapshots\.restore:/)]);
  });

  it("resuming a stopped environment starts it; one without snapshots cannot be resumed once deleted", async () => {
    const t = await setup();
    const env = (await t.alice<Environment>("POST", "/v1/environments", { template: "default" })).body;
    await t.alice("POST", `/v1/environments/${env.envId}:pause`);
    const started = await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {});
    expect([started.status, started.body.envId]).toEqual([202, env.envId]);
    await t.alice("DELETE", `/v1/environments/${env.envId}`);
    const none = await t.alice("POST", `/v1/environments/${env.envId}:resume`, {});
    expect([none.status, (none.body as { error?: { code: string } }).error?.code]).toEqual([404, "not_found"]);
  });

  it("takes the legacy reason stop from bundles older than the broker, as pause", async () => {
    const t = await setup();
    await t.alice<Environment>("POST", "/v1/environments", { template: "default" });
    const token = creates(t).at(-1)!.hangar!.token;
    const legacy = await t.env(token)("PUT", "/v1/environment/snapshot?reason=stop", Buffer.from("legacy"));
    expect([legacy.status, legacy.json().reason]).toEqual([201, "pause"]);
    expect((await t.env(token)("PUT", "/v1/environment/snapshot?reason=bogus", Buffer.from("x"))).status).toBe(400);
  });

  it("keeps the newest `keep` per environment, expires a deleted environment's after retention, and caps size", async () => {
    const t = await setup();
    const env = (await t.alice<Environment>("POST", "/v1/environments", { template: "default" })).body;
    const token = creates(t).at(-1)!.hangar!.token;
    for (let i = 0; i < 5; i++) {
      t.advance(1_000);
      expect((await t.env(token)("PUT", "/v1/environment/snapshot?reason=periodic", Buffer.from(`a${i}`))).status).toBe(201);
    }
    const kept = (await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items;
    expect(kept.map((s) => s.size)).toEqual([2, 2, 2]);
    expect(kept).toHaveLength(3);

    const tooBig = await t.env(token)("PUT", "/v1/environment/snapshot?reason=stop", Buffer.alloc(3 * 1024 * 1024));
    expect(tooBig.status).toBe(413);

    // A live environment keeps its newest however old they are.
    t.advance(30 * DAY);
    await t.broker.reap();
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items).toHaveLength(3);
    // Deleted, they last as long as the owner keeps what they delete (policy.retention.deletedDays, 30 by default), then go.
    await t.alice("DELETE", `/v1/environments/${env.envId}`);
    await t.broker.reap();
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items).toHaveLength(3);
    t.advance(31 * DAY);
    await t.broker.reap();
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items).toEqual([]);
  });

  it("restoreFrom that is gone answers 410 with why; one an environment is still to restore cannot be deleted", async () => {
    const t = await setup({ readyAfterMs: 60_000 });
    const source = (await t.alice<Environment>("POST", "/v1/environments", { template: "default" })).body;
    const snap = (await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=manual", Buffer.from("x"))).json() as { id: string };
    const booting = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", restoreFrom: snap.id })).body;
    const token = creates(t).at(-1)!.hangar!.token;
    // Still to be restored by an environment that is starting: refused, naming it.
    const refused = await t.alice("DELETE", `/v1/snapshots/${snap.id}`);
    expect([refused.status, (refused.body as { error?: { message?: string } }).error?.message]).toEqual([409, expect.stringContaining(booting.name)]);
    // Someone the source is shared with as admin may delete its snapshots, but the environment restoring it is
    // alice's own, which they cannot see: they are told an environment is, not which (review r4, N2).
    await t.bob("GET", "/v1/me");
    expect((await t.alice("POST", `/v1/environments/${source.envId}/shares`, { with: "bob", role: "admin" })).status).toBe(200);
    const unseen = await t.bob("DELETE", `/v1/snapshots/${snap.id}`);
    const message = (unseen.body as { error?: { message?: string } }).error?.message ?? "";
    expect([unseen.status, message]).toEqual([409, `an environment is starting and has not restored snapshot ${snap.id} yet; delete it once that environment is ready`]);
    expect(message).not.toContain(booting.name);
    // Once it has been served, it can go; the environment asking again is told it will never come.
    expect((await t.env(token)("GET", "/v1/environment/snapshot")).status).toBe(200);
    expect((await t.alice("DELETE", `/v1/snapshots/${snap.id}`)).status).toBe(200);
    const gone = await t.env(token)("GET", "/v1/environment/snapshot");
    expect([gone.status, (gone.json().error as { message?: string }).message]).toEqual([410, `the snapshot to restore (${snap.id}) was deleted`]);
  });

  it("an archive is sent on to the restoring environment as it is read, never held whole (review 6a N9)", async () => {
    const disk = filesystemStore(tempDir());
    let release = () => {};
    const rest = new Promise<void>((resolve) => (release = resolve));
    // A store that hands over the first bytes, then holds the rest back until told. The broker keeps the latest part
    // until the next one comes (the last goes only once the restore is recorded), so two parts come before the wait.
    const store: SnapshotStore = {
      ...disk,
      async open(key) {
        const whole = await disk.get(key);
        if (!whole) return undefined;
        async function* parts() {
          yield whole!.subarray(0, 4);
          yield whole!.subarray(4, 8);
          await rest;
          yield whole!.subarray(8);
        }
        return { body: Readable.from(parts()), size: whole.length };
      },
    };
    const t = await setup({ snapshotStore: store });
    await t.alice<Environment>("POST", "/v1/environments", { template: "default" });
    const snap = (await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=manual", Buffer.from("head-and-tail"))).json() as { id: string };
    expect((await t.alice<Environment>("POST", "/v1/environments", { template: "default", restoreFrom: snap.id })).status).toBe(202);
    const response = await fetch(`${t.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${creates(t).at(-1)!.hangar!.token}` } });
    expect([response.status, response.headers.get("content-length")]).toEqual([200, "13"]);
    const reader = response.body!.getReader();
    const first = await Promise.race([reader.read(), new Promise<"held">((resolve) => setTimeout(() => resolve("held"), 5_000))]);
    expect(first === "held" ? first : Buffer.from(first.value!).toString()).toBe("head");
    release();
    let tail = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) tail += Buffer.from(part.value).toString();
    expect(tail).toBe("-and-tail");
  });

  it("a restore cut off partway is not counted as served: the snapshot stays the one to restore (review 6a r3 S1)", async () => {
    const disk = filesystemStore(tempDir());
    let cut = true;
    const store: SnapshotStore = {
      ...disk,
      async open(key) {
        const whole = await disk.get(key);
        if (!whole) return undefined;
        async function* parts() {
          yield whole!.subarray(0, 4);
          if (cut) throw new Error("the bucket's connection was reset");
          yield whole!.subarray(4);
        }
        return { body: Readable.from(parts()), size: whole.length };
      },
    };
    const t = await setup({ snapshotStore: store });
    await t.alice<Environment>("POST", "/v1/environments", { template: "default" });
    const snap = (await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=manual", Buffer.from("head-and-tail"))).json() as { id: string };
    const restoring = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", restoreFrom: snap.id })).body;
    const restore = () => fetch(`${t.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${creates(t).at(-1)!.hangar!.token}` } }).then((r) => r.text()).catch((e: Error) => `cut off: ${e.message}`);
    expect(await restore()).toStartWith("cut off");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await t.broker.store.getEnv(restoring.envId))!.restoredFrom).toBeUndefined();
    // Asked again, it goes whole, and only now is it served: recorded by the time the environment has the last byte.
    cut = false;
    expect(await restore()).toBe("head-and-tail");
    expect((await t.broker.store.getEnv(restoring.envId))!.restoredFrom).toBe(snap.id);
  });

  it("restoreFrom: only the owner's snapshots, and only when policy enables them", async () => {
    const t = await setup();
    const env = (await t.alice<Environment>("POST", "/v1/environments", { template: "default" })).body;
    const token = creates(t).at(-1)!.hangar!.token;
    const snap = (await t.env(token)("PUT", "/v1/environment/snapshot?reason=manual", Buffer.from("x"))).json() as { id: string };
    const bobs = await t.bob("POST", "/v1/environments", { template: "default", restoreFrom: snap.id });
    expect([bobs.status, (bobs.body as { error?: { path?: string } }).error?.path]).toEqual([404, "restoreFrom"]);
    const fork = await t.alice<Environment>("POST", "/v1/environments", { template: "default", restoreFrom: snap.id });
    expect(fork.status).toBe(202);
    const forkToken = creates(t).at(-1)!.hangar!.token;
    // Told a snapshot is coming, so its restore step waits for it; a plain create is not.
    expect([creates(t).at(-1)!.hangar!.restore, creates(t).at(-2)!.hangar!.restore]).toEqual([true, undefined]);
    expect((await t.env(forkToken)("GET", "/v1/environment/snapshot")).buffer.toString()).toBe("x");
    // Deleting a snapshot is the owner's.
    expect((await t.bob("DELETE", `/v1/snapshots/${snap.id}`)).status).toBe(404);
    expect((await t.alice("DELETE", `/v1/snapshots/${snap.id}`)).status).toBe(200);
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${env.envId}/snapshots`)).body.items).toEqual([]);

    const off = await setup({ enabled: false });
    const plain = (await off.alice<Environment>("POST", "/v1/environments", { template: "default" })).body;
    // Without snapshots (and without forges, networks or workload identity) environments get no credential at all.
    expect(creates(off).at(-1)!.hangar).toBeUndefined();
    expect((await off.alice("POST", "/v1/environments", { template: "default", restoreFrom: "snap-x" })).status).toBe(403);
  });

  it("a token's limits reach a deleted environment's snapshots too: listed, restored from and deleted only within them", async () => {
    const t = await setup();
    const personal = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", name: "personal" })).body;
    const snap = (await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=manual", Buffer.from("secret"))).json() as { id: string };
    expect((await t.alice("DELETE", `/v1/environments/${personal.envId}`)).status).toBe(200);
    const made = await t.alice<{ token: string }>("POST", "/v1/me/tokens", { name: "ci", scopes: ["envs:create", "envs:read", "snapshots:write"], limits: { name: "ci-*" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const ci = api(t.url, made.body.token);

    // Outside the token's limits, the deleted environment and its snapshots read as not there.
    expect((await ci<Items<unknown>>("GET", "/v1/environments:resumable")).body.items).toEqual([]);
    const restored = await ci<{ error?: { path?: string } }>("POST", "/v1/environments", { template: "default", name: "ci-1", restoreFrom: snap.id });
    expect([restored.status, restored.body.error?.path]).toEqual([404, "restoreFrom"]);
    expect((await ci("DELETE", `/v1/snapshots/${snap.id}`)).status).toBe(404);
    // The user's own session still has them.
    expect((await t.alice<Items<unknown>>("GET", "/v1/environments:resumable")).body.items).toHaveLength(1);
    expect((await t.alice<Items<Snapshot>>("GET", `/v1/environments/${personal.envId}/snapshots`)).body.items.map((s) => s.id)).toEqual([snap.id]);

    // Within them, all three work.
    const ciEnv = (await ci<Environment>("POST", "/v1/environments", { template: "default", name: "ci-2" })).body;
    const ciSnap = (await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=manual", Buffer.from("ci"))).json() as { id: string };
    await t.alice("DELETE", `/v1/environments/${ciEnv.envId}`);
    expect((await ci<Items<{ environment: Environment }>>("GET", "/v1/environments:resumable")).body.items.map((r) => r.environment.envId)).toEqual([ciEnv.envId]);
    expect((await ci("POST", "/v1/environments", { template: "default", name: "ci-3", restoreFrom: ciSnap.id })).status).toBe(202);
    // Once ci-3 has restored it (until then a delete is refused, so it does not start empty).
    expect((await t.env(creates(t).at(-1)!.hangar!.token)("GET", "/v1/environment/snapshot")).buffer.toString()).toBe("ci");
    expect((await ci("DELETE", `/v1/snapshots/${ciSnap.id}`)).status).toBe(200);
  });

  it("end to end with the bundle: take and upload in one environment, resume, download and apply in the next", async () => {
    const t = await setup();
    const env = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", runtimes: ["echo"] })).body;
    const access = { url: t.url, token: creates(t).at(-1)!.hangar!.token };
    const home = mkdtempSync(join(tmpdir(), "hangar-e2e-home-"));
    mkdirSync(join(home, ".t3"));
    writeFileSync(join(home, ".t3", "state.db"), "thread history");
    const { archive } = await takeSnapshot({ envId: env.envId, home, paths: ["~/.t3"], maxSize: "1mb", scratch: join(home, ".scratch") });
    await uploadSnapshot(access, archive, "pause");
    await t.alice("DELETE", `/v1/environments/${env.envId}`);

    const resumed = (await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {})).body;
    const next = { url: t.url, token: creates(t).at(-1)!.hangar!.token };
    const downloaded = await downloadSnapshot(next);
    expect(downloaded).toEqual(archive);
    const fresh = mkdtempSync(join(tmpdir(), "hangar-e2e-fresh-"));
    expect(await applySnapshot(downloaded!, { home: fresh, paths: ["~/.t3"], scratch: join(fresh, ".scratch"), log: () => {} })).toEqual({ paths: ["~/.t3"], wip: false });
    expect(readFileSync(join(fresh, ".t3", "state.db"), "utf8")).toBe("thread history");
    expect(resumed.envId).not.toBe(env.envId);
  });

  it("resumes a deleted environment as it was made: from its resolved spec, without the repo's own config when it was made without", async () => {
    const reads: string[] = [];
    const t = await setup({ repoReader: { read: async (repo) => (reads.push(repo.url), { path: ".devcontainer/devcontainer.json", text: '{ "image": "registry.internal/repo:1" }' }) } });
    const make = async (useRepoConfig: boolean) => {
      const made = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", repo: { url: "https://git.internal/a.git" }, useRepoConfig })).body;
      await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=pause", Buffer.from("work"));
      await t.alice("DELETE", `/v1/environments/${made.envId}`);
      return made;
    };
    const without = await make(false);
    expect(reads).toEqual([]);
    expect((await t.alice("POST", `/v1/environments/${without.envId}:resume`, {})).status).toBe(202);
    expect(reads).toEqual([]);
    const withConfig = await make(true);
    const resumed = await t.alice<Environment & { spec: { image: string } }>("POST", `/v1/environments/${withConfig.envId}:resume`, {});
    expect(resumed.status).toBe(202);
    // Read once, at its create: the resume is made from the spec that resolved to, the repo's image included.
    expect(reads).toEqual(["https://git.internal/a.git"]);
    expect(resumed.body.spec.image).toBe("registry.internal/repo:1");
  });

  it("resumes what a deleted environment ran: a template that locks its runtimes, and rows from before control was stored", async () => {
    const templates = new Map<string, Template>([
      ...testTemplates(),
      ["kiosk", { name: "kiosk", spec: { image: "registry.internal/base:1", customizations: { hangar: { runtimes: ["t3-server"], locked: ["runtimes"] } } } }],
    ]);
    const t = await setup({ templates });
    const names = (env: { runtimes: { name: string }[] }) => env.runtimes.map((r) => r.name);
    /** Create, upload a snapshot as the bundle would, delete; `stored` rewrites the row's runtimes as an older broker stored them. */
    const made = async (body: object, stored?: { name: string }[]) => {
      const env = (await t.alice<Environment>("POST", "/v1/environments", body)).body;
      await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=pause", Buffer.from("work"));
      if (stored) await t.broker.store.db.query("update environments set runtimes = $1::jsonb where env_id = $2", [JSON.stringify(stored), env.envId]);
      await t.alice("DELETE", `/v1/environments/${env.envId}`);
      return env;
    };
    const resume = async (env: Environment) => {
      const resumed = await t.alice<Environment>("POST", `/v1/environments/${env.envId}:resume`, {});
      expect(resumed.status, JSON.stringify(resumed.body)).toBe(202);
      return { env: resumed.body, sent: (creates(t).at(-1)!.runtimes ?? []).map((r) => r.name) };
    };

    // The locked template: the resume asks for what it ran, which the lock allows (it was refused when re-resolved).
    const kiosk = await resume(await made({ template: "kiosk" }));
    expect([names(kiosk.env), kiosk.sent]).toEqual([["control", "t3-server"], ["control", "t3-server"]]);

    // Before every row stored control: a create that named no runtime stored [] and ran control alone; one that
    // named echo stored [echo] and ran control and echo. Each resumes to that, not to today's default set.
    const bare = await resume(await made({ template: "default" }, []));
    expect([names(bare.env), bare.sent]).toEqual([["control"], ["control"]]);
    const echo = await resume(await made({ template: "default", runtimes: ["echo"] }, [{ name: "echo" }]));
    expect([names(echo.env), echo.sent]).toEqual([["control", "echo"], ["control", "echo"]]);
    // A row of today's: control and the default set, as stored.
    const today = await resume(await made({ template: "default" }));
    expect(names(today.env)).toEqual(["control", "agents"]);
  });

  it("keeps useRepoConfig through a recreate, and refuses a repo URL with a credential in it", async () => {
    const reads: string[] = [];
    const t = await setup({ repoReader: { read: async (repo) => (reads.push(repo.url), undefined) } });
    const made = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", repo: { url: "https://git.internal/a.git" }, useRepoConfig: false })).body;
    await t.alice("DELETE", `/v1/environments/${made.envId}`);
    const again = (await t.alice<Environment>("POST", `/v1/environments/${made.envId}:recreate`)).body;
    expect((await t.broker.store.getEnv(again.envId))!.useRepoConfig).toBe(false);

    const refused = await t.alice<{ error: { code: string; path: string; message: string } }>("POST", "/v1/environments", { template: "default", repo: { url: "https://alice:glpat-s3cr3t@git.internal/a.git" } });
    expect([refused.status, refused.body.error.code, refused.body.error.path]).toEqual([400, "invalid_spec", "repo.url"]);
    expect(refused.body.error.message).not.toContain("glpat-s3cr3t");
    // Wherever the URL comes from: here a spec given whole, which no request field carries. And the check says so too.
    const whole = { template: "default", spec: { customizations: { hangar: { repo: { url: "https://alice:glpat-s3cr3t@git.internal/a.git" } } } } };
    const fromSpec = await t.alice<{ error: { code: string; path: string } }>("POST", "/v1/environments", whole);
    expect([fromSpec.status, fromSpec.body.error.code, fromSpec.body.error.path]).toEqual([400, "invalid_spec", "repo.url"]);
    const checked = await t.alice<{ error?: { code: string; path?: string } }>("POST", "/v1/specs:check", whole);
    expect(checked.body.error).toMatchObject({ code: "invalid_spec", path: "repo.url" });
    expect(reads).toEqual([]);
  });

  it("resumes an environment whose stored repo URL has a credential, without it", async () => {
    const reads: string[] = [];
    const t = await setup({ repoReader: { read: async (repo) => (reads.push(repo.url), undefined) } });
    const made = (await t.alice<Environment>("POST", "/v1/environments", { template: "default", repo: { url: "https://git.internal/a.git" } })).body;
    // As stored before such URLs were refused.
    const row = (await t.broker.store.getEnv(made.envId))!;
    await t.broker.store.db.query("update environments set spec = $2 where env_id = $1", [made.envId, JSON.stringify({ ...row.spec, customizations: { ...row.spec.customizations, hangar: { ...row.spec.customizations.hangar, repo: { url: "https://alice:glpat-s3cr3t@git.internal/a.git" } } } })]);
    await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=pause", Buffer.from("work"));
    // Never shown with it, in the environment or its spec.
    const shown = await t.alice<Environment & { spec: unknown }>("GET", `/v1/environments/${made.envId}`);
    expect(JSON.stringify(shown.body)).not.toContain("glpat-s3cr3t");
    expect(shown.body.repo?.url).toBe("https://git.internal/a.git");
    await t.alice("DELETE", `/v1/environments/${made.envId}`);
    expect(JSON.stringify((await t.alice("GET", "/v1/environments?deleted=1")).body)).not.toContain("glpat-s3cr3t");
    expect((await t.alice("POST", `/v1/environments/${made.envId}:resume`, {})).status).toBe(202);
    expect(reads.at(-1)).toBe("https://git.internal/a.git");
    // A recreate of it is made without it.
    const again = (await t.alice<Environment>("POST", `/v1/environments/${made.envId}:recreate`)).body;
    expect(JSON.stringify((await t.broker.store.getEnv(again.envId))!.spec)).not.toContain("glpat-s3cr3t");
  });

  it("keeps an ssh repo URL's user name through views, a snapshot resume and a recreate", async () => {
    const reads: string[] = [];
    const t = await setup({ repoReader: { read: async (repo) => (reads.push(repo.url), undefined) } });
    const url = "ssh://git@github.com/acme/app.git";
    const made = (await t.alice<Environment & { spec: { customizations: { hangar: { repo: { url: string } } } } }>("POST", "/v1/environments", { template: "default", repo: { url } })).body;
    expect([made.repo?.url, made.spec.customizations.hangar.repo.url]).toEqual([url, url]);
    await t.env(creates(t).at(-1)!.hangar!.token)("PUT", "/v1/environment/snapshot?reason=pause", Buffer.from("work"));
    await t.alice("DELETE", `/v1/environments/${made.envId}`);
    const resumed = await t.alice<Environment>("POST", `/v1/environments/${made.envId}:resume`, {});
    expect([resumed.status, resumed.body.repo?.url, reads.at(-1)]).toEqual([202, url, url]);
    const again = (await t.alice<Environment>("POST", `/v1/environments/${made.envId}:recreate`)).body;
    expect((await t.broker.store.getEnv(again.envId))!.spec.customizations.hangar.repo?.url).toBe(url);
  });
});

