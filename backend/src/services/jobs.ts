import { PgBoss } from "pg-boss";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { dbSsl } from "../db/pool.js";
import { HttpError } from "../lib/errors.js";
import { BROADCAST_QUEUE, BroadcastWorker, recoverStuckBroadcasts } from "./broadcast.js";
import type { BroadcastJob, JobQueue, SendJob } from "./queue.js";
import { SEND_QUEUE, SendWorker, recoverStuckSends } from "./send.js";
import { sweepSendFiles } from "./sendFiles.js";
import { SYNC_ALL_QUEUE, SYNC_QUEUE, STALE_MINUTES, enqueueScheduledSyncs, runSync } from "./sync.js";
import type { WaSessions } from "./waSessions.js";

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

/** Cron for "every N minutes" (N < 60 must divide the hour evenly; otherwise rounded to hours). */
export function syncCron(minutes: number): string | null {
  if (minutes <= 0) return null;
  if (minutes < 60) return `*/${minutes} * * * *`;
  const hours = Math.max(1, Math.min(23, Math.round(minutes / 60)));
  return `0 */${hours} * * *`;
}

/**
 * Background jobs on pg-boss (a Postgres-backed queue; its tables live in the "pgboss" schema).
 * Queues:
 *  - zoho.sync      one Zoho organization's sync. Policy "exclusive" + singletonKey = organization id,
 *                   so at most one queued-or-running sync per organization.
 *  - zoho.sync-all  cron: enqueues a sync for every organization with auto-sync on.
 *  - wa.send        one invoice to send; planned times come from queueSends, and the worker
 *                   still keeps each company's sends one at a time and spaced out.
 *  - wa.broadcast   the company's next broadcast message (policy "stately" + singletonKey = company:
 *                   at most one waiting per company); each run queues the next.
 * With WORKERS_ENABLED=false this process only enqueues; another process runs the workers.
 */
export class PgBossJobs implements JobQueue {
  private boss: PgBoss | null = null;
  private starting: Promise<void> | null = null;
  private readonly sender: SendWorker;
  private readonly broadcaster: BroadcastWorker;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Db,
    private readonly env: Env,
    private readonly log: Log,
    wa: WaSessions,
  ) {
    // Created now (not at start) so WhatsApp receipts are handled even before the queue is up.
    this.sender = new SendWorker(db, env, wa, this, { log });
    // Also created now, so STOP replies are saved even before the queue is up.
    this.broadcaster = new BroadcastWorker(db, env, wa, this, { log, receipts: this.sender });
  }

  get ready() {
    return this.boss !== null;
  }

  health(): "up" | "down" {
    return this.ready ? "up" : "down";
  }

  start(): Promise<void> {
    this.starting ??= this.doStart().catch((err) => {
      this.starting = null;
      throw err;
    });
    return this.starting;
  }

  private async doStart() {
    const boss = new PgBoss({
      connectionString: this.env.DATABASE_URL,
      ssl: dbSsl(this.env),
      max: this.env.JOBS_POOL_MAX, // the Supabase session pooler has a small connection limit
      connectionTimeoutMillis: 25_000,
      application_name: "whatsapp-portal-jobs",
      schema: "pgboss",
    });
    boss.on("error", (err) => this.log.error({ err: { name: err.name, message: err.message } }, "pg-boss error"));
    await boss.start();

    const expireInSeconds = STALE_MINUTES * 60;
    await boss.createQueue(SYNC_QUEUE, { policy: "exclusive", retryLimit: 1, retryDelay: 60, expireInSeconds }).catch(ignoreExists);
    await boss.createQueue(SYNC_ALL_QUEUE, { policy: "exclusive", retryLimit: 0, expireInSeconds: 300 }).catch(ignoreExists);
    // Retries are planned by the send worker itself (with the invoice's status kept in step).
    await boss.createQueue(SEND_QUEUE, { retryLimit: 0, expireInSeconds: 900, deleteAfterSeconds: 7 * 24 * 3600 }).catch(ignoreExists);
    await boss
      .createQueue(BROADCAST_QUEUE, { policy: "stately", retryLimit: 2, retryDelay: 60, expireInSeconds: 900, deleteAfterSeconds: 24 * 3600 })
      .catch(ignoreExists);

    if (this.env.WORKERS_ENABLED) {
      await boss.work<{ orgId?: string; companyId?: string }>(SYNC_QUEUE, { batchSize: 1, localConcurrency: 2 }, async ([job]) => {
        if (!job) return null;
        const orgId = job.data.orgId ?? (job.data.companyId ? await firstOrgId(this.db, job.data.companyId) : null);
        return orgId ? runSync(this.db, this.env, orgId, { log: this.log }) : null;
      });
      await boss.work<SendJob>(SEND_QUEUE, { batchSize: 1, localConcurrency: 5 }, async ([job]) => {
        if (!job) return null;
        return this.sender.process(job.data);
      });
      await boss.work<BroadcastJob>(BROADCAST_QUEUE, { batchSize: 1, localConcurrency: 5 }, async ([job]) => {
        if (!job) return null;
        return this.broadcaster.tick(job.data);
      });
      await boss.work(SYNC_ALL_QUEUE, { batchSize: 1 }, async () => {
        const n = await enqueueScheduledSyncs(this.db, this);
        if (n) this.log.info({ organizations: n }, "scheduled zoho sync queued");
        return n;
      });
      const cron = syncCron(this.env.ZOHO_SYNC_INTERVAL_MINUTES);
      if (cron) await boss.schedule(SYNC_ALL_QUEUE, cron, null, { tz: "UTC" });
      else await boss.unschedule(SYNC_ALL_QUEUE).catch(() => {});
    }
    this.boss = boss;
    if (this.env.WORKERS_ENABLED) {
      void this.sweep();
      this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
      this.sweepTimer.unref?.();
    }
  }

  /** Marks sends whose job was lost as failed (so they can be retried). Never throws. */
  private async sweep() {
    try {
      const n = await recoverStuckSends(this.db);
      if (n) this.log.warn({ invoices: n }, "interrupted sends marked failed");
      const stuck = await recoverStuckBroadcasts(this.db, this);
      if (stuck) this.log.warn({ messages: stuck }, "interrupted broadcast messages marked failed");
      const files = await sweepSendFiles(this.db);
      if (files) this.log.info({ files }, "old files for messages deleted");
    } catch (err) {
      this.log.warn({ err: (err as Error).message?.slice(0, 200) }, "stuck-send check failed");
    }
  }

  async enqueueSync(orgId: string): Promise<string | null> {
    if (!this.boss) {
      throw new HttpError(503, "Background jobs are still starting. Try again in a moment.", { reason: "jobs_not_ready" });
    }
    return this.boss.send(SYNC_QUEUE, { orgId }, { singletonKey: orgId });
  }

  async enqueueSend(job: SendJob, startAfter: Date): Promise<string | null> {
    if (!this.boss) {
      throw new HttpError(503, "Background jobs are still starting. Try again in a moment.", { reason: "jobs_not_ready" });
    }
    return this.boss.send(SEND_QUEUE, job as unknown as object, { startAfter });
  }

  async enqueueBroadcast(job: BroadcastJob, startAfter: Date): Promise<string | null> {
    if (!this.boss) {
      throw new HttpError(503, "Background jobs are still starting. Try again in a moment.", { reason: "jobs_not_ready" });
    }
    return this.boss.send(BROADCAST_QUEUE, job as unknown as object, { startAfter, singletonKey: job.companyId });
  }

  async cancelSends(jobIds: string[]): Promise<void> {
    if (!this.boss || !jobIds.length) return;
    await this.boss.cancel(SEND_QUEUE, jobIds);
  }

  async stop() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    const boss = this.boss;
    this.boss = null;
    await boss?.stop({ graceful: true, timeout: 20_000 }).catch(() => {});
  }
}

