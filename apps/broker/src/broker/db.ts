import pg from "pg";
import { HangarError } from "@hangar/protocol";
import { SpanKind, SpanStatusCode, withSpan } from "@hangar/telemetry";

export type Row = Record<string, unknown>;

/** The one method the store needs, in node-postgres's shape (also satisfied by PGlite). */
export interface Queryable {
  query<R extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /**
   * One short query for checks and gauges (GET /readyz, the gauge refresh), on a pool of its own of at
   * most two connections whose statements the server cancels after PROBE_STATEMENT_TIMEOUT_MS (and lock
   * waits after PROBE_LOCK_TIMEOUT_MS). The caller gives up after `timeoutMs`; a locked table can hold at
   * most two backends, for at most the statement timeout, and never the API's pool.
   */
  probe?<R extends Row = Row>(text: string, timeoutMs: number): Promise<{ rows: R[] }>;
  /**
   * Runs `fn` holding a Postgres advisory lock named `key`, so brokers sharing the database run such work one at a
   * time. The lock is held on a connection of a pool of its own (LOCK_CONNECTIONS), never the API's: `fn`'s queries
   * use the API's pool, which a lock never holds (review 6a r3 B1). Waiting for a lock connection or for the lock
   * itself gives up after LOCK_WAIT_MS with backend_unavailable. Absent for an in-process database (PGlite): one
   * process has it, and serialises in memory.
   */
  lock?<T>(key: string, fn: () => Promise<T>): Promise<T>;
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

/** Connections the probe pool may hold. */
export const PROBE_CONNECTIONS = 2;
/** Server-side limits on a probe's statement and on its wait for a lock. */
export const PROBE_STATEMENT_TIMEOUT_MS = 2000;
export const PROBE_LOCK_TIMEOUT_MS = 1000;

/** Connections the lock pool may hold: locks held at once, on different keys, by one broker. */
export const LOCK_CONNECTIONS = 16;
/** How long a lock, or a connection to hold one on, is waited for. */
export const LOCK_WAIT_MS = 120_000;

export function postgresDb(url: string, options: { max?: number } = {}): Db {
  const pool = new pg.Pool({ connectionString: url, max: options.max ?? 10 });
  const probePool = new pg.Pool({
    connectionString: url,
    max: PROBE_CONNECTIONS,
    connectionTimeoutMillis: PROBE_STATEMENT_TIMEOUT_MS,
    statement_timeout: PROBE_STATEMENT_TIMEOUT_MS,
    lock_timeout: PROBE_LOCK_TIMEOUT_MS,
    idleTimeoutMillis: 30_000,
  });
  const lockPool = new pg.Pool({ connectionString: url, max: LOCK_CONNECTIONS, connectionTimeoutMillis: LOCK_WAIT_MS, lock_timeout: LOCK_WAIT_MS, idleTimeoutMillis: 30_000 });
  // An idle client losing its connection must not crash the broker; the next query reconnects.
  pool.on("error", () => undefined);
  probePool.on("error", () => undefined);
  lockPool.on("error", () => undefined);
  const busy = () => new HangarError("backend_unavailable", "other work of the same owner is still running; try again shortly");
  let probesRunning = 0;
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
    async lock(key, fn) {
      const client = await lockPool.connect().catch(() => {
        throw busy();
      });
      try {
        await client.query("select pg_advisory_lock(hashtext($1))", [key]);
      } catch (error) {
        client.release(error as Error);
        // 55P03: lock_timeout, another broker's work on the key went on too long.
        throw (error as { code?: string }).code === "55P03" ? busy() : error;
      }
      try {
        return await fn();
      } finally {
        // A failed unlock drops the connection, and the session's locks with it.
        await client.query("select pg_advisory_unlock(hashtext($1))", [key]).then(
          () => client.release(),
          (error: unknown) => client.release(error as Error),
        );
      }
    },
    async close() {
      await Promise.all([pool.end(), probePool.end(), lockPool.end()]);
    },
    probe<R extends Row>(text: string, timeoutMs: number) {
      // Two probes run and two more may wait for them (readyz and a gauge refresh at once); past that, while
      // every probe connection is busy (a locked table), a new probe fails at once instead of queueing.
      if (probesRunning >= 2 * PROBE_CONNECTIONS) return Promise.reject(new Error("no answer: earlier checks are still waiting on Postgres"));
      probesRunning++;
      const query = probePool.query<R>(`/* hangar probe */ ${text}`).finally(() => probesRunning--);
      return new Promise<{ rows: R[] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
        // The caller stops waiting at its timeout; the server ends the query by its own statement_timeout,
        // and only then is the connection released, so a locked table holds at most PROBE_CONNECTIONS backends.
        query.then(
          (result) => {
            clearTimeout(timer);
            resolve({ rows: result.rows });
          },
          (error: Error) => {
            clearTimeout(timer);
            reject(error);
          },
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
    ...(db.lock ? { lock: db.lock.bind(db) } : {}),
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
