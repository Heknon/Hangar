import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Policy, type AgentEnrollment, type Environment, type Snapshot } from "@islet/protocol";
import { inProcessClient } from "@islet/provider-kit";
import { memoryProvider } from "@islet/provider-memory";
import { silentLogger } from "@islet/telemetry";
import { enroll, startAgent } from "../agent/agent.ts";
import { AgentPolicy, type AgentSnapshotsConfig } from "../agent/config.ts";
import { agentSnapshotStore, STORE_ID_FILE } from "../agent/snapshots.ts";
import { AgentState } from "../agent/state.ts";
import { spyClient, tempDir, testBroker, testPolicy, TOKENS } from "../testkit.ts";

/**
 * Light snapshots on an agent (docs/agent.md, "Snapshots"): an environment on an agent with a store puts its archive
 * there, through its agent, and the control plane records only the id, size, digest and store. Two agents with one
 * store (the same directory on one host) share it: a move, a fork and the resume of a deleted environment across
 * their providers restore from it. What cannot restore is refused up front, saying what to configure.
 */

setDefaultTimeout(60_000);
const AGENTS = { pollWaitSeconds: 1, pollIntervalMs: 50, offlineAfterSeconds: 5, leaseSeconds: 2, backgroundWaitSeconds: 1 };
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
});

const memory = () => spyClient(inProcessClient(memoryProvider({ readyAfterMs: 0 })));
type Spy = ReturnType<typeof memory>;
/** The access the latest create (or resume) on `spy` gave the environment. */
const accessIn = (spy: Spy, verb: "create" | "resume" = "create") => (spy.calls.filter((c) => c.verb === verb).at(-1)!.request as { islet: { url: string; token: string; snapshotUrl?: string; restore?: boolean } }).islet;
const digest = (body: string) => `sha256:${createHash("sha256").update(body).digest("hex")}`;

async function setup(config: Record<string, unknown> = {}, own = true) {
  const local = memory();
  const t = await testBroker({ config: { agents: AGENTS, ...config }, providers: own ? { local } : {}, policy: Policy.parse({ ...testPolicy({ running: 20, total: 40 }), snapshots: { enabled: true, keep: 3 } }) });
  closers.push(t.close);
  /** The latest access `spy` gave, with the control plane at the URL this test reaches it on. */
  const accessOf = (spy: Spy, verb: "create" | "resume" = "create") => ({ ...accessIn(spy, verb), url: t.url });
  return { ...t, local, alice: t.as(TOKENS.alice), accessOf };
}
type T = Awaited<ReturnType<typeof setup>>;

/** One of alice's agents running `provider` (the memory provider) and, with `store`, a snapshot store. */
async function agentWith(t: T, provider: string, store?: AgentSnapshotsConfig["store"], extra: Partial<AgentSnapshotsConfig> = {}) {
  const dir = tempDir();
  const state = new AgentState(join(dir, "state"));
  const created = await t.alice<AgentEnrollment>("POST", "/v1/agents/enrollments", {});
  const credential = await enroll({ controlPlane: t.url, token: created.body.token, name: `${provider}-agent`, version: "test" });
  state.saveCredential(credential);
  const spy = memory();
  const agent = await startAgent({
    controlPlane: t.url,
    state,
    credential,
    providers: { [provider]: spy },
    ...(store ? { snapshots: { listen: { host: "127.0.0.1", port: 0 }, store, ...extra } } : {}),
    policy: AgentPolicy.parse({}),
    auditPath: join(dir, "audit.jsonl"),
    version: "test",
    logger: silentLogger,
  });
  closers.push(() => agent.close());
  return { agent, spy, credential };
}

/** What an environment's init does: PUT its archive to where its access says, with its credential. */
async function put(access: { url: string; token: string; snapshotUrl?: string }, body: string, reason = "periodic") {
  const response = await fetch(`${access.snapshotUrl ?? access.url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${access.token}` }, body });
  return { status: response.status, body: (await response.json()) as Snapshot & { error?: { code: string; message: string } } };
}

