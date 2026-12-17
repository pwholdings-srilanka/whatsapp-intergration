import type pg from "pg";

export type Row = Record<string, unknown>;

/**
 * Minimal database interface used by every service. Production wraps a pg.Pool;
 * tests wrap PGlite (in-process Postgres), so services never import `pg` directly.
 */
export interface Db {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run `fn` in a transaction; nested calls reuse the outer transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}

export function pgDb(pool: pg.Pool): Db {
  return {
    async query<T extends Row>(text: string, params?: unknown[]) {
      const r = await pool.query(text, params as unknown[]);
      return { rows: r.rows as T[] };
    },
    async tx<T>(fn: (db: Db) => Promise<T>) {
      const client = await pool.connect();
      const inner: Db = {
        async query<R extends Row>(text: string, params?: unknown[]) {
          const r = await client.query(text, params as unknown[]);
          return { rows: r.rows as R[] };
        },
        tx: (f) => f(inner),
      };
      try {
        await client.query("begin");
        const result = await fn(inner);
        await client.query("commit");
        return result;
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/** Postgres error code for unique_violation. */
export const UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === UNIQUE_VIOLATION;
}
