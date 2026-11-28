import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { adaptPglite } from "./db.ts";
import { migrate, MIGRATIONS } from "./migrations.ts";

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

    expect(await migrate(db)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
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

    expect(await migrate(db)).toEqual([5, 6, 7, 8, 9]);
    const { rows } = await db.query<Record<string, unknown>>("select env_id, share_with, deleted_at, idle_seconds, ttl_seconds, idle_at, ttl_at from environments order by env_id");
    expect(rows[0]).toMatchObject({ env_id: "env-gone", share_with: [], idle_seconds: null, idle_at: null });
    expect((rows[0]!.deleted_at as Date).toISOString()).toBe("2026-05-01T10:00:00.000Z");
    expect(rows[1]).toMatchObject({ env_id: "env-shared", idle_seconds: 5400, ttl_seconds: 604800, deleted_at: null });
    expect([...(rows[1]!.share_with as string[])].sort()).toEqual(["bob", "carol"]);
    expect((rows[1]!.idle_at as Date).toISOString()).toBe("2026-05-01T11:30:00.000Z");
    expect((rows[1]!.ttl_at as Date).toISOString()).toBe("2026-05-08T10:00:00.000Z");
    await pg.close();
  });
});
