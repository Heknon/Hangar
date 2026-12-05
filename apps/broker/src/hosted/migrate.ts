import { postgresDb } from "../broker/db.ts";
import { MIGRATIONS, migrate } from "../broker/migrations.ts";
import type { Env } from "./profile.ts";

/**
 * `bun run db:migrate:deploy`: the kit runs it before every deploy, while the previous version still serves.
 * It connects to DATABASE_URL_UNPOOLED (a direct connection: the migrations take advisory locks across their
 * statements, which a transaction-mode pooler does not keep) and applies what is missing, each migration once and
 * in order, so running it again changes nothing. Islet's migrations only add (tables, columns with defaults,
 * indexes): the version still serving keeps working on the new schema, and the new one refuses an older schema
 * (Store.open with `migrate: false`), so it never serves before this has run.
 */
export async function migrateDeploy(env: Env, log: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Promise<number[]> {
  const url = env.DATABASE_URL_UNPOOLED?.trim();
  if (!url) throw new Error("db:migrate:deploy needs DATABASE_URL_UNPOOLED, the direct connection (the kit sets it with DATABASE_URL)");
  const db = postgresDb(url, { max: 1, probeConnections: 1, lockConnections: 1 });
  try {
    const applied = await migrate(db);
    log(applied.length ? `applied migrations ${applied.join(", ")}; the schema is at version ${MIGRATIONS.length}` : `the schema is at version ${MIGRATIONS.length}; nothing to apply`);
    return applied;
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  migrateDeploy(process.env).catch((error: unknown) => {
    process.stderr.write(`db:migrate:deploy failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
