import { randomUUID } from "node:crypto";
import type { Env } from "../config/env.js";
import type { Db, Row } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { renderTemplate } from "../lib/messageTemplate.js";
import { maskPhone, normalizePhone } from "../lib/phone.js";
import type { BroadcastJob, JobQueue } from "./queue.js";
import { bindFiles, checkFilesForSend, FILE_MIME, readBatchFiles, releaseBatchFiles, type BatchFile } from "./sendFiles.js";
import { checkNumbers } from "./waCheck.js";
import { jidFromE164, type WaIncomingListener, type WaSessions } from "./waSessions.js";

/**
 * Broadcasts: one message (text, plus up to 3 files) to many numbers, from the same WhatsApp number
 * that sends invoices. A ban would stop invoices too, so sending is paced (all in nextSlot):
 *
 *  - a random gap between messages (BROADCAST_MIN/MAX_GAP_SECONDS), and after any invoice;
 *  - batches of about BROADCAST_BATCH_SIZE, then a break of about BROADCAST_BREAK_MINUTES
 *    (both ±1/6 at random, so the rhythm doesn't look machine-made);
 *  - at most BROADCAST_DAILY_LIMIT in any 24 hours (apart from the invoice limit);
 *  - only between BROADCAST_START_HOUR and BROADCAST_END_HOUR (APP_TIMEZONE);
 *  - invoices and documents waiting to go first;
 *  - numbers not on WhatsApp, and numbers that replied STOP, are skipped;
 *  - paused after BROADCAST_PAUSE_AFTER_FAILURES failures in a row, or when WhatsApp limits the number.
 *
 * One `wa.broadcast` job per company at a time (queue policy "stately", key = company): each run
 * sends at most one message of the company's oldest broadcast, then queues the next run for when
 * the next message may go. A company's broadcasts go one after another.
 */

export const BROADCAST_QUEUE = "wa.broadcast";
export const MAX_RECIPIENTS = 5000;
export const BROADCAST_PLACEHOLDERS = ["name", "company_name"] as const;
/** {name} for a number without a name (e.g. from an Excel file with numbers only). */
export const NAME_FALLBACK = "Customer";
const OFFLINE_RETRY_MS = 5 * 60_000;
const INVOICE_WAIT_MS = 60_000;
/** An invoice planned this soon counts as waiting to go. */
const INVOICE_SOON_MS = 2 * 60_000;
const STUCK_SENDING_MINUTES = 30;
/** Invalid numbers listed back to the user (the rest are only counted). */
const MAX_INVALID_LISTED = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /\{([a-zA-Z_]+)\}/g;

export type BroadcastSource = "zoho" | "excel";
export type BroadcastStatus = "sending" | "paused" | "done" | "cancelled";
export type WaitReason = "gap" | "batch_break" | "daily_limit" | "quiet_hours" | "invoices" | "wa_offline";

export interface BroadcastScope {
  companyId: string;
  /** zoho_orgs.id */
  orgId: string;
}

// ── creating ─────────────────────────────────────────────────────────────────

export interface BroadcastRecipientInput {
  phone: string;
  name?: string | null;
  zohoContactId?: string | null;
}

export interface CreateBroadcastInput {
  source: BroadcastSource;
  name: string;
  body: string;
  recipients: BroadcastRecipientInput[];
  fileIds?: string[];
}

export interface CreateBroadcastResult {
  broadcastId: string;
  /** Numbers that will be sent to (opted-out ones not counted). */
  recipients: number;
  /** Numbers that replied STOP before: kept in the list as skipped. */
  optedOut: number;
  /** Numbers that can't receive WhatsApp (as given; at most 50 listed). */
  invalid: string[];
  invalidCount: number;
  /** The same number more than once: sent once. */
  duplicates: number;
}

/** Placeholders the message may use that a broadcast doesn't have. */
export function unknownBroadcastPlaceholders(body: string): string[] {
  const bad = new Set<string>();
  for (const [, name] of body.matchAll(TOKEN)) if (!(BROADCAST_PLACEHOLDERS as readonly string[]).includes(name!)) bad.add(name!);
  return [...bad];
}

