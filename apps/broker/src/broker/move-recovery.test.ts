import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { Policy, type Environment } from "@hangar/protocol";
import { inProcessClient, type ProviderClient } from "@hangar/provider-kit";
import { memoryProvider } from "@hangar/provider-memory";
import { silentLogger } from "@hangar/telemetry";
import { startBroker } from "../server.ts";
import { api, readAudit, removeContainers, spyClient, startPostgresContainer, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "../testkit.ts";
import { postgresDb } from "./db.ts";

/**
 * A broker killed at each step of a move (review round 2, rv-w6-4b-r2): whoever holds the lease next settles it, and
 * never deletes the only copy. On PGlite, and on a real Postgres server when Docker can run one. The crash points:
 * P1 before the pause reaches the source; P2 after the row switched, the target's create hung; P2b the record says
 * creating, the row is still on the source; P3 after the target's create; P4 during the source's delete; P5 the
 * target failed and the rollback's resume of the source hung; R two brokers recovering at once; D the user deletes
 * it after the crash; M a second move after the crash. Then a move whose old copy is still to delete (O1-O3).
 */
setDefaultTimeout(60_000);
const KEY = randomBytes(32).toString("base64");
const PG_NAME = `hangar-test-move-pg-${process.pid}`;
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const policy = () => Policy.parse({ ...testPolicy({ running: 50, total: 50 }), snapshots: { enabled: true } });

type Db = ReturnType<typeof testDb>;
interface Backend {
  name: string;
  /** A fresh database: how each broker gets a handle on it, and the config that names it. */
  fresh(): Promise<{ make: () => Db; extra: Record<string, unknown>; shared: boolean }>;
}
const pglite: Backend = {
  name: "pglite",
  fresh: async () => {
    const db = testDb();
    return { make: () => db, extra: {}, shared: true };
  },
};
let pgUrl = "";
const postgres: Backend = {
  name: "postgres",
  fresh: async () => {
    const name = `mv_${randomBytes(6).toString("hex")}`;
    const admin = postgresDb(pgUrl, { max: 1 });
    await admin.query(`create database ${name}`);
    await admin.close();
    const url = pgUrl.replace(/\/[^/]*$/, `/${name}`);
    return { make: () => postgresDb(url) as unknown as Db, extra: { database: { url }, encryptionKey: KEY }, shared: false };
  },
};

type Hook = { on: string | undefined; hits: number; fail?: string | undefined };
/** A memory provider named `name` that hangs on `hook.on` (`<name>.<verb>`) and fails on `hook.fail`. */
function hooked(name: string, hook: Hook, onPause?: () => Promise<void>) {
  const inner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
  const client: ProviderClient = {
    description: inner.description,
    call: (async (verb: string, request: unknown) => {
      if (hook.on === `${name}.${verb}`) {
        hook.hits++;
        return new Promise(() => {});
      }
      if (hook.fail === `${name}.${verb}`) throw new Error("target refused");
      if (verb === "pause" && onPause) await onPause();
      return inner.call(verb as never, request as never);
    }) as ProviderClient["call"],
  };
  return { inner, spy: spyClient(client) };
}
type Hooked = ReturnType<typeof hooked>;
const latestToken = (spy: Hooked["spy"]) =>
  (spy.calls.filter((c) => (c.verb === "create" || c.verb === "resume") && (c.request as { hangar?: unknown }).hangar).at(-1)!.request as { hangar: { token: string } }).hangar.token;
async function upload(url: string, credential: string, reason: string, body: string) {
  const response = await fetch(`${url}/v1/environment/snapshot?reason=${reason}`, { method: "PUT", headers: { authorization: `Bearer ${credential}`, "content-type": "application/gzip" }, body });
  expect(response.status).toBe(201);
}
const where = (inner: ProviderClient, envId: string) => inner.call("status", { envId }).then((s) => (s as { state: string }).state, (e: { code: string }) => `gone (${e.code})`);
const closing = (broker: { close(): Promise<void> }) => broker.close().catch(() => undefined);

for (const backend of [pglite, postgres]) {
  describe.skipIf(backend === postgres && !dockerOk)(`on ${backend.name}`, () => {
    if (backend === postgres) {
      beforeAll(async () => {
        pgUrl = await startPostgresContainer(PG_NAME);
      }, 120_000);
      afterAll(() => removeContainers(PG_NAME));
    }

    describe(`a broker killed mid-move, on ${backend.name}`, () => {
      /** alice's environment on a, running; a move to c hangs (or fails) where asked. Then a second broker, 5 minutes on. */
      async function crashed(opts: { hangOn: string; fail?: string }) {
        const hook: Hook = { on: undefined, hits: 0 };
        const box = { url: "" };
        // As an environment's control runtime does when it stops: a light snapshot, with its credential.
        const a: Hooked = hooked("a", hook, async () => upload(box.url, latestToken(a.spy), "stop", "written-before-the-pause"));
        const c = hooked("c", hook);
        const { make, extra, shared } = await backend.fresh();
        const dataDir = tempDir();
        const options = { db: make(), providers: { a: a.spy, c: c.spy }, policy: policy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger } as const;
        const first = await startBroker(testConfig(dataDir, extra), options);
        box.url = first.url;
        const env = (await api(first.url, TOKENS.alice)<{ envId: string }>("POST", "/v1/environments", { name: "crashy", provider: "a" })).body.envId;
        await upload(first.url, latestToken(a.spy), "manual", "older");
        hook.on = opts.hangOn;
        hook.fail = opts.fail;
        void api(first.url, TOKENS.alice)("POST", `/v1/environments/${env}:move`, { provider: "c" }).catch(() => undefined);
        const deadline = Date.now() + 15_000;
        while (hook.hits === 0) {
          if (Date.now() > deadline) throw new Error(`the move never reached ${opts.hangOn}`);
          await Bun.sleep(20);
        }
        hook.on = undefined;
        hook.fail = undefined;
        const clock = Date.now() + 5 * 60_000;
        const next = async () => {
          const broker = await startBroker(testConfig(dataDir, extra), { ...options, db: shared ? options.db : make(), now: () => clock });
          box.url = broker.url;
          return broker;
        };
        return { a, c, env, first, next, dataDir };
      }
      type Crashed = Awaited<ReturnType<typeof crashed>>;
      async function after(s: Crashed, broker: Awaited<ReturnType<typeof startBroker>>) {
        const row = (await broker.broker.store.getEnv(s.env))!;
        return {
          provider: row.provider,
          move: row.move?.phase ?? null,
          a: await where(s.a.inner, s.env),
          c: await where(s.c.inner, s.env),
          settled: readAudit(s.dataDir).filter((e) => e.action === "move.settle").map((e) => e.result),
        };
      }

      it("P1 before the pause reached the source: rolled back, the source runs", async () => {
        const s = await crashed({ hangOn: "a.pause" });
        const second = await s.next();
        try {
          await second.broker.recover();
          expect(await after(s, second)).toEqual({ provider: "a", move: null, a: "ready", c: "gone (not_found)", settled: ["rollback"] });
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("P2 the row on the target, its create hung: rolled back, the target deleted, the source runs", async () => {
        const s = await crashed({ hangOn: "c.create" });
        const second = await s.next();
        try {
          await second.broker.recover();
          expect(await after(s, second)).toEqual({ provider: "a", move: null, a: "ready", c: "gone (not_found)", settled: ["rollback"] });
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("P2b the record says creating, the row is still on the source: the source is not deleted, and runs", async () => {
        const s = await crashed({ hangOn: "a.pause" });
        // As a broker that died between writing `creating` and switching the row leaves it.
        const row = (await s.first.broker.store.getEnv(s.env))!;
        const snapshots = await s.first.broker.snapshots.list(s.env);
        await s.first.broker.store.setMove(s.env, { ...row.move!, phase: "creating", snapshot: snapshots[0]!.id });
        await s.first.broker.store.setState(s.env, "paused");
        await s.a.inner.call("pause", { envId: s.env });
        const second = await s.next();
        try {
          await second.broker.recover();
          expect(await after(s, second)).toEqual({ provider: "a", move: null, a: "ready", c: "gone (not_found)", settled: ["rollback"] });
          expect(s.a.spy.calls.filter((call) => call.verb === "delete")).toEqual([]);
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("P3 after the target's create, the target ready: forward, the old copy deleted", async () => {
        const s = await crashed({ hangOn: "c.status" });
        const second = await s.next();
        try {
          await second.broker.recover();
          expect(await after(s, second)).toEqual({ provider: "c", move: null, a: "gone (not_found)", c: "ready", settled: ["forward"] });
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("P4 during the old copy's delete: recovery deletes it, the moved one stays", async () => {
        const s = await crashed({ hangOn: "a.delete" });
        const second = await s.next();
        try {
          const seen = await api(second.url, TOKENS.alice)<Environment>("GET", `/v1/environments/${s.env}`);
          expect([seen.body.provider, seen.body.state]).toEqual(["c", "ready"]);
          await second.broker.recover();
          expect(await after(s, second)).toMatchObject({ provider: "c", move: null, a: "gone (not_found)", c: "ready" });
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("P5 the target failed and the rollback's resume of the source hung: the source is not deleted, and runs", async () => {
        const s = await crashed({ hangOn: "a.resume", fail: "c.create" });
        const mid = (await s.first.broker.store.getEnv(s.env))!;
        // The rollback put the row back on a, and says it is resuming it.
        expect([mid.provider, mid.move?.phase]).toEqual(["a", "resuming_source"]);
        const second = await s.next();
        try {
          await second.broker.recover();
          expect(await after(s, second)).toMatchObject({ provider: "a", move: null, a: "ready", c: "gone (not_found)" });
          expect(s.a.spy.calls.filter((call) => call.verb === "delete")).toEqual([]);
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("R two brokers recovering at once settle it once", async () => {
        const s = await crashed({ hangOn: "c.create" });
        const b2 = await s.next();
        const b3 = await s.next();
        try {
          await Promise.all([b2.broker.recover(), b3.broker.recover(), b2.broker.recover()]);
          expect(await after(s, b2)).toEqual({ provider: "a", move: null, a: "ready", c: "gone (not_found)", settled: ["rollback"] });
        } finally {
          void closing(s.first);
          await closing(b3);
          await closing(b2);
        }
      });

      it("D the user deletes it after the crash: neither copy is left", async () => {
        const s = await crashed({ hangOn: "c.create" });
        const second = await s.next();
        try {
          expect((await api(second.url, TOKENS.alice)("DELETE", `/v1/environments/${s.env}`)).status).toBe(200);
          await second.broker.recover();
          expect(await after(s, second)).toMatchObject({ a: "gone (not_found)", c: "gone (not_found)" });
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("M a second move after the crash: settled first, then moved, one copy", async () => {
        const s = await crashed({ hangOn: "c.create" });
        const second = await s.next();
        try {
          expect((await api(second.url, TOKENS.alice)("POST", `/v1/environments/${s.env}:move`, { provider: "c" })).status).toBe(200);
          expect(await after(s, second)).toEqual({ provider: "c", move: null, a: "gone (not_found)", c: "ready", settled: ["rollback"] });
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });
    });

    describe(`a move whose old copy is still to delete, on ${backend.name}`, () => {
      /** alice's environment moved from a to c, paused, with a's delete failing: the record says source_delete. */
      async function pending() {
        let clock = Date.parse("2026-12-01T10:00:00Z");
        const failing = { on: false };
        const make = (name: string) => {
          const inner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
          const client: ProviderClient = {
            description: inner.description,
            call: ((verb: string, request: unknown) => (verb === "delete" && failing.on && name === "a" ? Promise.reject(new Error("connection reset")) : inner.call(verb as never, request as never))) as ProviderClient["call"],
          };
          return { inner, spy: spyClient(client) };
        };
        const [a, c, d] = [make("a"), make("c"), make("d")];
        const { make: db, extra, shared } = await backend.fresh();
        const dataDir = tempDir();
        const options = { db: db(), providers: { a: a.spy, c: c.spy, d: d.spy } as Record<string, ProviderClient>, policy: policy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger, now: () => clock };
        const broker = await startBroker(testConfig(dataDir, extra), options);
        /** The same broker's state, started again with only `providers` configured (an operator removed the others). */
        const restart = (providers: Record<string, ProviderClient>) => startBroker(testConfig(dataDir, extra), { ...options, providers, db: shared ? options.db : db() });
        const alice = api(broker.url, TOKENS.alice);
        const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "twohomes", provider: "a" })).body.envId;
        await upload(broker.url, latestToken(a.spy as never), "manual", "work");
        await alice("POST", `/v1/environments/${env}:pause`, {});
        failing.on = true;
        expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "c" })).status).toBe(200);
        expect((await broker.broker.store.getEnv(env))!.move?.phase).toBe("source_delete");
        await alice("POST", `/v1/environments/${env}:pause`, {});
        return { a, c, d, broker, alice, env, failing, dataDir, restart, advance: (ms: number) => (clock += ms) };
      }

      it("O1 deleting it deletes the old copy too", async () => {
        const { a, c, broker, alice, env, failing, advance } = await pending();
        try {
          failing.on = false;
          expect((await alice("DELETE", `/v1/environments/${env}`)).status).toBe(200);
          advance(60 * 60_000);
          await broker.broker.recover();
          expect([await where(a.inner, env), await where(c.inner, env)]).toEqual(["gone (not_found)", "gone (not_found)"]);
        } finally {
          await closing(broker);
        }
      });

      it("O2 a second move deletes the old copy first, or is refused while it cannot", async () => {
        const { a, c, d, broker, alice, env, failing } = await pending();
        try {
          const refused = await alice<{ error: { code: string; message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "d" });
          expect([refused.status, refused.body.error.code]).toEqual([409, "conflict"]);
          expect(refused.body.error.message).toStartWith("twohomes's old copy on a is not deleted yet (connection reset); it moves again once that is done; Hangar tries again at ");
          expect(await where(d.inner, env)).toBe("gone (not_found)");
          failing.on = false;
          expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "d" })).status).toBe(200);
          expect([await where(a.inner, env), await where(c.inner, env), await where(d.inner, env)]).toEqual(["gone (not_found)", "gone (not_found)", "ready"]);
          expect((await broker.broker.store.getEnv(env))!.move).toBeUndefined();
        } finally {
          await closing(broker);
        }
      });

      it("O3 a move back to the old copy's provider says why it waits, then goes once the copy is gone", async () => {
        const { a, c, broker, alice, env, failing } = await pending();
        try {
          const refused = await alice<{ error: { message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "a" });
          expect(refused.status).toBe(409);
          expect(refused.body.error.message).toStartWith("twohomes's old copy on a is not deleted yet (connection reset), so it cannot move back there until it is; Hangar tries again at ");
          failing.on = false;
          expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "a" })).status).toBe(200);
          expect((await broker.broker.store.getEnv(env))!.provider).toBe("a");
          expect([await where(a.inner, env), await where(c.inner, env)]).toEqual(["ready", "gone (not_found)"]);
        } finally {
          await closing(broker);
        }
      });

      it("O4 a user's move is not one of recovery's tries: it does not push the next one back (review round 3)", async () => {
        const { broker, alice, env } = await pending();
        try {
          const before = (await broker.broker.store.getEnv(env))!.move!;
          expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "d" })).status).toBe(409);
          const after = (await broker.broker.store.getEnv(env))!.move!;
          expect([after.attempts, after.retryAt]).toEqual([before.attempts, before.retryAt]);
        } finally {
          await closing(broker);
        }
      });

      it("O5 a dry run deletes nothing: it says the old copy is still to delete (review round 3, N1)", async () => {
        const { a, broker, alice, env, failing } = await pending();
        try {
          failing.on = false;
          const dry = await alice<{ notes: string[] }>("POST", `/v1/environments/${env}:move`, { provider: "d", dryRun: true });
          expect(dry.status).toBe(200);
          expect(dry.body.notes.at(-1)).toBe("Its old copy on a is still to delete: the move deletes it first, and is refused while it cannot.");
          expect(await where(a.inner, env)).toBe("paused");
          expect((await broker.broker.store.getEnv(env))!.move?.phase).toBe("source_delete");
          expect(a.spy.calls.filter((call) => call.verb === "delete")).toHaveLength(1);
        } finally {
          await closing(broker);
        }
      });

      it("O6 a move to the provider it is on is refused as such before the old copy is looked at (review round 3, N2)", async () => {
        const { a, broker, alice, env } = await pending();
        try {
          const same = await alice<{ error: { message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "c" });
          expect([same.status, same.body.error.message]).toEqual([409, expect.stringContaining("twohomes is already on c")]);
          expect(a.spy.calls.filter((call) => call.verb === "delete")).toHaveLength(1);
        } finally {
          await closing(broker);
        }
      });

      it("O7 the old copy's provider is no longer configured: after policy.moves.abandonAfter the copy is abandoned (audited), and it moves again (review rounds 3 and 4, S2/N1)", async () => {
        const { a, c, d, broker, alice, env, dataDir, restart, advance } = await pending();
        // A second environment on c, as if moved there from a the same way, then deleted: its leftover record goes too.
        const other = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "gonetoo", provider: "c" })).body.envId;
        await broker.broker.store.setMove(other, { ...(await broker.broker.store.getEnv(env))!.move! });
        expect((await alice("DELETE", `/v1/environments/${other}`)).status).toBe(200);
        const later = await restart({ c: c.spy, d: d.spy });
        try {
          advance(2 * 3_600_000);
          await later.broker.recover();
          // Missing for the first time: kept, and it says by when.
          const kept = (await later.broker.store.getEnv(env))!.move!;
          expect([kept.phase, kept.missingSince, kept.error]).toEqual(["source_delete", "2026-12-01T12:00:00.000Z", "its provider is not configured; if it is not by 2026-12-02T12:00:00.000Z, Hangar gives the copy up"]);
          expect((await later.broker.store.getEnv(other))!.move?.missingSince).toBe("2026-12-01T12:00:00.000Z");
          expect((await api(later.url, TOKENS.alice)("POST", `/v1/environments/${env}:move`, { provider: "d" })).status).toBe(409);
          expect(readAudit(dataDir).filter((e) => e.action === "move.abandon")).toEqual([]);
          // Still missing a day on: given up.
          advance(24 * 3_600_000);
          await later.broker.recover();
          expect((await later.broker.store.getEnv(other))!.move).toBeUndefined();
          expect((await later.broker.store.getEnv(env))!.move).toBeUndefined();
          const moved = await api(later.url, TOKENS.alice)("POST", `/v1/environments/${env}:move`, { provider: "d" });
          expect(moved.status).toBe(200);
          expect((await later.broker.store.getEnv(env))!.move).toBeUndefined();
          const abandoned = readAudit(dataDir).filter((e) => e.action === "move.abandon");
          expect(abandoned.map((e) => [e.envId, e.result]).sort()).toEqual([[env, "provider a"], [other, "provider a"]].sort());
          // Abandoned, not deleted: it is still on a, for the operator.
          expect(await where(a.inner, env)).toBe("paused");
        } finally {
          void closing(broker);
          await closing(later);
        }
      });

      it("O8 the same for a user's own provider that was removed: its owner is told (review rounds 3 and 4, S2/N1/N3)", async () => {
        const { broker, alice, env, dataDir, advance } = await pending();
        try {
          const record = (await broker.broker.store.getEnv(env))!.move!;
          await broker.broker.store.setMove(env, { ...record, source: { scope: "user", owner: "alice", name: "gone-cluster" }, retryAt: undefined });
          const refused = await alice<{ error: { message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "d" });
          expect([refused.status, refused.body.error.message]).toEqual([409, expect.stringContaining("(its provider is not configured; if it is not by 2026-12-02T10:00:00.000Z, Hangar gives the copy up)")]);
          advance(24 * 3_600_000);
          await broker.broker.recover();
          // Hangar cannot delete it, and nobody else can see it: the environment tells its owner.
          expect((await broker.broker.store.getEnv(env))!.move?.phase).toBe("abandoned");
          const view = await alice<{ problem?: { message: string; retryable: boolean } }>("GET", `/v1/environments/${env}`);
          expect(view.body.problem).toMatchObject({ retryable: false, message: "A move left a copy of it on your provider gone-cluster, which is no longer set up in Hangar, so Hangar cannot delete it; if that copy still runs, delete it there" });
          expect(readAudit(dataDir).filter((e) => e.action === "move.abandon").map((e) => e.result)).toEqual(["user provider gone-cluster"]);
          // Recovery leaves it be; a move goes, and the problem with it.
          await broker.broker.recover();
          expect((await broker.broker.store.getEnv(env))!.move?.phase).toBe("abandoned");
          expect((await alice("POST", `/v1/environments/${env}:move`, { provider: "d" })).status).toBe(200);
          expect((await broker.broker.store.getEnv(env))!.move).toBeUndefined();
          expect((await alice<{ problem?: unknown }>("GET", `/v1/environments/${env}`)).body.problem).toBeUndefined();
        } finally {
          await closing(broker);
        }
      });

      it("AB1 a restart without the old copy's provider (a config typo) only notes it missing; with it back, the copy is deleted, not abandoned (review round 4, N1)", async () => {
        const { a, c, d, broker, env, failing, dataDir, restart, advance } = await pending();
        const typo = await restart({ c: c.spy, d: d.spy });
        let fixed: Awaited<ReturnType<typeof restart>> | undefined;
        try {
          advance(3_600_000);
          await typo.broker.recover();
          const first = (await typo.broker.store.getEnv(env))!.move!;
          expect([first.phase, first.missingSince]).toEqual(["source_delete", "2026-12-01T11:00:00.000Z"]);
          // Pass after pass, missing since the first.
          advance(3_600_000);
          await typo.broker.recover();
          expect((await typo.broker.store.getEnv(env))!.move?.missingSince).toBe("2026-12-01T11:00:00.000Z");
          expect(await where(a.inner, env)).toBe("paused");
          failing.on = false;
          fixed = await restart({ a: a.spy, c: c.spy, d: d.spy });
          advance(3_600_000);
          await fixed.broker.recover();
          expect([(await fixed.broker.store.getEnv(env))!.move, await where(a.inner, env), await where(c.inner, env)]).toEqual([undefined, "gone (not_found)", "paused"]);
          expect(readAudit(dataDir).filter((e) => e.action === "move.abandon")).toEqual([]);
        } finally {
          void closing(broker);
          void closing(typo);
          if (fixed) await closing(fixed);
        }
      });
    });

    describe(`a rolled-back move's target copy, on ${backend.name}`, () => {
      const mint = (url: string, credential: string) => fetch(`${url}/v1/environment/identity-token`, { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify({ audience: "sts.amazonaws.com" }) }).then((r) => r.status);
      const put = (url: string, credential: string, body: string) => fetch(`${url}/v1/environment/snapshot?reason=pause`, { method: "PUT", headers: { authorization: `Bearer ${credential}`, "content-type": "application/gzip" }, body }).then((r) => r.status);

      it("T1 whose delete fails: its credential is revoked at once, its copy is recorded and deleted by recovery (review round 3, S1)", async () => {
        let clock = Date.parse("2026-12-01T10:00:00Z");
        const flags = { failStatus: false, failDelete: false };
        const a = hooked("a", { on: undefined, hits: 0 });
        const cInner = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
        const c = spyClient({
          description: cInner.description,
          call: (async (verb: string, request: { envId?: string }) => {
            if (verb === "status" && flags.failStatus) return { ...(await cInner.call("status", request as never)), state: "failed", message: "boom" };
            if (verb === "delete" && flags.failDelete) throw new Error("connection reset");
            return cInner.call(verb as never, request as never);
          }) as ProviderClient["call"],
        });
        const { make, extra } = await backend.fresh();
        const dataDir = tempDir();
        const broker = await startBroker(testConfig(dataDir, extra), { db: make(), providers: { a: a.spy, c }, policy: policy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger, now: () => clock });
        try {
          const alice = api(broker.url, TOKENS.alice);
          const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "orphan", provider: "a" })).body.envId;
          await upload(broker.url, latestToken(a.spy), "manual", "the-real-work");
          await alice("POST", `/v1/environments/${env}:pause`, {});
          const newest = (await broker.broker.snapshots.list(env))[0]!.id;
          flags.failStatus = true;
          flags.failDelete = true;
          const moved = await alice<{ error: { message: string } }>("POST", `/v1/environments/${env}:move`, { provider: "c" });
          expect([moved.status, moved.body.error.message]).toEqual([503, "orphan did not start on c: boom; it stays where it was"]);
          flags.failStatus = false;
          const targetToken = (c.calls.find((call) => call.verb === "create")!.request as { hangar: { token: string } }).hangar.token;
          // The target's copy is still there, but its credential works no more.
          expect(await where(cInner, env)).toBe("ready");
          expect([await mint(broker.url, targetToken), await put(broker.url, targetToken, "from-the-orphan")]).toEqual([401, 401]);
          expect((await broker.broker.snapshots.list(env))[0]!.id).toBe(newest);
          const row = (await broker.broker.store.getEnv(env))!;
          expect([row.provider, row.state, row.move?.phase, row.move?.error, row.move?.attempts]).toEqual(["a", "paused", "target_delete", "connection reset", 1]);
          const view = await alice<{ problem?: { message: string } }>("GET", `/v1/environments/${env}`);
          expect(view.body.problem?.message).toBe("A move to c was rolled back, but the copy it started there was not deleted yet; Hangar tries again");
          // Recovery deletes it once its time comes.
          flags.failDelete = false;
          clock += 60_000;
          await broker.broker.recover();
          expect([(await broker.broker.store.getEnv(env))!.move, await where(cInner, env), await where(a.inner, env)]).toEqual([undefined, "gone (not_found)", "paused"]);
          // Resumed on a, it gets a credential of its own.
          expect((await alice("POST", `/v1/environments/${env}:resume`, {})).status).toBe(202);
          expect(await mint(broker.url, latestToken(a.spy))).toBe(200);
        } finally {
          await closing(broker);
        }
      });

      it("T2 while it is being made, its uploads are refused, so none can become the environment's snapshot (review round 3, S1)", async () => {
        const hook: Hook = { on: "c.status", hits: 0 };
        const a = hooked("a", hook);
        const c = hooked("c", hook);
        const { make, extra } = await backend.fresh();
        const broker = await startBroker(testConfig(tempDir(), extra), { db: make(), providers: { a: a.spy, c: c.spy }, policy: policy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger });
        try {
          const alice = api(broker.url, TOKENS.alice);
          hook.on = undefined;
          const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "midway", provider: "a" })).body.envId;
          await upload(broker.url, latestToken(a.spy), "manual", "the-real-work");
          await alice("POST", `/v1/environments/${env}:pause`, {});
          hook.on = "c.status";
          void alice("POST", `/v1/environments/${env}:move`, { provider: "c" }).catch(() => undefined);
          for (let i = 0; i < 500 && hook.hits === 0; i++) await Bun.sleep(20);
          const targetToken = latestToken(c.spy);
          expect((await broker.broker.store.getEnv(env))!.move?.phase).toBe("creating");
          expect(await put(broker.url, targetToken, "from-the-target")).toBe(409);
          expect((await broker.broker.snapshots.list(env)).map((s) => s.reason)).toEqual(["manual"]);
        } finally {
          await closing(broker);
        }
      });
    });

    describe(`a broker killed mid-rollback, on ${backend.name}`, () => {
      const mint = (url: string, credential: string) => fetch(`${url}/v1/environment/identity-token`, { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify({ audience: "sts.amazonaws.com" }) }).then((r) => r.status);
      type Ctl = Hook & { status?: string | undefined };
      /** Like `hooked`, and c's status says `ctl.status` while it is set. */
      function forced(name: string, ctl: Ctl) {
        const { inner, spy } = hooked(name, ctl);
        const call = spy.call.bind(spy);
        const client = spyClient({
          description: inner.description,
          call: (async (verb: string, request: unknown) => {
            if (verb === "status" && name === "c" && ctl.status && ctl.on !== `${name}.status`) return { ...(await inner.call("status", request as never)), state: ctl.status, message: ctl.status === "failed" ? "boom" : undefined };
            return call(verb as never, request as never);
          }) as ProviderClient["call"],
        });
        return { inner, spy: client };
      }
      /** alice's environment on a, paused with a snapshot; a move to c that fails as `ctl` says. Then a second broker, 5 minutes on. */
      async function rollingBack(ctl: Ctl, extraOptions: Record<string, unknown> = {}) {
        const a = forced("a", ctl);
        const c = forced("c", ctl);
        const { make, extra, shared } = await backend.fresh();
        const dataDir = tempDir();
        const options = { db: make(), providers: { a: a.spy, c: c.spy }, policy: policy(), templates: testTemplates(), reaper: false, failureFloorMs: 0, logger: silentLogger, ...extraOptions };
        const first = await startBroker(testConfig(dataDir, extra), options);
        const alice = api(first.url, TOKENS.alice);
        const env = (await alice<{ envId: string }>("POST", "/v1/environments", { name: "halfway", provider: "a" })).body.envId;
        await upload(first.url, latestToken(a.spy), "manual", "the-real-work");
        await alice("POST", `/v1/environments/${env}:pause`, {});
        const clock = Date.now() + 5 * 60_000;
        const next = () => startBroker(testConfig(dataDir, extra), { ...options, db: shared ? options.db : make(), now: () => clock });
        return { a, c, first, alice, env, dataDir, next };
      }
      const until = async (done: () => boolean) => {
        for (let i = 0; i < 750 && !done(); i++) await Bun.sleep(20);
        expect(done()).toBe(true);
      };

      it("K1 killed while the target's delete hangs, the target ready by then: rolled back (never forward), the target deleted (review round 4, S1)", async () => {
        const ctl: Ctl = { on: "c.delete", hits: 0, status: "starting" };
        const s = await rollingBack(ctl, { moveTimeoutMs: 1500 });
        void s.alice("POST", `/v1/environments/${s.env}:move`, { provider: "c" }).catch(() => undefined);
        await until(() => ctl.hits > 0);
        const targetToken = latestToken(s.c.spy);
        const mid = (await s.first.broker.store.getEnv(s.env))!;
        expect([mid.provider, mid.move?.phase, mid.move?.targetLeft]).toEqual(["c", "rolling_back", true]);
        expect(await mint(s.first.url, targetToken)).toBe(401);
        // The broker dies; the slow target finishes starting.
        ctl.on = undefined;
        ctl.status = undefined;
        expect(await where(s.c.inner, s.env)).toBe("ready");
        const second = await s.next();
        try {
          await second.broker.recover();
          const row = (await second.broker.store.getEnv(s.env))!;
          expect([row.provider, row.state, row.move, await where(s.a.inner, s.env), await where(s.c.inner, s.env)]).toEqual(["a", "paused", undefined, "paused", "gone (not_found)"]);
          expect(readAudit(s.dataDir).filter((e) => e.action === "move.settle").map((e) => e.result)).toEqual(["rollback"]);
          // The source is usable: resumed, it gets a credential that works.
          expect((await api(second.url, TOKENS.alice)("POST", `/v1/environments/${s.env}:resume`, {})).status).toBe(202);
          expect(await mint(second.url, latestToken(s.a.spy))).toBe(200);
          expect(await mint(second.url, targetToken)).toBe(401);
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("K2 killed after the row is back on the source, the target's delete having failed: the copy is recorded and deleted (review round 4, S2)", async () => {
        const ctl: Ctl = { on: undefined, hits: 0, fail: "c.delete", status: "failed" };
        const s = await rollingBack(ctl);
        const store = s.first.broker.store as unknown as { setRestoreFrom(envId: string, id: string | undefined): Promise<void> };
        const setRestoreFrom = store.setRestoreFrom.bind(store);
        let hung = false;
        store.setRestoreFrom = (envId, id) => {
          if (id !== undefined) return setRestoreFrom(envId, id);
          hung = true;
          return new Promise(() => {});
        };
        void s.alice("POST", `/v1/environments/${s.env}:move`, { provider: "c" }).catch(() => undefined);
        await until(() => hung);
        const mid = (await s.first.broker.store.getEnv(s.env))!;
        expect([mid.provider, mid.move?.phase, mid.move?.targetLeft, mid.move?.error]).toEqual(["a", "rolling_back", true, "target refused"]);
        ctl.fail = undefined;
        ctl.status = undefined;
        const second = await s.next();
        try {
          await second.broker.recover();
          const recorded = (await second.broker.store.getEnv(s.env))!;
          expect([recorded.provider, recorded.move?.phase]).toEqual(["a", "target_delete"]);
          await second.broker.recover();
          expect([(await second.broker.store.getEnv(s.env))!.move, await where(s.a.inner, s.env), await where(s.c.inner, s.env)]).toEqual([undefined, "paused", "gone (not_found)"]);
        } finally {
          void closing(s.first);
          await closing(second);
        }
      });

      it("BD a target delete that hangs is given up after moveDeleteTimeoutMs: the move fails, the copy is recorded (review round 4, S1)", async () => {
        const ctl: Ctl = { on: "c.delete", hits: 0, status: "failed" };
        const s = await rollingBack(ctl, { moveDeleteTimeoutMs: 500 });
        try {
          const started = Date.now();
          const moved = await s.alice<{ error: { message: string } }>("POST", `/v1/environments/${s.env}:move`, { provider: "c" });
          expect([moved.status, moved.body.error.message]).toEqual([503, "halfway did not start on c: boom; it stays where it was"]);
          expect(Date.now() - started).toBeLessThan(15_000);
          const row = (await s.first.broker.store.getEnv(s.env))!;
          expect([row.provider, row.move?.phase, row.move?.error]).toEqual(["a", "target_delete", "its provider did not delete it within 0.5 s"]);
        } finally {
          await closing(s.first);
        }
      });
    });
  });
}
