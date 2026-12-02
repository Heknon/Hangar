import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "bun:test";
import { adaptPglite } from "./db.ts";
import { migrate, MIGRATIONS } from "./migrations.ts";

/** The versions from `first` to the newest. */
const from = (first: number) => MIGRATIONS.map((_, index) => index + 1).filter((version) => version >= first);

describe("migrations", () => {
  it("moves a database with the old max_lifetime column to ttl, keeping its environments", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const statement of MIGRATIONS[0]!) await db.query(statement);
    await db.query("insert into schema_migrations (version) values (1)");
    await db.query(
      `insert into environments (env_id, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at, idle_timeout, max_lifetime)
       values ('env-old', 'shared', 'local', 'alice', 'r1', 'h', '{}', '[]', '{}', 'ready', now(), now(), '2h', '7d')`,
    );

    expect(await migrate(db)).toEqual(from(2));
    const { rows } = await db.query<{ env_id: string; idle_timeout: string; ttl: string | null }>("select * from environments");
    expect(rows).toMatchObject([{ env_id: "env-old", idle_timeout: "2h", ttl: null }]);
    expect(Object.keys(rows[0]!)).not.toContain("max_lifetime");
    expect(await migrate(db)).toEqual([]);
    await pg.close();
  });

  it("indexes an existing database's environments for the list: sharing, deletions and reaper deadlines", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, 4).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    const insert = (id: string, state: string, labels: object, idle: string | null, ttl: string | null) =>
      db.query(
        `insert into environments (env_id, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, created_at, last_active_at, idle_timeout, ttl)
         values ($1, 'shared', 'local', 'alice', $1, 'h', '{}', '[]', $2, $3, '2026-05-01T09:00:00Z', '2026-05-01T10:00:00Z', $4, $5)`,
        [id, JSON.stringify(labels), state, idle, ttl],
      );
    await insert("env-shared", "ready", { "hangar.dev/share-with": " bob, carol ,bob,, " }, "90m", "7d");
    await insert("env-gone", "deleted", {}, null, null);

    expect(await migrate(db)).toEqual(from(5));
    const { rows } = await db.query<Record<string, unknown>>("select env_id, deleted_at, idle_seconds, ttl_seconds, idle_at, ttl_at from environments order by env_id");
    expect(rows[0]).toMatchObject({ env_id: "env-gone", idle_seconds: null, idle_at: null });
    expect((rows[0]!.deleted_at as Date).toISOString()).toBe("2026-05-01T10:00:00.000Z");
    expect(rows[1]).toMatchObject({ env_id: "env-shared", idle_seconds: 5400, ttl_seconds: 604800, deleted_at: null });
    // The share-with label became a column (5), then shares with roles (24): what it gave short of deleting, `user`.
    const shares = await db.query("select env_id, kind, subject, role, granted_by from shares order by subject");
    expect(shares.rows).toEqual(["bob", "carol"].map((subject) => ({ env_id: "env-shared", kind: "user", subject, role: "user", granted_by: "alice" })));
    expect((rows[1]!.idle_at as Date).toISOString()).toBe("2026-05-01T11:30:00.000Z");
    expect((rows[1]!.ttl_at as Date).toISOString()).toBe("2026-05-08T10:00:00.000Z");
    await pg.close();
  });

  it("moves stopped environments and stop snapshots to paused and pause", async () => {
    const pg = new PGlite();
    const db = adaptPglite(pg);
    await db.query("create table schema_migrations (version integer primary key, applied_at timestamptz not null default now())");
    for (const [index, statements] of MIGRATIONS.slice(0, 9).entries()) {
      for (const statement of statements) await db.query(statement);
      await db.query("insert into schema_migrations (version) values ($1)", [index + 1]);
    }
    await db.query(
      `insert into environments (env_id, provider_scope, provider, owner, request_id, spec_hash, spec, runtimes, labels, state, desired_state, created_at, last_active_at)
       values ('env-a', 'shared', 'local', 'alice', 'r1', 'h', '{}', '[]', '{}', 'stopped', 'stopped', now(), now()),
              ('env-b', 'shared', 'local', 'alice', 'r2', 'h', '{}', '[]', '{}', 'stopping', 'stopped', now(), now())`,
    );
    await db.query("insert into snapshots (id, env_id, owner, key, size, reason, created_at) values ('snap-1', 'env-a', 'alice', 'k', 1, 'stop', now())");

    expect(await migrate(db)).toEqual(from(10));
    const { rows } = await db.query<{ env_id: string; state: string; desired_state: string }>("select env_id, state, desired_state from environments order by env_id");
    expect(rows).toEqual([
      { env_id: "env-a", state: "paused", desired_state: "paused" },
      { env_id: "env-b", state: "pausing", desired_state: "paused" },
    ]);
    expect((await db.query<{ reason: string }>("select reason from snapshots")).rows).toEqual([{ reason: "pause" }]);
    await expect(db.query("update environments set desired_state = 'stopped'")).rejects.toThrow();
    // Environments from before names get one each, so the name is never empty.
    const names = (await db.query<{ name: string }>("select name from environments order by env_id")).rows.map((r) => r.name);
    expect(names).toEqual([expect.stringMatching(/^environment-[0-9a-f]{8}$/), expect.stringMatching(/^environment-[0-9a-f]{8}$/)]);
    expect(new Set(names).size).toBe(2);
    await pg.close();
  });
});
