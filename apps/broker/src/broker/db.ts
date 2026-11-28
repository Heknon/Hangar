import pg from "pg";
import { SpanKind, withSpan } from "@hangar/telemetry";

export type Row = Record<string, unknown>;

/** The one method the store needs, in node-postgres's shape (also satisfied by PGlite). */
export interface Queryable {
  query<R extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function postgresDb(url: string, options: { max?: number } = {}): Db {
  const pool = new pg.Pool({ connectionString: url, max: options.max ?? 10 });
  // An idle client losing its connection must not crash the broker; the next query reconnects.
  pool.on("error", () => undefined);
  return {
    query: <R extends Row>(text: string, params?: unknown[]) => pool.query<R>(text, params),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn({ query: <R extends Row>(text: string, params?: unknown[]) => client.query<R>(text, params) });
        await client.query("commit");
        return out;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** A span per query and per transaction. The query text has placeholders, never values. */
export function tracedDb(db: Db): Db {
  const traced = (q: Queryable): Queryable => ({
    query<R extends Row = Row>(text: string, params?: unknown[]) {
      const operation = /^\s*(\w+)/.exec(text)?.[1]?.toUpperCase() ?? "QUERY";
      return withSpan(`db ${operation}`, { kind: SpanKind.CLIENT, attributes: { "db.system.name": "postgresql", "db.operation.name": operation, "db.query.text": text.slice(0, 2000) } }, () => q.query<R>(text, params));
    },
  });
  return {
    ...traced(db),
    transaction: (fn) => withSpan("db transaction", { kind: SpanKind.CLIENT, attributes: { "db.system.name": "postgresql" } }, () => db.transaction((tx) => fn(traced(tx)))),
    close: () => db.close(),
  };
}

/** What `pglite.ts` (tests) and `postgresDb` both adapt to. */
export interface PgliteLike {
  query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
  transaction<T>(fn: (tx: { query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function adaptPglite(db: PgliteLike): Db {
  return {
    query: (text, params) => db.query(text, params),
    transaction: (fn) => db.transaction((tx) => fn({ query: (text, params) => tx.query(text, params) })),
    close: () => db.close(),
  };
}