/** What an environment's restore step does: GET where its access says. */
async function get(access: { url: string; token: string; snapshotUrl?: string }) {
  const response = await fetch(`${access.snapshotUrl ?? access.url}/v1/environment/snapshot`, { headers: { authorization: `Bearer ${access.token}` } });
  return response.status === 200 ? await response.text() : `HTTP ${response.status}`;
}

async function until<V>(what: string, check: () => Promise<V | undefined>, ms = 20_000): Promise<V> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

describe("light snapshots in an agent's store", () => {
  it("go to the agent's store, never through the control plane, and move, fork and resume across two agents with one store", async () => {
    const t = await setup();
    const shared = tempDir();
    const a = await agentWith(t, "ma", { name: "shared", filesystem: { dir: shared } });
    const b = await agentWith(t, "mb", { name: "shared", filesystem: { dir: shared } });

    // Its access names its agent's endpoint for snapshots, and the control plane for everything else.
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app", provider: "ma" })).body;
    const access = t.accessOf(a.spy);
    expect(access.snapshotUrl).toBe(a.agent.snapshotUrl!);
    expect(accessIn(a.spy).url).toBe(t.broker.config.publicUrl);

    const stored = await put(access, "state of app");
    expect(stored.status).toBe(201);
    expect(stored.body.store).toMatch(/^agent:[0-9a-f]{32}\/shared$/);
    const row = (await t.broker.store.getSnapshot(stored.body.id))!;
    expect([row.size, row.digest]).toEqual([12, digest("state of app")]);
    // In the agent's directory; nothing in the control plane's own store.
    expect(readFileSync(join(shared, row.key), "utf8")).toBe("state of app");
    expect(await (await t.broker.stores.open(undefined))!.get(row.key)).toBeUndefined();
    // The control plane takes no archive of it itself.
    expect((await put({ ...access, snapshotUrl: undefined }, "sent to the control plane")).status).toBe(409);

    // A move to the other agent's provider restores from the shared store, through that agent.
    expect((await t.alice<Environment>("POST", `/v1/environments/${env.envId}:pause`, {})).body.state).toBe("paused");
    const moved = await t.alice("POST", `/v1/environments/${env.envId}:move`, { provider: "mb" });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const onB = t.accessOf(b.spy);
    expect([onB.snapshotUrl, onB.restore]).toEqual([b.agent.snapshotUrl!, true]);
    expect(await get(onB)).toBe("state of app");
    expect((await t.broker.store.getEnv(env.envId))!.restoredFrom).toBe(stored.body.id);

    // A light fork onto the first agent's provider, of it paused: copied within the store by an agent, restored through the other.
    expect((await t.alice<Environment>("POST", `/v1/environments/${env.envId}:pause`, {})).body.state).toBe("paused");
    const fork = await t.alice<{ method: string; environment: Environment }>("POST", `/v1/environments/${env.envId}:fork`, { name: "app-fork", provider: "ma" });
    expect(fork.status, JSON.stringify(fork.body)).toBe(202);
    expect(fork.body.method).toBe("light");
    const forkAccess = t.accessOf(a.spy);
    expect(await get(forkAccess)).toBe("state of app");
    const forkRow = (await t.broker.store.listSnapshots(fork.body.environment.envId))[0]!;
    expect(forkRow.store).toBe(row.store);
    expect(readFileSync(join(shared, forkRow.key), "utf8")).toBe("state of app");

    // Deleted, then brought back from its snapshot: a new environment on the same agent restores it.
    expect((await t.alice("DELETE", "/v1/environments/app-fork")).status).toBe(200);
    const back = await t.alice<Environment>("POST", `/v1/environments/${fork.body.environment.envId}:resume`, {});
    expect(back.status, JSON.stringify(back.body)).toBe(202);
    expect(await get(t.accessOf(a.spy))).toBe("state of app");

    // Deleting a snapshot deletes its archive: the control plane queues it for an agent with the store.
    expect((await t.alice("DELETE", `/v1/snapshots/${stored.body.id}`)).status).toBe(200);
    await until("the archive to go", async () => (existsSync(join(shared, row.key)) ? undefined : true));
  });

  it("refuses up front what cannot restore: an agent's store onto a provider that cannot read it, or an agent with another store", async () => {
    const t = await setup();
    const a = await agentWith(t, "ma", { name: "laptop", filesystem: { dir: tempDir() } });
    const other = await agentWith(t, "mo", { name: "server", filesystem: { dir: tempDir() } });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app", provider: "ma" })).body;
    expect((await put(t.accessOf(a.spy), "state")).status).toBe(201);
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    const creates = t.local.calls.filter((c) => c.verb === "create").length;
    for (const [path, body, on] of [
      [`/v1/environments/${env.envId}:move`, { provider: "local" }, "provider local runs on no agent with that store"],
      [`/v1/environments/${env.envId}:fork`, { name: "elsewhere", provider: "local" }, "provider local runs on no agent with that store"],
      [`/v1/environments/${env.envId}:move`, { provider: "mo" }, "provider mo keeps its snapshots in agent mo-agent's store server"],
      [`/v1/environments/${env.envId}:fork`, { name: "elsewhere", provider: "mo" }, "provider mo keeps its snapshots in agent mo-agent's store server"],
    ] as const) {
      const refused = await t.alice<{ error: { code: string; message: string } }>("POST", path, body);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toContain("agent store laptop");
      expect(refused.body.error.message).toContain(on);
      expect(refused.body.error.message).toContain("use a provider on an agent whose agent.yaml has the same store, or add that bucket to Islet as a store of yours");
    }
    // Nothing was made there, and the environment stayed where it was.
    expect(t.local.calls.filter((c) => c.verb === "create").length).toBe(creates);
    expect(other.spy.calls.filter((c) => c.verb === "create").length).toBe(0);
    expect((await t.alice<Environment>("GET", `/v1/environments/${env.envId}`)).body.provider).toBe("ma");
  });

  it("under agent-only custody: an agent without a store is told what to configure; with one, archive is offered", async () => {
    const t = await setup({ agents: { ...AGENTS, custody: "agent-only" }, providers: {} }, false);
    const bare = await agentWith(t, "bare");
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "plain", provider: "bare" })).body;
    expect(t.accessOf(bare.spy).snapshotUrl).toBeUndefined();
    expect(env.pauseLevels?.map((l) => l.level)).not.toContain("archive");
    const refused = await t.alice<{ error: { code: string; message: string } }>("POST", `/v1/environments/${env.envId}/snapshots`, { name: "one" });
    expect(refused.body.error.code).toBe("policy_denied");
    expect(refused.body.error.message).toContain("add a snapshots section to that agent's agent.yaml");
    // Its environment's own PUT to the control plane is refused too: no archive passes through it.
    expect((await put(t.accessOf(bare.spy), "state")).status).toBe(403);

    const kept = await agentWith(t, "kept", { name: "disk", filesystem: { dir: tempDir() } });
    const env2 = (await t.alice<Environment>("POST", "/v1/environments", { name: "keeps", provider: "kept" })).body;
    expect(env2.pauseLevels?.map((l) => l.level)).toContain("archive");
    expect((await put(t.accessOf(kept.spy), "state")).status).toBe(201);
  });

  it("an org environment on a member's agent: its archives there are pruned, deleted, expired and go with it", async () => {
    const t = await setup();
    const dir = tempDir();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir } });
    expect((await t.alice("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "orgapp", provider: "ma", org: "acme" })).body;
    expect(env.owner).toBe("acme");
    const access = t.accessOf(a.spy);
    const files = () => readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".tar.gz")).length;
    // keep (3): the fourth put prunes the oldest, in alice's agent's store.
    for (let i = 0; i < 4; i++) expect((await put(access, `org state ${i}`)).status).toBe(201);
    expect(await t.broker.store.listSnapshots(env.envId)).toHaveLength(3);
    await until("the pruned archive to go", async () => (files() === 3 ? true : undefined));
    // Deleted by an owner of the org.
    const oldest = (await t.broker.store.listSnapshots(env.envId)).sort((x, y) => x.createdAt.localeCompare(y.createdAt))[0]!;
    const deleted = await t.alice("DELETE", `/v1/snapshots/${oldest.id}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    await until("the deleted archive to go", async () => (files() === 2 ? true : undefined));
    // Past retention, beyond keep: expired.
    expect((await put(access, "org state 4")).status).toBe(201);
    const newest = (await t.broker.store.listSnapshots(env.envId))[0]!;
    const aged = { id: "snap-orgagedxxxxx", key: newest.key.replace(newest.id, "snap-orgagedxxxxx") };
    writeFileSync(join(dir, aged.key), "aged");
    await t.broker.store.insertSnapshot({ id: aged.id, envId: env.envId, owner: newest.owner, key: aged.key, size: 4, reason: "periodic", createdAt: new Date(Date.now() - 90 * 86_400_000).toISOString(), store: newest.store });
    expect(await t.broker.snapshots.prune()).toEqual([aged.id]);
    await until("the expired archive to go", async () => (existsSync(join(dir, aged.key)) ? undefined : true));
    // A named one goes with its environment.
    const named = await put(access, "org named");
    await t.broker.store.db.query("update snapshots set name = 'keepme' where id = $1", [named.body.id]);
    const key = (await t.broker.store.getSnapshot(named.body.id))!.key;
    expect(existsSync(join(dir, key))).toBe(true);
    expect((await t.alice("DELETE", `/v1/environments/${env.envId}`)).status).toBeLessThan(300);
    expect(await t.broker.store.getSnapshot(named.body.id)).toBeUndefined();
    await until("the named archive to go", async () => (existsSync(join(dir, key)) ? undefined : true));
    // Its automatic ones stay for the retention period after it is deleted, then expire.
    const left = await t.broker.store.listSnapshots(env.envId);
    expect(left.length).toBeGreaterThan(0);
    await t.broker.store.db.query("update environments set deleted_at = $2 where env_id = $1", [env.envId, new Date(Date.now() - 90 * 86_400_000).toISOString()]);
    expect((await t.broker.snapshots.prune()).sort()).toEqual(left.map((r) => r.id).sort());
    await until("the expired archives to go", async () => (files() === 0 ? true : undefined));
  });

  it("a directory store is one place only where its directory is: the same path on a cloned machine is another (r2)", async () => {
    const dir = tempDir();
    const place = () => agentSnapshotStore({ name: "disk", filesystem: { dir } }).info.location;
    const first = place();
    // Read again (another agent on this host, or a restart): the id the directory holds.
    expect(place()).toBe(first);
    expect(readFileSync(join(dir, STORE_ID_FILE), "utf8").trim()).toMatch(/^[0-9a-f]{32}$/);
    // Another machine with the same host name and the same path has its own directory there: another place.
    rmSync(dir, { recursive: true });
    expect(place()).not.toBe(first);
    // A copy of the directory, id and all, is that place's archives: still one place.
    const copy = tempDir();
    cpSync(dir, copy, { recursive: true });
    expect(agentSnapshotStore({ name: "disk", filesystem: { dir: copy } }).info.location).toBe(place());
    // Garbage where the id goes is refused, never taken as a place.
    writeFileSync(join(dir, STORE_ID_FILE), "not an id");
    expect(place).toThrow(/does not hold a store id/);

    // Two places are refused up front for a move, rather than restored from a store that does not hold the archive
    // (with the location of host name and path, cloned machines counted as one, and the restore answered 410).
    const t = await setup();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir: tempDir() } });
    await agentWith(t, "mb", { name: "disk", filesystem: { dir: tempDir() } });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "app", provider: "ma" })).body;
    expect((await put(t.accessOf(a.spy), "state")).status).toBe(201);
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    const refused = await t.alice<{ error: { message: string } }>("POST", `/v1/environments/${env.envId}:move`, { provider: "mb" });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain("use a provider on an agent whose agent.yaml has the same store");
  });

  it("a restore of a snapshot the agent's store does not hold is fetched from the control plane (custody broker)", async () => {
    const t = await setup();
    // A snapshot of an environment on the control plane's own provider, in its own store.
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "here", provider: "local" })).body;
    const local = t.accessOf(t.local);
    expect(local.snapshotUrl).toBeUndefined();
    expect((await put(local, "made here")).status).toBe(201);
    await t.alice("POST", `/v1/environments/${env.envId}:pause`, {});
    const laptop = tempDir();
    const a = await agentWith(t, "ma", { name: "laptop", filesystem: { dir: laptop } });
    const fork = await t.alice<{ environment: Environment }>("POST", `/v1/environments/${env.envId}:fork`, { name: "there", provider: "ma" });
    expect(fork.status, JSON.stringify(fork.body)).toBe(202);
    // Its copy stays where the control plane keeps archives; the agent fetches it from there.
    expect((await t.broker.store.listSnapshots(fork.body.environment.envId))[0]!.store).toBe("filesystem");
    expect(await get(t.accessOf(a.spy))).toBe("made here");
    // Nothing was put in the agent's store.
    expect(readdirSync(laptop)).toEqual([STORE_ID_FILE]);
  });
});

describe("the agent's snapshot endpoint (r2)", () => {
  it("streams an archive in and out: memory stays bounded for one of 192 MB", async () => {
    const t = await setup();
    const dir = tempDir();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir } });
    await t.alice<Environment>("POST", "/v1/environments", { name: "big", provider: "ma" });
    const access = t.accessOf(a.spy);
    const MB = 1024 * 1024;
    const total = 192;
    // Written to a file and sent and read by curl, so only the agent's side is in this process.
    const file = join(tempDir(), "archive");
    const out = Bun.file(file).writer();
    const hash = createHash("sha256");
    for (let i = 0; i < total; i++) {
      const chunk = randomBytes(MB);
      hash.update(chunk);
      out.write(chunk);
    }
    await out.end();
    const expected = `sha256:${hash.digest("hex")}`;
    const curl = async (...args: string[]) => {
      const proc = Bun.spawn(["curl", "-sS", "-w", "\n%{http_code}", "-H", `authorization: Bearer ${access.token}`, ...args], { stdout: "pipe", stderr: "inherit" });
      const text = await new Response(proc.stdout).text();
      await proc.exited;
      return text;
    };
    Bun.gc(true);
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    // What is held, not garbage waiting for the collector: collected before each sample.
    const sampler = setInterval(() => {
      Bun.gc(true);
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 50);
    try {
      const stored = await curl("-T", file, `${access.snapshotUrl}/v1/environment/snapshot?reason=periodic`);
      expect(stored.endsWith("\n201"), stored).toBe(true);
      const row = (await t.broker.store.getSnapshot((JSON.parse(stored.slice(0, stored.lastIndexOf("\n"))) as Snapshot).id))!;
      expect([row.size, row.digest]).toEqual([total * MB, expected]);
      // Restored as it is read: curl writes it to a file, hashed here afterwards.
      await t.broker.store.db.query("update environments set restore_from = $2 where env_id = $1", [row.envId, row.id]);
      const back = join(tempDir(), "back");
      const got = await curl("-o", back, `${access.snapshotUrl}/v1/environment/snapshot`);
      expect(got.trim().endsWith("200")).toBe(true);
      clearInterval(sampler);
      const restored = createHash("sha256");
      for await (const part of Bun.file(back).stream()) restored.update(part);
      expect(`sha256:${restored.digest("hex")}`).toBe(expected);
    } finally {
      clearInterval(sampler);
    }
    // Held whole (before), the peak was about 146 MB over the baseline.
    expect(peak - baseline).toBeLessThan(64 * MB);
  });

  it("takes as many archives at once as snapshots.concurrency says, and answers the next 503", async () => {
    const t = await setup();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir: tempDir() } }, { concurrency: 1 });
    await t.alice<Environment>("POST", "/v1/environments", { name: "one", provider: "ma" });
    const access = t.accessOf(a.spy);
    // One upload held open partway.
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(1024));
        await held;
        controller.close();
      },
    });
    const first = fetch(`${access.snapshotUrl}/v1/environment/snapshot?reason=periodic`, { method: "PUT", headers: { authorization: `Bearer ${access.token}` }, body, duplex: "half" } as RequestInit);
    await Bun.sleep(300);
    const second = await put(access, "another");
    expect(second.status).toBe(503);
    expect(second.body.error?.message).toContain("snapshots.concurrency");
    release();
    expect((await first).status).toBe(201);
    expect((await put(access, "after")).status).toBe(201);
  });

  it("puts a bearer among the secrets it redacts only once the control plane took it", async () => {
    const t = await setup();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir: tempDir() } });
    await t.alice<Environment>("POST", "/v1/environments", { name: "one", provider: "ma" });
    const access = t.accessOf(a.spy);
    // A bearer that is text of the refusal: redacted before it was taken, it would hide that text from the answer
    // (and from the agent's logs), so anyone could make the agent hide any text they like.
    const bogus = "environment credential";
    const refused = await put({ ...access, token: bogus }, "state");
    expect([refused.status, refused.body.error?.message]).toEqual([401, "this endpoint takes an environment credential"]);
    expect(await get({ ...access, token: bogus })).toBe("HTTP 401");
    expect((await put(access, "state")).status).toBe(201);
  });

  it("records only a snapshot id a :begin gave this agent for this environment", async () => {
    const t = await setup();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir: tempDir() } });
    await t.alice<Environment>("POST", "/v1/environments", { name: "one", provider: "ma" });
    const one = t.accessOf(a.spy);
    await t.alice<Environment>("POST", "/v1/environments", { name: "two", provider: "ma" });
    const two = t.accessOf(a.spy);
    const agentPost = async (path: string, body: unknown) => {
      const response = await fetch(`${t.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${a.credential.credential}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> & { error?: { message: string } } };
    };
    const record = { reason: "periodic", size: 5, digest: digest("state") };
    // Made up.
    const madeUp = await agentPost("/v1/agent/snapshots", { ...record, token: one.token, snapshotId: "snap-madeupmadeup", ticket: `${Date.now() + 60_000}.abc` });
    expect([madeUp.status, madeUp.body.error?.message]).toEqual([403, "that snapshot id is not one :begin gave this agent for this environment"]);
    // Begun for another environment.
    const begun = await agentPost("/v1/agent/snapshots:begin", { token: two.token, reason: "periodic", size: 5 });
    expect(begun.status).toBe(200);
    const elsewhere = await agentPost("/v1/agent/snapshots", { ...record, token: one.token, snapshotId: begun.body.snapshotId, ticket: begun.body.ticket });
    expect(elsewhere.status).toBe(403);
    // Its own: recorded, once.
    const own = await agentPost("/v1/agent/snapshots", { ...record, token: two.token, snapshotId: begun.body.snapshotId, ticket: begun.body.ticket });
    expect(own.status).toBe(201);
    expect((await agentPost("/v1/agent/snapshots", { ...record, token: two.token, snapshotId: begun.body.snapshotId, ticket: begun.body.ticket })).status).toBeGreaterThanOrEqual(400);
  });

  it("checks every restore against a digest: one recorded without is hashed on its first read, then checked", async () => {
    const t = await setup();
    const dir = tempDir();
    const a = await agentWith(t, "ma", { name: "disk", filesystem: { dir } });
    const env = (await t.alice<Environment>("POST", "/v1/environments", { name: "one", provider: "ma" })).body;
    const access = t.accessOf(a.spy);
    const stored = await put(access, "the state");
    await t.broker.store.db.query("update snapshots set digest = null where id = $1", [stored.body.id]);
    await t.broker.store.db.query("update environments set restore_from = $2 where env_id = $1", [env.envId, stored.body.id]);
    expect(await get(access)).toBe("the state");
    expect((await t.broker.store.getSnapshot(stored.body.id))!.digest).toBe(digest("the state"));
    // Changed in the store since: cut short, never handed over whole.
    const key = (await t.broker.store.getSnapshot(stored.body.id))!.key;
    writeFileSync(join(dir, key), "the stale");
    expect(await get(access).catch(() => "cut short")).not.toBe("the stale");
  });
});
