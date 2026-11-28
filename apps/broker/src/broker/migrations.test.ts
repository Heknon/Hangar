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

    expect(await migrate(db)).toEqual([2, 3, 4, 5, 6]);
    const { rows } = await db.query<{ env_id: string; idle_timeout: string; ttl: string | null }>("select * from environments");
    expect(rows).toMatchObject([{ env_id: "env-old", idle_timeout: "2h", ttl: null }]);
    expect(Object.keys(rows[0]!)).not.toContain("max_lifetime");
    expect(await migrate(db)).toEqual([]);
    await pg.close();
  });
});
