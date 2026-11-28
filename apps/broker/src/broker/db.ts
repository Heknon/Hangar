import pg from "pg";
import { SpanKind, SpanStatusCode, withSpan } from "@hangar/telemetry";

export type Row = Record<string, unknown>;

/** The one method the store needs, in node-postgres's shape (also satisfied by PGlite). */
export interface Queryable {
  query<R extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** One query that is abandoned after `timeoutMs`: the server cancels it and its connection is dropped, so a hung check holds nothing. */
  probe?<R extends Row = Row>(text: string, timeoutMs: number): Promise<{ rows: R[] }>;
}

/** `db.probe` when the database has one, else the query raced against the timeout. */
export function probe<R extends Row = Row>(db: Db, text: string, timeoutMs: number): Promise<{ rows: R[] }> {
  if (db.probe) return db.probe<R>(text, timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    db.query<R>(text),
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs))),
  ]).finally(() => clearTimeout(timer));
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
    probe<R extends Row>(text: string, timeoutMs: number) {
      return new Promise<{ rows: R[] }>((resolve, reject) => {
        let client: pg.PoolClient | undefined;
        let settled = false;
        const finish = (error?: Error, rows?: R[]) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // A timed-out connection is destroyed, which also ends its query on the server.
          client?.release(error && error.message.startsWith("no answer") ? error : undefined);
          if (error) reject(error);
          else resolve({ rows: rows ?? [] });
        };
        const timer = setTimeout(() => finish(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
        pool.connect().then(
          async (acquired) => {
            client = acquired;
            if (settled) return void acquired.release(true);
            try {
              const result = await acquired.query<R>({ text: `/* readyz */ ${text}`, query_timeout: timeoutMs } as pg.QueryConfig);
              finish(undefined, result.rows);
            } catch (error) {
              finish(error as Error);
            }
          },
          (error: Error) => finish(error),
        );
      });
    },
  };
}

/**
 * A failed query as its span says it: the SQLSTATE and the constraint, never Postgres's message, whose
 * details carry the row's values (`Key (owner, name)=(ada, thesis)`).
 */
export function postgresFailure(error: unknown): { code: string; message: string } {
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  const sqlstate = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown";
  return { code: `postgres_${sqlstate}`, message: `postgres error ${sqlstate}${typeof constraint === "string" && /^[\w.]{1,63}$/.test(constraint) ? ` on ${constraint}` : ""}` };
}

/** A span per query and per transaction. The query text has placeholders, never values. */
export function tracedDb(db: Db): Db {
  const traced = (q: Queryable): Queryable => ({
    async query<R extends Row = Row>(text: string, params?: unknown[]) {
      const operation = /^\s*(\w+)/.exec(text)?.[1]?.toUpperCase() ?? "QUERY";
      let failure: { error: unknown } | undefined;
      const result = await withSpan(`db ${operation}`, { kind: SpanKind.CLIENT, attributes: { "db.system.name": "postgresql", "db.operation.name": operation, "db.query.text": text.slice(0, 2000) } }, async (span) => {
        try {
          return await q.query<R>(text, params);
        } catch (error) {
          const { code, message } = postgresFailure(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message });
          span.setAttribute("error.type", code);
          failure = { error };
          return undefined;
        }
      });
      if (failure) throw failure.error;
      return result!;
    },
  });
  return {
    ...traced(db),
    transaction: (fn) => withSpan("db transaction", { kind: SpanKind.CLIENT, attributes: { "db.system.name": "postgresql" } }, () => db.transaction((tx) => fn(traced(tx)))),
    close: () => db.close(),
    ...(db.probe ? { probe: db.probe.bind(db) } : {}),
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