/** A sync job queued before organizations existed names the company: it syncs the first organization. */
async function firstOrgId(db: Db, companyId: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>("select id from zoho_orgs where company_id = $1 order by created_at, id limit 1", [companyId]);
  return rows[0]?.id ?? null;
}

/** How often to look for sends whose job was lost. */
const SWEEP_MS = 5 * 60_000;

function ignoreExists(err: unknown) {
  if (!/exist/i.test(String((err as Error)?.message))) throw err;
}

/**
 * Runs syncs in this process without a queue. Used by tests and as the default when no queue is
 * given; the database claim in runSync still prevents two runs for one organization.
 */
export class InlineJobs implements JobQueue {
  private n = 0;
  readonly running = new Set<Promise<unknown>>();

  constructor(
    private readonly db: Db,
    private readonly env: Env,
    private readonly run: typeof runSync = runSync,
  ) {}

  /** Send jobs are only recorded; tests run them with a SendWorker. */
  readonly sends: { id: string; job: SendJob; startAfter: Date }[] = [];
  /** Broadcast runs are only recorded (one waiting per company, as in pg-boss); tests run them with a BroadcastWorker. */
  readonly broadcasts: { id: string; job: BroadcastJob; startAfter: Date }[] = [];

  async enqueueBroadcast(job: BroadcastJob, startAfter: Date): Promise<string | null> {
    if (this.broadcasts.some((b) => b.job.companyId === job.companyId)) return null;
    const id = `broadcast-${++this.n}`;
    this.broadcasts.push({ id, job, startAfter });
    return id;
  }

  /** Test helper: takes the company's waiting broadcast run (as pg-boss does when it starts it). */
  takeBroadcast(companyId: string) {
    const i = this.broadcasts.findIndex((b) => b.job.companyId === companyId);
    return i >= 0 ? this.broadcasts.splice(i, 1)[0]! : null;
  }

  async enqueueSend(job: SendJob, startAfter: Date): Promise<string> {
    const id = `send-${++this.n}`;
    this.sends.push({ id, job, startAfter });
    return id;
  }

  async cancelSends(jobIds: string[]): Promise<void> {
    for (const id of jobIds) {
      const i = this.sends.findIndex((s) => s.id === id);
      if (i >= 0) this.sends.splice(i, 1);
    }
  }

  async enqueueSync(orgId: string): Promise<string> {
    const id = `inline-${++this.n}`;
    const p = this.run(this.db, this.env, orgId).finally(() => this.running.delete(p));
    this.running.add(p);
    return id;
  }

  /** Test helper: wait for every started run. */
  async idle() {
    while (this.running.size) await Promise.all([...this.running]);
  }
}