const clip = (v: string | null | undefined, max: number) => {
  const t = (v ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
};

/** Checks and saves a broadcast, then queues it. Sending starts at once (as pacing allows). */
export async function createBroadcast(
  db: Db,
  wa: Pick<WaSessions, "live">,
  jobs: Pick<JobQueue, "enqueueBroadcast">,
  scope: BroadcastScope,
  input: CreateBroadcastInput,
  now: () => number = Date.now,
): Promise<CreateBroadcastResult> {
  const { companyId } = scope;
  const name = clip(input.name, 1000);
  if (!name || name.length > 120) throw new HttpError(400, "Give the broadcast a name (up to 120 characters).", { field: "name" });
  const body = (input.body ?? "").trim();
  if (!body) throw new HttpError(400, "Write the message.", { field: "body" });
  if (body.length > 4096) throw new HttpError(400, "The message can be up to 4096 characters.", { field: "body" });
  const bad = unknownBroadcastPlaceholders(body);
  if (bad.length) throw new HttpError(400, `Unknown field ${bad.map((b) => `{${b}}`).join(", ")} in the message.`, { field: "body" });
  if (input.source !== "zoho" && input.source !== "excel") throw new HttpError(400, "Unknown source.", { field: "source" });
  if (!input.recipients?.length) throw new HttpError(400, "Choose at least one number.", { field: "recipients" });
  if (input.recipients.length > MAX_RECIPIENTS) {
    throw new HttpError(400, `A broadcast can go to at most ${MAX_RECIPIENTS} numbers.`, { field: "recipients" });
  }

  const { rows: cs } = await db.query<{ default_country: string }>("select default_country from company_settings where company_id = $1", [companyId]);
  const country = cs[0]?.default_country ?? "LK";
  const seen = new Set<string>();
  const list: { pos: number; phone: string; name: string | null; contact: string | null }[] = [];
  const invalid: string[] = [];
  let invalidCount = 0;
  let duplicates = 0;
  for (const r of input.recipients) {
    const p = normalizePhone(r.phone, country);
    if (p.status !== "ok") {
      invalidCount++;
      if (invalid.length < MAX_INVALID_LISTED) invalid.push(String(r.phone ?? "").slice(0, 40));
      continue;
    }
    if (seen.has(p.e164!)) {
      duplicates++;
      continue;
    }
    seen.add(p.e164!);
    list.push({ pos: list.length + 1, phone: p.e164!, name: clip(r.name, 200), contact: clip(r.zohoContactId, 40) });
  }
  if (!list.length) {
    throw new HttpError(400, "None of these numbers can receive WhatsApp. Use mobile numbers, e.g. +94 77 123 4567.", { field: "recipients" });
  }

  if ((await wa.live(companyId)).state === "not_linked") {
    throw new HttpError(409, "Link WhatsApp first: Settings → WhatsApp → Show QR code.", { reason: "wa_not_linked" });
  }
  const fileIds = await checkFilesForSend(db, scope, input.fileIds ?? []);

  const id = randomUUID();
  const optedOut = await db.tx(async (t) => {
    await t.query(
      `insert into broadcasts (id, company_id, org_id, source, name, body, files) values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, companyId, scope.orgId, input.source, name, body, fileIds.length],
    );
    await t.query(
      `insert into broadcast_recipients (broadcast_id, company_id, position, phone_e164, name, zoho_contact_id)
       select $1, $2, r.pos, r.phone, r.name, r.contact
         from jsonb_to_recordset($3::jsonb) as r(pos int, phone text, name text, contact text)`,
      [id, companyId, JSON.stringify(list)],
    );
    const { rows } = await t.query(
      `update broadcast_recipients br set status = 'skipped', skip_reason = 'opted_out'
        where br.broadcast_id = $1
          and exists (select 1 from wa_opt_outs o where o.company_id = $2 and o.phone_e164 = br.phone_e164)
        returning br.id`,
      [id, companyId],
    );
    await bindFiles(t, companyId, fileIds, id);
    return rows.length;
  });

  try {
    await jobs.enqueueBroadcast({ companyId }, new Date(now()));
  } catch (err) {
    // Nothing stays "sending" without a job: the broadcast is removed and its files released.
    await db.query("delete from broadcasts where id = $1 and company_id = $2", [id, companyId]).catch(() => {});
    await releaseBatchFiles(db, companyId, id).catch(() => 0);
    throw err instanceof HttpError ? err : new HttpError(503, "Couldn't queue the broadcast. Try again in a moment.");
  }

  return { broadcastId: id, recipients: list.length - optedOut, optedOut, invalid, invalidCount, duplicates };
}

// ── pause, resume, cancel ────────────────────────────────────────────────────

async function changeStatus(db: Db, scope: BroadcastScope, id: string, from: BroadcastStatus[], set: string, message: string) {
  if (!UUID.test(id)) throw new HttpError(404, "Broadcast not found.");
  const { rows } = await db.query<{ id: string }>(
    `update broadcasts set ${set} where id = $1 and company_id = $2 and org_id = $3 and status = any($4) returning id`,
    [id, scope.companyId, scope.orgId, from],
  );
  if (rows[0]) return;
  const { rows: found } = await db.query("select 1 from broadcasts where id = $1 and company_id = $2 and org_id = $3", [
    id,
    scope.companyId,
    scope.orgId,
  ]);
  throw found[0] ? new HttpError(409, message) : new HttpError(404, "Broadcast not found.");
}

/** Stops sending until resumed (a message already going out still goes). */
export async function pauseBroadcast(db: Db, scope: BroadcastScope, id: string) {
  await changeStatus(db, scope, id, ["sending"], "status = 'paused', pause_reason = null, wait_reason = null, next_at = null", "This broadcast isn't sending.");
}

export async function resumeBroadcast(
  db: Db,
  jobs: Pick<JobQueue, "enqueueBroadcast">,
  scope: BroadcastScope,
  id: string,
  now: () => number = Date.now,
) {
  await changeStatus(db, scope, id, ["paused"], "status = 'sending', pause_reason = null, consecutive_failures = 0", "This broadcast isn't paused.");
  await jobs.enqueueBroadcast({ companyId: scope.companyId }, new Date(now()));
}

/** Stops for good: numbers not yet sent to are skipped, and the files are deleted. */
export async function cancelBroadcast(db: Db, scope: BroadcastScope, id: string) {
  await changeStatus(
    db,
    scope,
    id,
    ["sending", "paused"],
    "status = 'cancelled', finished_at = now(), wait_reason = null, next_at = null",
    "This broadcast has already finished.",
  );
  await db.query("update broadcast_recipients set status = 'skipped', skip_reason = 'cancelled' where broadcast_id = $1 and status = 'pending'", [id]);
  await releaseBatchFiles(db, scope.companyId, id).catch(() => 0);
}

// ── reading ──────────────────────────────────────────────────────────────────

export interface BroadcastCounts {
  total: number;
  pending: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  skipped: number;
}

export interface BroadcastView {
  id: string;
  source: BroadcastSource;
  name: string;
  body: string;
  status: BroadcastStatus;
  waitReason: WaitReason | null;
  nextAt: string | null;
  pauseReason: string | null;
  files: number;
  createdAt: string;
  finishedAt: string | null;
  counts: BroadcastCounts;
}

const VIEW_SQL = `
  select b.id, b.source, b.name, b.body, b.status, b.wait_reason, b.next_at, b.pause_reason, b.files, b.created_at, b.finished_at,
         count(r.id)::int as total,
         count(r.id) filter (where r.status in ('pending', 'sending'))::int as pending,
         count(r.id) filter (where r.status = 'sent')::int as sent,
         count(r.id) filter (where r.status = 'delivered')::int as delivered,
         count(r.id) filter (where r.status = 'read')::int as read,
         count(r.id) filter (where r.status = 'failed')::int as failed,
         count(r.id) filter (where r.status = 'skipped')::int as skipped
    from broadcasts b left join broadcast_recipients r on r.broadcast_id = b.id`;

type ViewRow = Row & {
  id: string;
  source: BroadcastSource;
  name: string;
  body: string;
  status: BroadcastStatus;
  wait_reason: WaitReason | null;
  next_at: Date | null;
  pause_reason: string | null;
  files: number;
  created_at: Date;
  finished_at: Date | null;
} & BroadcastCounts;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const toView = (r: ViewRow): BroadcastView => ({
  id: r.id,
  source: r.source,
  name: r.name,
  body: r.body,
  status: r.status,
  waitReason: r.status === "sending" ? r.wait_reason : null,
  nextAt: r.status === "sending" ? iso(r.next_at) : null,
  pauseReason: r.pause_reason,
  files: r.files,
  createdAt: iso(r.created_at)!,
  finishedAt: iso(r.finished_at),
  counts: { total: r.total, pending: r.pending, sent: r.sent, delivered: r.delivered, read: r.read, failed: r.failed, skipped: r.skipped },
});

/** The organization's broadcasts, newest first. */
export async function listBroadcasts(db: Db, scope: BroadcastScope, limit = 50): Promise<BroadcastView[]> {
  const { rows } = await db.query<ViewRow>(
    `${VIEW_SQL} where b.company_id = $1 and b.org_id = $2 group by b.id order by b.created_at desc, b.id limit $3`,
    [scope.companyId, scope.orgId, Math.max(1, Math.min(200, limit))],
  );
  return rows.map(toView);
}

export async function getBroadcast(db: Db, scope: BroadcastScope, id: string): Promise<BroadcastView> {
  if (!UUID.test(id)) throw new HttpError(404, "Broadcast not found.");
  const { rows } = await db.query<ViewRow>(`${VIEW_SQL} where b.id = $1 and b.company_id = $2 and b.org_id = $3 group by b.id`, [
    id,
    scope.companyId,
    scope.orgId,
  ]);
  if (!rows[0]) throw new HttpError(404, "Broadcast not found.");
  return toView(rows[0]);
}

export type RecipientStatus = "pending" | "sending" | "sent" | "delivered" | "read" | "failed" | "skipped";

export interface RecipientView {
  phone: string;
  name: string | null;
  status: RecipientStatus;
  skipReason: string | null;
  error: string | null;
  sentAt: string | null;
}

/** One broadcast's numbers, in send order (optionally one status). */
export async function listRecipients(
  db: Db,
  scope: BroadcastScope,
  id: string,
  f: { status?: RecipientStatus; page: number; pageSize: number },
): Promise<{ items: RecipientView[]; total: number; page: number; pageSize: number }> {
  await getBroadcast(db, scope, id); // 404 for another organization's
  const params: unknown[] = [id];
  let where = "broadcast_id = $1";
  if (f.status) {
    params.push(f.status);
    where += " and status = $2";
  }
  const { rows: t } = await db.query<{ n: number }>(`select count(*)::int as n from broadcast_recipients where ${where}`, params);
  const { rows } = await db.query<{
    phone_e164: string;
    name: string | null;
    status: RecipientStatus;
    skip_reason: string | null;
    error: string | null;
    sent_at: Date | null;
  }>(
    `select phone_e164, name, status, skip_reason, error, sent_at from broadcast_recipients where ${where}
      order by position limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`,
    params,
  );
  return {
    items: rows.map((r) => ({ phone: r.phone_e164, name: r.name, status: r.status, skipReason: r.skip_reason, error: r.error, sentAt: iso(r.sent_at) })),
    total: t[0]?.n ?? 0,
    page: f.page,
    pageSize: f.pageSize,
  };
}

export interface BroadcastOptions {
  whatsapp: string;
  dailyLimit: number;
  sentToday: number;
  remainingToday: number;
  batchSize: number;
  breakMinutes: number;
  minGapSeconds: number;
  maxGapSeconds: number;
  startHour: number;
  endHour: number;
  timeZone: string;
  maxRecipients: number;
  placeholders: readonly string[];
}

/** What the Broadcast page shows about limits before sending. */
export async function broadcastOptions(db: Db, env: Env, wa: Pick<WaSessions, "live">, scope: BroadcastScope): Promise<BroadcastOptions> {
  const [live, { rows }] = await Promise.all([
    wa.live(scope.companyId),
    db.query<{ n: number }>(
      "select count(*)::int as n from broadcast_recipients where company_id = $1 and sent_at > now() - interval '24 hours'",
      [scope.companyId],
    ),
  ]);
  const sent = rows[0]?.n ?? 0;
  return {
    whatsapp: live.state,
    dailyLimit: env.BROADCAST_DAILY_LIMIT,
    sentToday: sent,
    remainingToday: Math.max(0, env.BROADCAST_DAILY_LIMIT - sent),
    batchSize: env.BROADCAST_BATCH_SIZE,
    breakMinutes: env.BROADCAST_BREAK_MINUTES,
    minGapSeconds: env.BROADCAST_MIN_GAP_SECONDS,
    maxGapSeconds: env.BROADCAST_MAX_GAP_SECONDS,
    startHour: env.BROADCAST_START_HOUR,
    endHour: env.BROADCAST_END_HOUR,
    timeZone: env.APP_TIMEZONE,
    maxRecipients: MAX_RECIPIENTS,
    placeholders: BROADCAST_PLACEHOLDERS,
  };
}

// ── pacing ───────────────────────────────────────────────────────────────────

type PacingEnv = Pick<
  Env,
  | "APP_TIMEZONE"
  | "WA_SEND_MIN_GAP_SECONDS"
  | "BROADCAST_DAILY_LIMIT"
  | "BROADCAST_BATCH_SIZE"
  | "BROADCAST_BREAK_MINUTES"
  | "BROADCAST_MIN_GAP_SECONDS"
  | "BROADCAST_MAX_GAP_SECONDS"
  | "BROADCAST_START_HOUR"
  | "BROADCAST_END_HOUR"
>;

/** What the next message has to wait for (all times in ms). */
export interface PacingState {
  now: number;
  /** Broadcast messages sent in the 24 hours before `now`, and the oldest of them. */
  sentLast24h: number;
  oldestSentIn24h: number | null;
  /** End of the current batch break. */
  resumeAt: number | null;
  /** The last broadcast message plus its random gap. */
  nextSendAt: number | null;
  /** The company's last invoice or document sent. */
  lastOtherSentAt: number | null;
  /** Invoices or documents are waiting to go. */
  invoicesWaiting: boolean;
}

/** ±1/6 around `n`, at random. */
const jitter = (n: number, rand: () => number) => n + (rand() * 2 - 1) * (n / 6);
export const batchTarget = (env: PacingEnv, rand: () => number) => Math.max(1, Math.round(jitter(env.BROADCAST_BATCH_SIZE, rand)));
export const breakMs = (env: PacingEnv, rand: () => number) => Math.round(jitter(env.BROADCAST_BREAK_MINUTES, rand) * 60_000);
export const gapMs = (env: PacingEnv, rand: () => number) =>
  Math.round((env.BROADCAST_MIN_GAP_SECONDS + rand() * (env.BROADCAST_MAX_GAP_SECONDS - env.BROADCAST_MIN_GAP_SECONDS)) * 1000);

const hourFormats = new Map<string, Intl.DateTimeFormat>();
/** The hour (0-23) at `ms` in the time zone. */
export function localHour(ms: number, tz: string): number {
  let f = hourFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", hourCycle: "h23" });
    hourFormats.set(tz, f);
  }
  return Number(f.formatToParts(new Date(ms)).find((p) => p.type === "hour")?.value ?? 0) % 24;
}

export const inSendingHours = (env: PacingEnv, ms: number) => {
  const h = localHour(ms, env.APP_TIMEZONE);
  return h >= env.BROADCAST_START_HOUR && h < env.BROADCAST_END_HOUR;
};

/** The next time sending hours start after `ms` (on a quarter hour: every time zone's hours start on one). */
export function nextOpening(env: PacingEnv, ms: number): number {
  const step = 15 * 60_000;
  let t = Math.floor(ms / step) * step + step;
  for (let i = 0; i < 4 * 24 * 3; i++, t += step) if (inSendingHours(env, t)) return t;
  return ms + 60 * 60_000;
}

/**
 * When the next broadcast message may go, and why it waits; null = now. Every rule must hold, so
 * the latest of them wins (with sending hours checked last, against that time).
 */
export function nextSlot(env: PacingEnv, s: PacingState, rand: () => number = Math.random): { at: number; reason: WaitReason } | null {
  let at = s.now;
  let reason: WaitReason | null = null;
  const later = (t: number | null, why: WaitReason) => {
    if (t !== null && t > at) {
      at = t;
      reason = why;
    }
  };
  if (s.sentLast24h >= env.BROADCAST_DAILY_LIMIT) later((s.oldestSentIn24h ?? s.now) + 24 * 3600_000, "daily_limit");
  later(s.resumeAt, "batch_break");
  later(s.nextSendAt, "gap");
  later(s.lastOtherSentAt === null ? null : s.lastOtherSentAt + env.WA_SEND_MIN_GAP_SECONDS * 1000, "gap");
  if (s.invoicesWaiting) later(at + INVOICE_WAIT_MS, "invoices");
  if (!inSendingHours(env, at)) {
    // A few minutes past the opening, at random, so the day doesn't start on the dot.
    at = nextOpening(env, at) + Math.floor(rand() * 10 * 60_000);
    reason = "quiet_hours";
  }
  return reason && at > s.now ? { at, reason } : null;
}

// ── the job ──────────────────────────────────────────────────────────────────

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

/** The parts of WaSessions the broadcast sender uses (a fake one in tests). */
export type BroadcastWa = Pick<WaSessions, "live" | "lookupMany" | "send"> & { onIncomingText: WaIncomingListener | null };

export interface BroadcastWorkerDeps {
  now?: () => number;
  rand?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: Log;
  /** Delivery receipts that arrived before the message id was saved (SendWorker keeps them). */
  receipts?: { flushEarly(messageId: string): Promise<void> };
}

export type TickResult = "idle" | "waiting" | "sent" | "skipped" | "failed" | "paused" | "done";

/** "STOP", "stop.", "Unsubscribe": the person doesn't want broadcasts. */
export const isStopMessage = (text: string) => /^\s*(stop|unsubscribe)\s*[.!]*\s*$/i.test(text);

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** WhatsApp limits the number: no use trying again soon. */
const isRateLimit = (err: unknown) => {
  const e = err as { message?: unknown; output?: { statusCode?: unknown }; data?: unknown };
  return /rate-?overlimit|too many/i.test(String(e?.message ?? "")) || e?.output?.statusCode === 429 || e?.data === 429;
};

const fileContent = (f: BatchFile, caption?: string) =>
  f.kind === "pdf"
    ? { document: f.bytes, mimetype: FILE_MIME.pdf, fileName: f.name, ...(caption ? { caption } : {}) }
    : { image: f.bytes, mimetype: FILE_MIME[f.kind], ...(caption ? { caption } : {}) };

type Active = Row & {
  id: string;
  body: string;
  files: number;
  company_status: string;
  company_name: string;
  consecutive_failures: number;
};

export class BroadcastWorker {
  private chains = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly rand: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly db: Db,
    private readonly env: Env,
    private readonly wa: BroadcastWa,
    private readonly jobs: Pick<JobQueue, "enqueueBroadcast">,
    private readonly deps: BroadcastWorkerDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.rand = deps.rand ?? Math.random;
    this.sleep = deps.sleep ?? realSleep;
    wa.onIncomingText = (companyId, from, text) => {
      if (isStopMessage(text)) void this.optOut(companyId, from);
    };
  }

  /** Saves a STOP: no broadcast goes to the number again (also those already planned). */
  async optOut(companyId: string, phone: string) {
    try {
      await this.db.query("insert into wa_opt_outs (company_id, phone_e164) values ($1, $2) on conflict do nothing", [companyId, phone]);
      await this.db.query(
        `update broadcast_recipients set status = 'skipped', skip_reason = 'opted_out'
          where company_id = $1 and phone_e164 = $2 and status = 'pending'`,
        [companyId, phone],
      );
      this.deps.log?.info({ companyId, from: maskPhone(phone) }, "broadcast opt-out saved");
    } catch (err) {
      this.deps.log?.error({ companyId, err: (err as Error).message?.slice(0, 200) }, "broadcast opt-out failed");
    }
  }

  /** One job. One at a time per company. Never throws for send problems. */
  tick(job: BroadcastJob): Promise<TickResult> {
    const prev = this.chains.get(job.companyId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.tickNow(job.companyId));
    this.chains.set(job.companyId, run);
    const done = () => {
      if (this.chains.get(job.companyId) === run) this.chains.delete(job.companyId);
    };
    run.then(done, done);
    return run;
  }

  private async tickNow(companyId: string): Promise<TickResult> {
    const { db } = this;
    const now = this.now();
    const { rows } = await db.query<Active>(
      `select b.id, b.body, b.files, b.consecutive_failures, c.status as company_status, coalesce(o.zoho_org_name, c.name) as company_name
         from broadcasts b join companies c on c.id = b.company_id join zoho_orgs o on o.id = b.org_id
        where b.company_id = $1 and b.status = 'sending'
        order by b.created_at, b.id limit 1`,
      [companyId],
    );
    const b = rows[0];
    if (!b) return "idle";
    if (b.company_status !== "active") return this.pause(companyId, b.id, "The company is disabled.");

    const live = await this.wa.live(companyId);
    if (live.state === "not_linked") return this.pause(companyId, b.id, "WhatsApp isn't linked. Link it in Settings → WhatsApp, then resume.");
    if (live.state !== "connected") return this.wait(companyId, b.id, now + OFFLINE_RETRY_MS, "wa_offline");

    const slot = nextSlot(this.env, await this.pacingState(companyId, now), this.rand);
    if (slot) return this.wait(companyId, b.id, slot.at, slot.reason);

    const { rows: claimed } = await db.query<{ id: string; phone_e164: string; name: string | null }>(
      `update broadcast_recipients set status = 'sending'
        where id = (select id from broadcast_recipients where broadcast_id = $1 and status = 'pending'
                     order by position limit 1 for update skip locked)
          and status = 'pending'
        returning id, phone_e164, name`,
      [b.id],
    );
    const r = claimed[0];
    if (!r) return this.finish(companyId, b.id);

    const { rows: out } = await db.query("select 1 from wa_opt_outs where company_id = $1 and phone_e164 = $2", [companyId, r.phone_e164]);
    if (out[0]) return this.skip(companyId, r.id, "opted_out");

    let onWhatsApp: boolean;
    try {
      onWhatsApp = (await checkNumbers(db, this.wa, companyId, [r.phone_e164], { sleep: this.sleep, rand: this.rand })).get(r.phone_e164) === true;
    } catch (err) {
      await this.putBack(r.id);
      return this.wait(companyId, b.id, now + OFFLINE_RETRY_MS, "wa_offline", err);
    }
    if (!onWhatsApp) return this.skip(companyId, r.id, "not_on_whatsapp");

    let files: BatchFile[] = [];
    try {
      if (b.files) files = await readBatchFiles(db, this.env, companyId, b.id);
    } catch (err) {
      await this.putBack(r.id);
      return this.pause(companyId, b.id, "The attached files are no longer available. Cancel this broadcast and send it again.", err);
    }

    const jid = jidFromE164(r.phone_e164);
    const text = renderTemplate(b.body, { name: r.name?.trim() || NAME_FALLBACK, company_name: b.company_name });
    let messageId: string;
    try {
      // With files, the first one carries the message as its caption.
      messageId = await this.wa.send(companyId, jid, files[0] ? fileContent(files[0], text) : { text });
    } catch (err) {
      return this.sendFailed(companyId, b, r.id, now, err);
    }

    // The message is out. A database problem from here on must never lead to a second send:
    // the row then stays "sending" and recoverStuckBroadcasts explains it.
    try {
      await db.tx(async (t) => {
        await t.query(
          `update broadcast_recipients set status = 'sent', wa_message_id = $2, sent_at = $3, error = null
            where id = $1 and status = 'sending'`,
          [r.id, messageId, new Date(now)],
        );
        await t.query("update broadcasts set consecutive_failures = 0, wait_reason = null, next_at = null where id = $1", [b.id]);
        await this.recordSend(t, companyId, now);
      });
      await this.deps.receipts?.flushEarly(messageId);
    } catch (err) {
      this.deps.log?.error({ companyId, err: (err as Error).message?.slice(0, 200) }, "broadcast message sent but not saved");
    }
    this.deps.log?.info({ companyId, to: maskPhone(r.phone_e164) }, "broadcast message sent");

    for (const f of files.slice(1)) {
      await this.sleep(1500 + Math.floor(this.rand() * 1500));
      try {
        await this.wa.send(companyId, jid, fileContent(f));
      } catch {
        this.deps.log?.warn({ companyId }, "broadcast extra file not sent");
      }
    }
    await this.next(companyId);
    return "sent";
  }

  /** What pacing needs, from the database (times in ms). */
  private async pacingState(companyId: string, now: number): Promise<PacingState> {
    const day = new Date(now - 24 * 3600_000);
    const { rows } = await this.db.query<{
      sent: number;
      oldest: Date | null;
      resume_at: Date | null;
      next_send_at: Date | null;
      other: Date | null;
      waiting: boolean;
    }>(
      `select (select count(*) from broadcast_recipients where company_id = $1 and sent_at > $2)::int as sent,
              (select min(sent_at) from broadcast_recipients where company_id = $1 and sent_at > $2) as oldest,
              p.resume_at, p.next_send_at,
              greatest((select max(sent_at) from invoices where company_id = $1),
                       (select max(sent_at) from documents where company_id = $1)) as other,
              (exists (select 1 from invoices where company_id = $1 and (send_status = 'sending' or (send_status = 'queued' and send_at < $3)))
               or exists (select 1 from documents where company_id = $1 and (send_status = 'sending' or (send_status = 'queued' and send_at < $3)))) as waiting
         from (select 1) one left join broadcast_pacing p on p.company_id = $1`,
      [companyId, day, new Date(now + INVOICE_SOON_MS)],
    );
    const r = rows[0]!;
    const ms = (d: Date | null) => (d ? new Date(d).getTime() : null);
    return {
      now,
      sentLast24h: r.sent,
      oldestSentIn24h: ms(r.oldest),
      resumeAt: ms(r.resume_at),
      nextSendAt: ms(r.next_send_at),
      lastOtherSentAt: ms(r.other),
      invoicesWaiting: r.waiting,
    };
  }

  /**
   * Counts a message (sent or failed: both are traffic from the number) in the current batch, and
   * plans the next gap. A full batch starts a break; a long enough pause by itself counts as one.
   */
  private async recordSend(t: Db, companyId: string, now: number) {
    const { rows } = await t.query<{ batch_count: number; batch_target: number; last_sent_at: Date | null }>(
      "select batch_count, batch_target, last_sent_at from broadcast_pacing where company_id = $1 for update",
      [companyId],
    );
    const p = rows[0];
    let count = p?.batch_count ?? 0;
    let target = p?.batch_target ?? batchTarget(this.env, this.rand);
    const last = p?.last_sent_at ? new Date(p.last_sent_at).getTime() : null;
    if (last === null || now - last >= this.env.BROADCAST_BREAK_MINUTES * 60_000 * (5 / 6)) {
      count = 0;
      if (last !== null) target = batchTarget(this.env, this.rand);
    }
    count++;
    let resumeAt: Date | null = null;
    if (count >= target) {
      resumeAt = new Date(now + breakMs(this.env, this.rand));
      count = 0;
      target = batchTarget(this.env, this.rand);
    }
    await t.query(
      `insert into broadcast_pacing (company_id, batch_count, batch_target, resume_at, last_sent_at, next_send_at)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (company_id) do update set batch_count = excluded.batch_count, batch_target = excluded.batch_target,
         resume_at = coalesce(excluded.resume_at, broadcast_pacing.resume_at), last_sent_at = excluded.last_sent_at,
         next_send_at = excluded.next_send_at`,
      [companyId, count, target, resumeAt, new Date(now), new Date(now + gapMs(this.env, this.rand))],
    );
  }

  private async sendFailed(companyId: string, b: Active, recipientId: string, now: number, err: unknown): Promise<TickResult> {
    const { db } = this;
    if (err instanceof HttpError && err.extra.reason === "wa_not_connected") {
      await this.putBack(recipientId);
      return this.wait(companyId, b.id, now + OFFLINE_RETRY_MS, "wa_offline");
    }
    if (isRateLimit(err)) {
      // Nothing more today from this number: a long break, and the broadcast waits for the company.
      await this.putBack(recipientId);
      await db.query(
        `insert into broadcast_pacing (company_id, batch_count, batch_target, resume_at) values ($1, 0, $2, $3)
         on conflict (company_id) do update set batch_count = 0, resume_at = excluded.resume_at`,
        [companyId, batchTarget(this.env, this.rand), new Date(now + 6 * 3600_000)],
      );
      return this.pause(companyId, b.id, "WhatsApp is limiting messages from this number. Wait a few hours, then resume.", err);
    }

    const failures = await db.tx(async (t) => {
      await t.query(
        "update broadcast_recipients set status = 'failed', error = $2 where id = $1 and status = 'sending'",
        [recipientId, "WhatsApp didn't accept the message."],
      );
      const { rows } = await t.query<{ n: number }>(
        "update broadcasts set consecutive_failures = consecutive_failures + 1 where id = $1 returning consecutive_failures as n",
        [b.id],
      );
      await this.recordSend(t, companyId, now);
      return rows[0]?.n ?? 0;
    });
    this.deps.log?.warn({ companyId, err: (err as Error)?.message?.slice(0, 200) }, "broadcast message failed");
    if (failures >= this.env.BROADCAST_PAUSE_AFTER_FAILURES) {
      await db.query(
        `insert into broadcast_pacing (company_id, batch_count, batch_target, resume_at) values ($1, 0, $2, $3)
         on conflict (company_id) do update set batch_count = 0, resume_at = excluded.resume_at`,
        [companyId, batchTarget(this.env, this.rand), new Date(now + breakMs(this.env, this.rand))],
      );
      return this.pause(companyId, b.id, `${failures} messages in a row failed. Check WhatsApp on the phone, then resume.`);
    }
    await this.next(companyId);
    return "failed";
  }

  private async putBack(recipientId: string) {
    await this.db.query("update broadcast_recipients set status = 'pending' where id = $1 and status = 'sending'", [recipientId]);
  }

  private async skip(companyId: string, recipientId: string, reason: "opted_out" | "not_on_whatsapp"): Promise<TickResult> {
    await this.db.query("update broadcast_recipients set status = 'skipped', skip_reason = $2 where id = $1 and status = 'sending'", [
      recipientId,
      reason,
    ]);
    await this.next(companyId);
    return "skipped";
  }

  private async wait(companyId: string, broadcastId: string, at: number, reason: WaitReason, err?: unknown): Promise<TickResult> {
    if (err) this.deps.log?.warn({ companyId, err: (err as Error)?.message?.slice(0, 200) }, "broadcast waits");
    await this.db.query("update broadcasts set wait_reason = $2, next_at = $3 where id = $1 and status = 'sending'", [
      broadcastId,
      reason,
      new Date(at),
    ]);
    await this.jobs.enqueueBroadcast({ companyId }, new Date(at));
    return "waiting";
  }

  private async pause(companyId: string, broadcastId: string, reason: string, err?: unknown): Promise<TickResult> {
    if (err) this.deps.log?.warn({ companyId, err: (err as Error)?.message?.slice(0, 200) }, "broadcast paused");
    await this.db.query(
      "update broadcasts set status = 'paused', pause_reason = $2, wait_reason = null, next_at = null where id = $1 and status = 'sending'",
      [broadcastId, reason],
    );
    await this.next(companyId); // the company's other broadcasts (they meet the same checks)
    return "paused";
  }

  /** No number left to send to: done once nothing is still going out. Then the company's next broadcast. */
  private async finish(companyId: string, broadcastId: string): Promise<TickResult> {
    const { rows } = await this.db.query(
      `update broadcasts set status = 'done', finished_at = now(), wait_reason = null, next_at = null
        where id = $1 and status = 'sending'
          and not exists (select 1 from broadcast_recipients where broadcast_id = $1 and status in ('pending', 'sending'))
        returning id`,
      [broadcastId],
    );
    if (rows[0]) await releaseBatchFiles(this.db, companyId, broadcastId).catch(() => 0);
    await this.next(companyId);
    return "done";
  }

  /** Queues the company's next run for when the next message may go (the run checks everything again). */
  private async next(companyId: string) {
    const { rows } = await this.db.query<{ at: Date | null }>("select next_send_at as at from broadcast_pacing where company_id = $1", [companyId]);
    const at = Math.max(this.now(), rows[0]?.at ? new Date(rows[0].at).getTime() : 0);
    const { rows: more } = await this.db.query("select 1 from broadcasts where company_id = $1 and status = 'sending' limit 1", [companyId]);
    if (more[0]) await this.jobs.enqueueBroadcast({ companyId }, new Date(at));
  }
}

/**
 * Safety net, run every few minutes: a message "sending" for long is marked failed (it may have
 * gone out: never sent again), and each company with a broadcast still sending gets a run queued
 * (a lost job would otherwise stop it; at most one waits per company, so this adds nothing when
 * one is already there). Returns how many messages were marked failed.
 */
export async function recoverStuckBroadcasts(db: Db, jobs: Pick<JobQueue, "enqueueBroadcast">): Promise<number> {
  const { rows } = await db.query(
    `update broadcast_recipients
        set status = 'failed', error = 'Sending was interrupted. It may have reached the number: check the chat.'
      where status = 'sending' and updated_at < now() - make_interval(mins => $1)
      returning id`,
    [STUCK_SENDING_MINUTES],
  );
  const { rows: companies } = await db.query<{ company_id: string; next_at: Date | null }>(
    `select company_id, min(next_at) as next_at from broadcasts where status = 'sending' group by company_id`,
  );
  for (const c of companies) {
    const at = c.next_at && new Date(c.next_at).getTime() > Date.now() ? new Date(c.next_at) : new Date();
    await jobs.enqueueBroadcast({ companyId: c.company_id }, at).catch(() => null);
  }
  return rows.length;
}
