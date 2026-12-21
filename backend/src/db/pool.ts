import pg from "pg";
import type { Env } from "../config/env.js";

let pool: pg.Pool | undefined;
/** Connections opened at start, so the first page load doesn't wait to open them. */
const POOL_WARM = 6;

/**
 * One shared connection pool to Supabase Postgres.
 * The API connects as a privileged role, so RLS (enabled with no policies)
 * keeps the anon/authenticated Supabase keys locked out of every table.
 */
/**
 * TLS options for Postgres. With DATABASE_CA_CERT the server certificate is verified
 * (protects against a man in the middle); without it the connection is encrypted but unverified.
 */
export function dbSsl(env: Pick<Env, "DATABASE_SSL" | "DATABASE_CA_CERT">): pg.ConnectionConfig["ssl"] {
  if (!env.DATABASE_SSL) return false;
  return env.DATABASE_CA_CERT ? { ca: env.DATABASE_CA_CERT, rejectUnauthorized: true } : { rejectUnauthorized: false };
}

export function getPool(env: Pick<Env, "DATABASE_URL" | "DATABASE_SSL" | "DATABASE_CA_CERT"> & Partial<Pick<Env, "DATABASE_POOL_MAX">>): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      ssl: dbSsl(env),
      // At most 10 (+ up to 3 for pg-boss): within the Supabase session pooler's limit (15 on the smallest plan).
      max: env.DATABASE_POOL_MAX ?? 10,
      // Idle connections stay open: opening one costs ~2.5 s over a long network path (TLS + pooler),
      // and one page load runs up to ~10 queries at once. Closing them after 30 s idle made the next
      // click wait ~3 s. A connection the network drops is removed (see the error handler below).
      idleTimeoutMillis: 0,
      connectionTimeoutMillis: 25_000, // slow mobile networks can take ~20 s for the first TLS connection; still fails if Postgres is blocked
      keepAlive: true, // stop NAT / mobile networks silently dropping idle pooled connections
    });
    // An idle connection that breaks (network change, pooler restart) is reported here and removed from
    // the pool; without a listener Node would stop the whole API. No connection details in the log.
    pool.on("error", (err) => console.error(`database: an idle connection was dropped (${(err as { code?: string }).code ?? err.name})`));
    // The pool only listens while a connection is idle. One that breaks while it's checked out (a
    // transaction between two queries, say) would raise an unhandled 'error' and stop the API. The
    // query in progress still fails, and pg-pool discards the broken connection when it's released.
    pool.on("connect", (client) => {
      client.on("error", (err) =>
        console.error(`database: a connection in use was dropped (${(err as { code?: string }).code ?? err.name})`),
      );
    });
  }
  return pool;
}

/** Opens connections at start (they then stay open), so the first page load doesn't wait for them. */
export async function warmPool(p: pg.Pool): Promise<void> {
  const clients = await Promise.all(Array.from({ length: Math.min(POOL_WARM, p.options.max ?? POOL_WARM) }, () => p.connect()));
  for (const c of clients) c.release();
}

export async function closePool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}
