import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { pgDb } from "./db/db.js";
import { closePool, getPool, warmPool } from "./db/pool.js";
import { pino } from "pino";
import { PgBossJobs } from "./services/jobs.js";
import { WaSessions } from "./services/waSessions.js";

const env = loadEnv();
const pool = getPool(env);
const db = pgDb(pool);
const log = pino({ level: env.LOG_LEVEL });

// WhatsApp links live in this process (one API instance only).
const wa = new WaSessions(db, env, log);
// Background jobs (Zoho sync, WhatsApp sends) on pg-boss; started once the database is reachable.
const jobs = new PgBossJobs(db, env, log, wa);
const app = createApp({ env, db, wa, jobs });

/** Startup check: prints whether the database is reachable (never prints the password). */
/** Retry delays for the start-up check: the network may be slow or not ready yet. */
const DB_RETRY_SECONDS = [5, 10, 20, 30, 60];

async function logDbStatus(attempt = 0): Promise<void> {
  const host = new URL(env.DATABASE_URL).hostname;
  const started = Date.now();
  try {
    const { rows } = await pool.query<{ db: string; version: string }>(
      "select current_database() as db, split_part(version(), ' ', 2) as version",
    );
    console.log(
      `✅ Database connected: ${rows[0]?.db} on ${host} (Postgres ${rows[0]?.version}, ${Date.now() - started} ms)`,
    );
    try {
      await jobs.start();
      console.log(`⏱️  Background jobs ready${env.WORKERS_ENABLED ? " (workers on)" : " (enqueue only)"}`);
    } catch (err) {
      console.error(`❌ Background jobs failed to start: ${(err as Error).message}`);
    }
    // WhatsApp links need the database (session keys), so they reconnect only now.
    if (!env.WHATSAPP_ENABLED) console.log("📵 WhatsApp is off in this process (WHATSAPP_ENABLED=false)");
    const linked = await wa.restoreAll();
    if (linked) console.log(`📱 Reconnecting WhatsApp for ${linked} compan${linked === 1 ? "y" : "ies"}`);
  } catch (err) {
    const { code, message } = err as { code?: string; message: string };
    const wait = DB_RETRY_SECONDS[Math.min(attempt, DB_RETRY_SECONDS.length - 1)]!;
    console.error(`❌ Database NOT connected (${host}): ${code ? `${code} ` : ""}${message}`);
    console.error(`   Retrying in ${wait} s. Check DATABASE_URL in backend/.env and your network (some Wi-Fi blocks Postgres ports).`);
    setTimeout(() => void logDbStatus(attempt + 1), wait * 1000).unref();
  }
}

const server = app.listen(env.PORT, () => {
  console.log(`🚀 API listening on http://localhost:${env.PORT}`);
  void logDbStatus();
  warmPool(pool).catch(() => {}); // best effort: requests open connections themselves anyway
});

function shutdown() {
  // Close the WhatsApp connections (without unlinking the phones), then the HTTP server and pool.
  void Promise.allSettled([wa.shutdown(), jobs.stop()]).finally(() => {
    server.close(() => {
      void closePool().finally(() => process.exit(0));
    });
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
