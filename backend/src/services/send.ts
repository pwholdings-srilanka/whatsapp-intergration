import { randomUUID } from "node:crypto";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { documentValues, invoiceValues, renderTemplate, unknownPlaceholders, type TemplateKind } from "../lib/messageTemplate.js";
import { maskPhone, normalizePhone } from "../lib/phone.js";
import { forgetAccessToken } from "../lib/zoho.js";
import {
  ZohoApiError,
  ZohoAuthError,
  ZohoBooksClient,
  ZohoLimitError,
  ZohoNotFoundError,
  type ZohoBooksOptions,
} from "../lib/zohoBooks.js";
import { getTemplate } from "../repos/messageTemplates.js";
import { ADAPTERS } from "../zoho/modules/index.js";
import type { DocType } from "../zoho/modules/types.js";
import { docStates } from "./documentSync.js";
import type { JobQueue, SendJob } from "./queue.js";
import { bindFiles, checkFilesForSend, FILE_MIME, readBatchFiles, releaseBatchFiles, type BatchFile } from "./sendFiles.js";
import { forgetTypedNumber, holdTypedNumber, typedNumber } from "./typedNumbers.js";
import type { WaSessions } from "./waSessions.js";
import { paymentVoucherPdf, VoucherDataError } from "./paymentVoucher.js";
import { orgZohoAccess } from "./zoho.js";
import { vendorpayments } from "../zoho/modules/vendorpayments.js";

/**
 * Sending invoices and other documents (quotations, orders, payments) on WhatsApp from the
 * company's linked device. One pipeline for both: only the table and a few columns differ.
 *
 *  1. queueSends / queueDocumentSends: in one statement, moves only this company's eligible rows to
 *     "queued" (so a double click can't send twice), plans a time for each (spaced a random 10-20 s
 *     apart, after anything of the company already planned), and queues one `wa.send` job per row.
 *     The first starts after the Undo window.
 *     After WA_SEND_BATCH_SIZE sends in a row the plan takes a break of about WA_SEND_BREAK_MINUTES.
 *  2. undoBatch: puts rows of a batch that haven't started back to their earlier status.
 *  3. SendWorker.process (the job): one send at a time per company, at least the minimum gap after
 *     the previous one, and the break if one is due (the job is then queued again for its end).
 *     Downloads the PDF from Zoho (memory only), checks the number is on WhatsApp, sends the PDF
 *     with the message as its caption, and records the message id.
 *  4. Receipts from the linked device move the row sent → delivered → read (never backwards).
 */

export const SEND_QUEUE = "wa.send";
export const MAX_ATTEMPTS = 3;
export const MAX_PER_REQUEST = 200;
const RETRY_BASE_MS = 60_000;

type SendStatus = "unsent" | "queued" | "sending" | "sent" | "delivered" | "read" | "failed";
type Kind = "invoice" | "document";

/** Table and column names per kind (constants: never from input). */
const T = {
  invoice: { table: "invoices", number: "invoice_number", eventCol: "invoice_id", order: "due_date nulls last, invoice_number" },
  document: { table: "documents", number: "doc_number", eventCol: "document_id", order: "doc_date nulls last, doc_number" },
} as const;
const KINDS: readonly Kind[] = ["invoice", "document"];

const jobKind = (job: SendJob): Kind => (job.kind === "document" ? "document" : "invoice");
const jobRowId = (job: SendJob): string => (job.kind === "document" ? job.documentId : job.invoiceId);

// ── queueing ─────────────────────────────────────────────────────────────────

export interface SendRequest {
  invoiceIds: string[];
  /** Also send invoices already sent (otherwise only unsent and failed ones). */
  resend: boolean;
  /** Message text with {placeholders}, as edited in the send window. */
  body: string;
  /** undefined = the company's default; null = the template already set on each invoice; or a Zoho template id. */
  zohoTemplateId?: string | null;
  /** The saved message template the text came from (for "save changes to the template"). */
  templateId?: string | null;
  saveToTemplate?: boolean;
  /** A number typed for this one send (one invoice only). Never saved: see typedNumbers.ts. */
  phone?: string;
  /** Extra files (uploaded PDFs or images) sent after the invoice's PDF, to everyone in this send. */
  fileIds?: string[];
}

export interface DocumentSendRequest {
  docType: DocType;
  documentIds: string[];
  resend: boolean;
  body: string;
  templateId?: string | null;
  saveToTemplate?: boolean;
  /** A number typed for this one send (one document only). Never saved: see typedNumbers.ts. */
  phone?: string;
  /** Extra files (uploaded PDFs or images) sent after the document's PDF, to everyone in this send. */
  fileIds?: string[];
}

export type SkipReason = "not_found" | "removed" | "no_number" | "invalid_number" | "already_queued" | "already_sent" | "daily_limit";

export const SKIP_TEXT: Record<SkipReason, string> = {
  not_found: "not found",
  removed: "voided or deleted in Zoho Books",
  no_number: "no WhatsApp number",
  invalid_number: "the number can't receive WhatsApp",
  already_queued: "already being sent",
  already_sent: "already sent",
  daily_limit: "over today's sending limit",
};

export interface QueueResult {
  batchId: string | null;
  queued: number;
  firstAt: string | null;
  lastAt: string | null;
  undoSeconds: number;
  skipped: { id: string; number: string | null; reason: SkipReason }[];
  remainingToday: number;
  /** Masked (••••4567) when the send goes to a typed number. */
  to?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Sends in the last 24 hours plus sends already planned (any document): what counts against the daily limit. */
async function usedToday(db: Db, companyId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `select (select count(*) from message_events
              where company_id = $1 and status = 'sent' and created_at > now() - interval '24 hours')::int
          + (select count(*) from invoices where company_id = $1 and send_status in ('queued', 'sending'))::int
          + (select count(*) from documents where company_id = $1 and send_status in ('queued', 'sending'))::int as n`,
    [companyId],
  );
  return rows[0]?.n ?? 0;
}

export interface SendOptions {
  undoSeconds: number;
  minGapSeconds: number;
  maxGapSeconds: number;
  /** Sends in a row before a break (0 = no breaks), and the break. */
  batchSize: number;
  breakMinutes: number;
  dailyLimit: number;
  remainingToday: number;
  whatsapp: string;
  zohoConnected: boolean;
  zohoTemplate: { id: string; name: string } | null;
}

/**
 * The organization a send is from. WhatsApp, pacing and the daily limit are the company's (one
 * WhatsApp account for every organization); the documents, templates and Zoho connection are the
 * organization's.
 */
export interface SendScope {
  companyId: string;
  /** zoho_orgs.id */
  orgId: string;
}

/** What the send window needs to know before sending. */
export async function sendOptions(db: Db, env: Env, wa: WaSessions, scope: SendScope): Promise<SendOptions> {
  const { companyId } = scope;
  const [used, live, { rows }] = await Promise.all([
    usedToday(db, companyId),
    wa.live(companyId),
    db.query<{ zoho_template_id: string | null; zoho_template_name: string | null; connected: boolean }>(
      `select zoho_template_id, zoho_template_name,
              (zoho_refresh_token_enc is not null and zoho_connected_at is not null and not zoho_needs_reconnect) as connected
         from zoho_orgs where id = $1 and company_id = $2`,
      [scope.orgId, companyId],
    ),
  ]);
  const r = rows[0];
  return {
    undoSeconds: env.WA_SEND_UNDO_SECONDS,
    minGapSeconds: env.WA_SEND_MIN_GAP_SECONDS,
    maxGapSeconds: env.WA_SEND_MAX_GAP_SECONDS,
    batchSize: env.WA_SEND_BATCH_SIZE,
    breakMinutes: env.WA_SEND_BREAK_MINUTES,
    dailyLimit: env.WA_DAILY_SEND_LIMIT,
    remainingToday: Math.max(0, env.WA_DAILY_SEND_LIMIT - used),
    whatsapp: live.state,
    zohoConnected: Boolean(r?.connected),
    zohoTemplate: r?.zoho_template_id ? { id: r.zoho_template_id, name: r.zoho_template_name ?? "" } : null,
  };
}

const gapMs = (env: Env, rand: () => number) =>
  Math.round((env.WA_SEND_MIN_GAP_SECONDS + rand() * (env.WA_SEND_MAX_GAP_SECONDS - env.WA_SEND_MIN_GAP_SECONDS)) * 1000);

// ── batches: a break after WA_SEND_BATCH_SIZE invoices and documents in a row ──

type BatchEnv = Pick<Env, "WA_SEND_BATCH_SIZE" | "WA_SEND_BREAK_MINUTES">;
/** The shortest pause that counts as a break (a break is WA_SEND_BREAK_MINUTES ±1/6). */
export const minBreakMs = (env: BatchEnv) => Math.round(env.WA_SEND_BREAK_MINUTES * 60_000 * (5 / 6));
export const sendBreakMs = (env: BatchEnv, rand: () => number) => Math.round(env.WA_SEND_BREAK_MINUTES * 60_000 * (5 / 6 + rand() / 3));

/**
 * Sends in the run that a send at `at` would join: `timesDesc` (newest first) counted back to the
 * first pause of at least `minBreak`. 0 when `at` itself comes after such a pause.
 */
export function runLength(timesDesc: number[], at: number, minBreak: number): number {
  if (!timesDesc.length || at - timesDesc[0]! >= minBreak) return 0;
  let n = 1;
  while (n < timesDesc.length && timesDesc[n - 1]! - timesDesc[n]! < minBreak) n++;
  return n;
}

/** The company's latest send times (ms, newest first): sent ones, and with `planned` the queued ones too. */
async function recentSendTimes(db: Pick<Db, "query">, companyId: string, limit: number, planned: boolean): Promise<number[]> {
  const queued = planned
    ? `union all select send_at from invoices where company_id = $1 and send_status in ('queued', 'sending') and send_at is not null
       union all select send_at from documents where company_id = $1 and send_status in ('queued', 'sending') and send_at is not null`
    : "";
  const { rows } = await db.query<{ t: Date }>(
    `select t from (
       select sent_at as t from invoices where company_id = $1 and sent_at is not null
       union all select sent_at from documents where company_id = $1 and sent_at is not null
       ${queued}) x
      order by t desc limit $2`,
    [companyId, limit],
  );
  return rows.map((r) => new Date(r.t).getTime());
}

/** Queues invoices. */
export async function queueSends(
  db: Db,
  env: Env,
  wa: WaSessions,
  jobs: JobQueue,
  scope: SendScope,
  req: SendRequest,
  rand: () => number = Math.random,
): Promise<QueueResult> {
  return queueRows(db, env, wa, jobs, scope, { ...req, kind: "invoice", docType: null, ids: req.invoiceIds }, rand);
}

/** Queues documents of one type (quotations, sales orders, ...). The type must be turned on. */
export async function queueDocumentSends(
  db: Db,
  env: Env,
  wa: WaSessions,
  jobs: JobQueue,
  scope: SendScope,
  req: DocumentSendRequest,
  rand: () => number = Math.random,
): Promise<QueueResult> {
  const { rows } = await db.query<{ doc_settings: unknown }>("select doc_settings from zoho_orgs where id = $1 and company_id = $2", [
    scope.orgId,
    scope.companyId,
  ]);
  if (!docStates(rows[0]?.doc_settings)[req.docType].enabled) {
    const a = ADAPTERS[req.docType];
    throw new HttpError(409, `Turn on ${a.plural.toLowerCase()} in Settings → Sync first.`, { reason: "doc_type_off" });
  }
  return queueRows(db, env, wa, jobs, scope, { ...req, kind: "document", ids: req.documentIds, zohoTemplateId: null }, rand);
}

interface QueueInput {
  kind: Kind;
  docType: DocType | null;
  ids: string[];
  resend: boolean;
  body: string;
  zohoTemplateId?: string | null;
  templateId?: string | null;
  saveToTemplate?: boolean;
  phone?: string;
  fileIds?: string[];
}

/** Checks a number typed for one send; returns it in E.164. */
async function typedPhone(db: Db, companyId: string, req: QueueInput, noun: string): Promise<string> {
  if (new Set(req.ids).size !== 1) {
    throw new HttpError(400, `You can change the number only when you send one ${noun}.`, { field: "phone" });
  }
  const { rows } = await db.query<{ default_country: string }>("select default_country from company_settings where company_id = $1", [companyId]);
  const p = normalizePhone(req.phone, rows[0]?.default_country ?? "LK");
  if (p.status !== "ok") throw new HttpError(400, "Enter a valid mobile number, e.g. +94 77 123 4567.", { field: "phone" });
  return p.e164!;
}

async function queueRows(
  db: Db,
  env: Env,
  wa: WaSessions,
  jobs: JobQueue,
  scope: SendScope,
  req: QueueInput,
  rand: () => number,
): Promise<QueueResult> {
  const { companyId, orgId } = scope;
  const k = T[req.kind];
  const templateKind: TemplateKind = req.docType ?? "invoice";
  const ids = [...new Set(req.ids)].filter((id) => UUID.test(id));
  const bad = unknownPlaceholders(req.body, templateKind);
  if (bad.length) throw new HttpError(400, `Unknown field ${bad.map((b) => `{${b}}`).join(", ")} in the message.`, { field: "body" });
  const noun = req.docType ? ADAPTERS[req.docType].noun : "invoice";
  // A typed number replaces the saved one for this send, so the saved number doesn't need to be usable.
  const typed = req.phone !== undefined ? await typedPhone(db, companyId, req, noun) : null;
  const phoneFilter = typed ? "" : " and phone_status = 'ok'";

  const opts = await sendOptions(db, env, wa, scope);
  if (opts.whatsapp === "not_linked") {
    throw new HttpError(409, "Link WhatsApp first: Settings → WhatsApp → Show QR code.", { reason: "wa_not_linked" });
  }
  if (!opts.zohoConnected) throw new HttpError(409, "Connect Zoho Books first.", { reason: "zoho_not_connected" });
  const fileIds = await checkFilesForSend(db, scope, req.fileIds ?? []);

  if (req.saveToTemplate && req.templateId) {
    const t = await getTemplate(db, orgId, req.templateId); // 404 for another organization's template
    if (t.docType !== templateKind) throw new HttpError(404, "Template not found.");
    await db.query("update message_templates set body = $3 where org_id = $1 and id = $2", [orgId, req.templateId, req.body]);
  }

  const zohoTemplateId = req.kind === "invoice" ? (req.zohoTemplateId === undefined ? (opts.zohoTemplate?.id ?? null) : req.zohoTemplateId) : null;
  const batchId = randomUUID();
  // Documents: only rows of the requested type.
  const typeFilter = req.docType ? " and doc_type = $6" : " and $6::text is null";
  const typeParam = req.docType ? [req.docType] : [];

  const planned = await db.tx(async (t) => {
    // One planner per company at a time: the send times and the daily count stay consistent.
    await t.query("select 1 from company_settings where company_id = $1 for update", [companyId]);
    const remaining = Math.max(0, env.WA_DAILY_SEND_LIMIT - (await usedToday(t, companyId)));
    // After anything of this company already planned, invoices and documents alike.
    const { rows: last } = await t.query<{ at: Date | null; now: Date }>(
      `select greatest(
                (select max(send_at) from invoices where company_id = $1 and send_status in ('queued', 'sending')),
                (select max(send_at) from documents where company_id = $1 and send_status in ('queued', 'sending'))) as at,
              now() as now`,
      [companyId],
    );
    if (!remaining || !ids.length) return [];

    // The guard against double sends: only rows still eligible are moved, in one statement.
    const { rows } = await t.query<{ id: string; prev: SendStatus }>(
      `with c as (
         select id, send_status from ${k.table}
          where org_id = $7 and company_id = $1 and id = any($2::uuid[]) and removed_at is null${phoneFilter}
            and (send_status in ('unsent', 'failed') or ($3 and send_status in ('sent', 'delivered', 'read')))${typeFilter}
          order by ${k.order}
          limit $4
          for update skip locked)
       update ${k.table} i
          set send_prev_status = c.send_status, send_status = 'queued', send_batch_id = $5,
              send_attempts = 0, last_error = null, last_error_at = null
         from c
        where i.id = c.id and i.send_status = c.send_status
        returning i.id, c.send_status as prev`,
      [companyId, ids, req.resend, remaining, batchId, req.docType ?? null, orgId],
    );
    if (!rows.length) return [];
    // The extra files now belong to this batch (deleted once it's done or undone).
    await bindFiles(t, companyId, fileIds, batchId);

    const now = new Date(last[0]!.now).getTime();
    let at = Math.max(now + env.WA_SEND_UNDO_SECONDS * 1000, last[0]!.at ? new Date(last[0]!.at).getTime() + gapMs(env, rand) : 0);
    // Batches: counted on from what was sent and planned last (invoices and documents together).
    const batch = env.WA_SEND_BATCH_SIZE;
    const times = batch ? await recentSendTimes(t, companyId, batch, true) : [];
    let run = batch ? runLength(times, at, minBreakMs(env)) : 0;
    let prevAt = times[0] ?? 0;
    const plan = rows.map((r, i) => {
      if (i > 0) at += gapMs(env, rand);
      if (batch && run >= batch) {
        at = Math.max(at, prevAt + sendBreakMs(env, rand));
        run = 0;
      }
      run++;
      prevAt = at;
      return { id: r.id, prev: r.prev, at: new Date(at).toISOString() };
    });
    await t.query(
      `update ${k.table} i set send_at = p.at
         from jsonb_to_recordset($2::jsonb) as p(id uuid, at timestamptz)
        where i.company_id = $1 and i.id = p.id`,
      [companyId, JSON.stringify(plan)],
    );
    await t.query(
      `insert into message_events (company_id, ${k.eventCol}, wa_message_id, status)
       select $1, p.id, 'queued:' || p.id || ':' || $3, 'queued' from jsonb_to_recordset($2::jsonb) as p(id uuid)`,
      [companyId, JSON.stringify(plan), batchId],
    );
    return plan;
  });

  // Queue the jobs. If the queue is down, nothing stays "queued" for ever.
  try {
    const jobIds: { id: string; job: string | null }[] = [];
    for (const p of planned) {
      if (typed) holdTypedNumber(companyId, batchId, p.id, typed, new Date(p.at));
      const base = {
        companyId,
        batchId,
        body: req.body,
        zohoTemplateId,
        attempt: 1,
        ...(typed ? { typedNumber: true as const } : {}),
        ...(fileIds.length ? { files: fileIds.length } : {}),
      };
      const job: SendJob = req.kind === "document" ? { ...base, kind: "document", documentId: p.id } : { ...base, invoiceId: p.id };
      jobIds.push({ id: p.id, job: await jobs.enqueueSend(job, new Date(p.at)) });
    }
    if (jobIds.length) {
      await db.query(
        `update ${k.table} i set send_job_id = j.job from jsonb_to_recordset($2::jsonb) as j(id uuid, job text)
          where i.company_id = $1 and i.id = j.id`,
        [companyId, JSON.stringify(jobIds)],
      );
    }
  } catch (err) {
    await undoBatch(db, jobs, companyId, batchId).catch(() => {});
    throw err instanceof HttpError ? err : new HttpError(503, "Couldn't queue the messages. Try again in a moment.");
  }

  // Why the others weren't queued.
  const queuedIds = new Set(planned.map((p) => p.id));
  const rest = req.ids.filter((id) => !queuedIds.has(id));
  const skipped: QueueResult["skipped"] = [];
  if (rest.length) {
    const valid = [...new Set(rest)].filter((id) => UUID.test(id));
    const { rows } = valid.length
      ? await db.query<{ id: string; number: string; removed: boolean; phone_status: string; send_status: SendStatus }>(
          `select id, ${k.number} as number, removed_at is not null as removed, phone_status, send_status
             from ${k.table} where org_id = $1 and id = any($2::uuid[])${req.docType ? " and doc_type = $3" : ""}`,
          [orgId, valid, ...typeParam],
        )
      : { rows: [] };
    const found = new Map(rows.map((r) => [r.id, r]));
    for (const id of new Set(rest)) {
      const r = found.get(id);
      let reason: SkipReason;
      if (!r) reason = "not_found";
      else if (r.removed) reason = "removed";
      else if (!typed && r.phone_status === "missing") reason = "no_number";
      else if (!typed && r.phone_status !== "ok") reason = "invalid_number";
      else if (r.send_status === "queued" || r.send_status === "sending") reason = "already_queued";
      else if (!req.resend && ["sent", "delivered", "read"].includes(r.send_status)) reason = "already_sent";
      else reason = "daily_limit";
      skipped.push({ id, number: r?.number ?? null, reason });
    }
  }

  return {
    batchId: planned.length ? batchId : null,
    queued: planned.length,
    firstAt: planned[0]?.at ?? null,
    lastAt: planned.at(-1)?.at ?? null,
    undoSeconds: env.WA_SEND_UNDO_SECONDS,
    skipped,
    remainingToday: Math.max(0, env.WA_DAILY_SEND_LIMIT - (await usedToday(db, companyId))),
    ...(typed && planned.length ? { to: maskPhone(typed) } : {}),
  };
}

/** Undo: rows of the batch (invoices or documents) that haven't started go back to their earlier status. */
export async function undoBatch(db: Db, jobs: Pick<JobQueue, "cancelSends">, companyId: string, batchId: string) {
  if (!UUID.test(batchId)) throw new HttpError(404, "Nothing to undo.");
  let restored = 0;
  let alreadySent = 0;
  for (const kind of KINDS) {
    const k = T[kind];
    const { rows } = await db.query<{ id: string; send_job_id: string | null }>(
      `with t as (
         select id, send_job_id from ${k.table}
          where company_id = $1 and send_batch_id = $2 and send_status = 'queued'
          for update)
       update ${k.table} i
          set send_status = coalesce(i.send_prev_status, 'unsent'), send_prev_status = null, send_batch_id = null,
              send_at = null, send_job_id = null, last_error = null, last_error_at = null
         from t
        where i.id = t.id and i.send_status = 'queued'
        returning i.id, t.send_job_id`,
      [companyId, batchId],
    );
    for (const r of rows) forgetTypedNumber(companyId, batchId, r.id);
    if (rows.length) {
      await db.query("delete from message_events where company_id = $1 and wa_message_id = any($2)", [
        companyId,
        rows.map((r) => `queued:${r.id}:${batchId}`),
      ]);
    }
    const jobIds = rows.map((r) => r.send_job_id).filter((x): x is string => !!x);
    if (jobIds.length) await jobs.cancelSends(jobIds).catch(() => {}); // the job also re-checks the status
    const { rows: left } = await db.query<{ n: number }>(
      `select count(*)::int as n from ${k.table} where company_id = $1 and send_batch_id = $2 and send_status in ('sending', 'sent', 'delivered', 'read', 'failed')`,
      [companyId, batchId],
    );
    restored += rows.length;
    alreadySent += left[0]?.n ?? 0;
  }
  await releaseBatchFiles(db, companyId, batchId).catch(() => 0); // nothing left to send: the extra files go
  return { restored, alreadySent };
}

// ── the job ──────────────────────────────────────────────────────────────────

/** A send problem: `retry` = worth trying again later. */
export class SendError extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Plain messages for the company; never the raw text from Zoho or WhatsApp. `noun`: "invoice", "quotation", ... */
export function classifySendError(err: unknown, noun = "invoice"): SendError {
  if (err instanceof SendError) return err;
  if (err instanceof HttpError && err.extra.reason === "wa_not_connected") {
    return new SendError("WhatsApp isn't connected. Open Settings → WhatsApp to reconnect.", true, "wa_offline");
  }
  if (err instanceof VoucherDataError) return new SendError(`Couldn't make the payment voucher: ${err.message}`, false, "voucher_data");
  if (err instanceof ZohoAuthError) return new SendError("Zoho Books rejected the connection. Connect Zoho Books again.", false, "zoho_auth");
  if (err instanceof HttpError) {
    const reason = err.extra.reason;
    if (reason === "invalid_grant" || reason === "invalid_code" || reason === "no_access" || reason === "zoho_not_connected") {
      return new SendError("Zoho Books rejected the connection. Connect Zoho Books again.", false, "zoho_auth");
    }
    if (reason === "rate_limited") return new SendError("Zoho is limiting requests right now.", true, "zoho_rate");
    return new SendError("Couldn't reach Zoho Books.", true, "zoho_unreachable");
  }
  if (err instanceof ZohoNotFoundError) return new SendError(`This ${noun} no longer exists in Zoho Books.`, false, "zoho_not_found");
  if (err instanceof ZohoLimitError) {
    return err.kind === "daily"
      ? new SendError("Zoho's daily API limit is used up. Try again tomorrow.", false, "zoho_daily")
      : new SendError("Zoho is limiting requests right now.", true, "zoho_rate");
  }
  if (err instanceof ZohoApiError) return new SendError(`Couldn't download the ${noun} PDF from Zoho Books.`, true, "zoho_pdf");
  return new SendError("WhatsApp didn't accept the message.", true, "wa_send");
}

type ReceiptStatus = "sent" | "delivered" | "read" | "failed";

/** WhatsApp's status numbers: 0 error, 1 pending, 2 server ack, 3 delivered, 4 read, 5 played. */
export function receiptStatus(n: number): ReceiptStatus | null {
  return n === 0 ? "failed" : n === 2 ? "sent" : n === 3 ? "delivered" : n === 4 || n === 5 ? "read" : null;
}

/**
 * Applies a receipt: sent → delivered → read, never backwards; "failed" only over sent/delivered.
 * Returns false when no invoice or document of this company has that message id (yet).
 */
export async function applyReceipt(db: Db, companyId: string, messageId: string, status: ReceiptStatus): Promise<boolean> {
  for (const kind of KINDS) {
    const k = T[kind];
    const { rows } = await db.query<{ id: string; send_status: SendStatus }>(
      `select id, send_status from ${k.table} where company_id = $1 and last_wa_message_id = $2`,
      [companyId, messageId],
    );
    const row = rows[0];
    if (!row) continue;
    const allowed: Record<ReceiptStatus, SendStatus[]> = {
      sent: [],
      delivered: ["sent"],
      read: ["sent", "delivered"],
      failed: ["sent", "delivered"],
    };
    if (allowed[status].includes(row.send_status)) {
      await db.query(
        `update ${k.table} set send_status = $3,
                last_error = case when $3 = 'failed' then 'WhatsApp couldn''t deliver the message.' else last_error end,
                last_error_at = case when $3 = 'failed' then now() else last_error_at end
          where company_id = $1 and id = $2 and send_status = any($4)`,
        [companyId, row.id, status, allowed[status]],
      );
    }
    await db.query(
      `insert into message_events (company_id, ${k.eventCol}, wa_message_id, status) values ($1, $2, $3, $4)
       on conflict (wa_message_id, status) do nothing`,
      [companyId, row.id, messageId, status],
    );
    return true;
  }
  return applyBroadcastReceipt(db, companyId, messageId, status);
}

/** The same for a broadcast message: sent → delivered → read, never backwards. */
async function applyBroadcastReceipt(db: Db, companyId: string, messageId: string, status: ReceiptStatus): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>("select id from broadcast_recipients where company_id = $1 and wa_message_id = $2", [
    companyId,
    messageId,
  ]);
  if (!rows[0]) return false;
  const allowed: Record<ReceiptStatus, string[]> = { sent: [], delivered: ["sent"], read: ["sent", "delivered"], failed: ["sent", "delivered"] };
  if (allowed[status].length) {
    await db.query(
      `update broadcast_recipients set status = $3,
              error = case when $3 = 'failed' then 'WhatsApp couldn''t deliver the message.' else error end
        where id = $1 and company_id = $2 and status = any($4)`,
      [rows[0].id, companyId, status, allowed[status]],
    );
  }
  return true;
}

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };

export interface SendWorkerDeps {
  zoho?: Partial<Pick<ZohoBooksOptions, "fetch" | "sleep" | "minIntervalMs" | "rateLimitWaitMs" | "rateLimitRetries">>;
  sleep?: (ms: number) => Promise<void>;
  rand?: () => number;
  log?: Log;
}

/** A row moved to "sending", with everything needed to send it. */
interface Claimed {
  /** The organization the row belongs to (its Zoho connection makes the PDF). */
  orgId: string;
  zohoId: string;
  phone: string | null;
  companyStatus: string;
  /** Values for the message's {placeholders}. */
  values: Record<string, string>;
  fileName: string;
  /** null = invoice (its own PDF call, with the chosen Zoho template); else the module path. */
  pdfPath: string | null;
  /** "invoice", "quotation", ... for messages. */
  noun: string;
  /** Heading of the Payment Voucher (payments made). */
  companyName?: string;
  /** The document's currency, if Zoho's record has none. */
  currency?: string | null;
  /** The job asked for a typed number, and it was no longer held (e.g. the API restarted). */
  typedLost?: boolean;
}

/** Queued this long past its planned time, or "sending" this long, means its job was lost. */
export const STUCK_QUEUED_MINUTES = 60;
export const STUCK_SENDING_MINUTES = 30;

/**
 * Safety net for sends whose job was lost (e.g. the server stopped, or the database was unavailable
 * when the job ran). Marks them failed with a plain reason so the company can Retry. Returns how many.
 */
export async function recoverStuckSends(db: Db): Promise<number> {
  let n = 0;
  for (const kind of KINDS) {
    const k = T[kind];
    const { rows } = await db.query<{ id: string; company_id: string; was: string; batch: string | null }>(
      `update ${k.table} i
          set send_status = 'failed', last_error_at = now(), send_batch_id = null, send_job_id = null, send_at = null,
              last_error = case when i.send_status = 'sending'
                then 'Sending was interrupted. It may have reached the ${kind === "invoice" ? "customer" : "contact"}: check the chat before you retry.'
                else 'Sending was interrupted before it started. Select Retry to send it.' end
         from (select id, send_status as was, send_batch_id as batch from ${k.table}
                where (send_status = 'queued' and send_at < now() - make_interval(mins => $1))
                   or (send_status = 'sending' and updated_at < now() - make_interval(mins => $2))
                for update skip locked) s
        where i.id = s.id
        returning i.id, i.company_id, s.was, s.batch`,
      [STUCK_QUEUED_MINUTES, STUCK_SENDING_MINUTES],
    );
    for (const r of rows) {
      await db.query(
        `insert into message_events (company_id, ${k.eventCol}, wa_message_id, status, error_code, error_text)
         values ($1, $2, $3, 'failed', 'interrupted', 'Sending was interrupted.') on conflict (wa_message_id, status) do nothing`,
        [r.company_id, r.id, `interrupted:${r.id}:${r.batch ?? "none"}`],
      );
    }
    n += rows.length;
  }
  return n;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** "Invoice-INV-000123.pdf", "Quotation-QT-00012.pdf": safe characters only. */
export const pdfFileName = (prefix: string, n: string) => `${prefix}-${n.replace(/[^\w.-]+/g, "-").slice(0, 80) || prefix.toLowerCase()}.pdf`;

/**
 * Runs `wa.send` jobs. Keeps sends of one company strictly one after another, at least the
 * minimum gap apart (even if jobs pile up after a restart), and handles WhatsApp receipts.
 */
/** What a `wa.send` job did. deferred = a batch break was due: the send is queued again for its end. */
export type SendOutcome = "sent" | "skipped" | "retry" | "failed" | "deferred";
const DEFERRED = Symbol("deferred");

export class SendWorker {
  private chains = new Map<string, Promise<unknown>>();
  private lastSent = new Map<string, number>();
  /** Receipts that arrived before the message id was saved (WhatsApp can be that fast). */
  private early = new Map<string, { companyId: string; status: ReceiptStatus }[]>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly rand: () => number;

  constructor(
    private readonly db: Db,
    private readonly env: Env,
    private readonly wa: WaSessions,
    private readonly jobs: Pick<JobQueue, "enqueueSend">,
    private readonly deps: SendWorkerDeps = {},
  ) {
    this.sleep = deps.sleep ?? realSleep;
    this.rand = deps.rand ?? Math.random;
    wa.onMessageStatus = (companyId, id, n) => {
      const status = receiptStatus(n);
      if (status) void this.onReceipt(companyId, id, status);
    };
  }

  async onReceipt(companyId: string, messageId: string, status: ReceiptStatus) {
    try {
      if (await applyReceipt(this.db, companyId, messageId, status)) return;
      const list = this.early.get(messageId) ?? [];
      list.push({ companyId, status });
      this.early.set(messageId, list);
      setTimeout(() => this.early.delete(messageId), 120_000).unref?.();
    } catch (err) {
      this.deps.log?.error({ err: (err as Error).name, companyId }, "whatsapp receipt failed");
    }
  }

  /** Applies receipts that arrived before this message id was saved (used by the broadcast sender too). */
  async flushEarly(messageId: string) {
    for (const e of this.early.get(messageId) ?? []) await applyReceipt(this.db, e.companyId, messageId, e.status);
    this.early.delete(messageId);
  }

  /** One job. Never throws for send problems: they are saved on the invoice or document. */
  process(job: SendJob): Promise<SendOutcome> {
    const prev = this.chains.get(job.companyId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.processNow(job));
    this.chains.set(job.companyId, run);
    const done = () => {
      if (this.chains.get(job.companyId) === run) this.chains.delete(job.companyId);
    };
    run.then(done, done);
    return run;
  }

  private async stillQueued(job: SendJob): Promise<boolean> {
    const { rows } = await this.db.query(
      `select 1 from ${T[jobKind(job)].table} where id = $1 and company_id = $2 and send_status = 'queued' and send_batch_id = $3`,
      [jobRowId(job), job.companyId, job.batchId],
    );
    return rows.length > 0;
  }

  private async processNow(job: SendJob): Promise<SendOutcome> {
    let row: Claimed | undefined | typeof DEFERRED;
    try {
      row = await this.claim(job);
    } catch (err) {
      // Nothing has been sent yet (e.g. the database was briefly unavailable): try again shortly.
      return this.retryBeforeSend(job, err);
    }
    if (row === DEFERRED) return "deferred"; // a break is due: queued again for its end
    if (!row) return "skipped"; // undone (which forgets a typed number), or handled by another job
    const out = await this.sendClaimed(job, row);
    // Sent or failed for good: the typed number isn't needed any more. A retry keeps it.
    if (job.typedNumber && out !== "retry") forgetTypedNumber(job.companyId, job.batchId, jobRowId(job));
    // The batch's extra files go once nothing in it is still waiting.
    if (job.files && out !== "retry") await releaseBatchFiles(this.db, job.companyId, job.batchId).catch(() => 0);
    return out;
  }

  /** A database problem before anything was sent: queue the same send again in a minute. */
  private async retryBeforeSend(job: SendJob, err: unknown): Promise<"retry"> {
    const kind = jobKind(job);
    this.deps.log?.warn({ companyId: job.companyId, err: (err as Error).message?.slice(0, 200) }, `${kind} send postponed`);
    if (job.attempt >= MAX_ATTEMPTS) throw err; // left to recoverStuckSends
    const at = new Date(Date.now() + RETRY_BASE_MS);
    const next = await this.jobs.enqueueSend({ ...job, attempt: job.attempt + 1 }, at); // throws if the database is still down
    // Best effort: the new job only needs the row to still be queued in this batch.
    await this.db
      .query(`update ${T[kind].table} set send_at = $3, send_job_id = $4 where id = $1 and company_id = $2 and send_status = 'queued'`, [
        jobRowId(job),
        job.companyId,
        at,
        next,
      ])
      .catch(() => {});
    return "retry";
  }

  /**
   * Waits for this company's gap, then moves the row queued → sending. Undefined when it's no longer
   * queued; DEFERRED when a batch break is due (the send is queued again for its end).
   */
  private async claim(job: SendJob): Promise<Claimed | undefined | typeof DEFERRED> {
    const { db } = this;
    if (!(await this.stillQueued(job))) return undefined;

    // Pacing: at least the minimum gap (plus a random part) after this company's previous send of anything.
    if (!this.lastSent.has(job.companyId)) {
      const { rows } = await db.query<{ at: Date | null }>(
        `select greatest((select max(sent_at) from invoices where company_id = $1),
                         (select max(sent_at) from documents where company_id = $1)) as at`,
        [job.companyId],
      );
      this.lastSent.set(job.companyId, rows[0]?.at ? new Date(rows[0].at).getTime() : 0);
    }
    const wait = this.lastSent.get(job.companyId)! + gapMs(this.env, this.rand) - Date.now();
    if (wait > 0) await this.sleep(wait);

    // The plan has the breaks; this keeps them when sends ran late or piled up (after a restart, a retry).
    const breakEnd = await this.breakDue(job.companyId);
    if (breakEnd !== null) return this.defer(job, breakEnd);

    const row = await (job.kind === "document" ? this.claimDocument(job) : this.claimInvoice(job));
    if (!row || !job.typedNumber) return row;
    // Only the typed number: never fall back to the saved one.
    const phone = typedNumber(job.companyId, job.batchId, jobRowId(job));
    return { ...row, phone, typedLost: !phone };
  }

  /** When the batch break ends, if one is due before the next send; null when it may go now. */
  private async breakDue(companyId: string): Promise<number | null> {
    const batch = this.env.WA_SEND_BATCH_SIZE;
    if (!batch) return null;
    const times = await recentSendTimes(this.db, companyId, batch, false);
    if (runLength(times, Date.now(), minBreakMs(this.env)) < batch) return null;
    // The same end for every send that waits for this break (from the last send's time), so they keep their order.
    const r = (times[0]! % 997) / 997;
    return times[0]! + sendBreakMs(this.env, () => r);
  }

  /** Queues the same send again for the end of the break (no attempt used) and moves its planned time. */
  private async defer(job: SendJob, at: number): Promise<typeof DEFERRED> {
    const kind = jobKind(job);
    const id = jobRowId(job);
    if (job.typedNumber) {
      const phone = typedNumber(job.companyId, job.batchId, id);
      if (phone) holdTypedNumber(job.companyId, job.batchId, id, phone, new Date(at));
    }
    const next = await this.jobs.enqueueSend(job, new Date(at));
    await this.db.query(
      `update ${T[kind].table} set send_at = $3, send_job_id = $4
        where id = $1 and company_id = $2 and send_status = 'queued' and send_batch_id = $5`,
      [id, job.companyId, new Date(at), next, job.batchId],
    );
    this.deps.log?.info({ companyId: job.companyId, until: new Date(at).toISOString() }, `${kind} send waits for a batch break`);
    return DEFERRED;
  }

  private async claimInvoice(job: SendJob & { invoiceId: string }): Promise<Claimed | undefined> {
    const { rows } = await this.db.query<{
      invoice_number: string;
      zoho_invoice_id: string;
      customer_name: string;
      customer_phone: string | null;
      total: string;
      balance: string;
      currency: string;
      due_date: string | null;
      invoice_date: string | null;
      company_name: string;
      company_status: string;
      org_id: string;
    }>(
      `update invoices i set send_status = 'sending', send_attempts = i.send_attempts + 1
         from companies c, zoho_orgs o
        where i.id = $1 and i.company_id = $2 and i.send_status = 'queued' and i.send_batch_id = $3 and c.id = i.company_id
          and o.id = i.org_id
        returning i.org_id, i.invoice_number, i.zoho_invoice_id, i.customer_name, i.customer_phone, i.total::text, i.balance::text,
                  i.currency, to_char(i.due_date, 'YYYY-MM-DD') as due_date, to_char(i.invoice_date, 'YYYY-MM-DD') as invoice_date,
                  coalesce(o.zoho_org_name, c.name) as company_name, c.status as company_status`,
      [job.invoiceId, job.companyId, job.batchId],
    );
    const r = rows[0];
    if (!r) return undefined;
    return {
      orgId: r.org_id,
      zohoId: r.zoho_invoice_id,
      phone: r.customer_phone,
      companyStatus: r.company_status,
      values: invoiceValues(
        {
          customer: r.customer_name,
          number: r.invoice_number,
          total: Number(r.total),
          balance: Number(r.balance),
          dueDate: r.due_date,
          invoiceDate: r.invoice_date,
          currency: r.currency,
        },
        r.company_name,
      ),
      fileName: pdfFileName("Invoice", r.invoice_number),
      pdfPath: null,
      noun: "invoice",
    };
  }

  private async claimDocument(job: SendJob & { documentId: string }): Promise<Claimed | undefined> {
    const { rows } = await this.db.query<{
      doc_type: DocType;
      doc_number: string;
      zoho_id: string;
      contact_name: string;
      contact_phone: string | null;
      total: string;
      currency: string;
      doc_date: string | null;
      due: string | null;
      reference_number: string | null;
      payment_mode: string | null;
      company_name: string;
      company_status: string;
      org_id: string;
    }>(
      `update documents d set send_status = 'sending', send_attempts = d.send_attempts + 1
         from companies c, zoho_orgs o
        where d.id = $1 and d.company_id = $2 and d.send_status = 'queued' and d.send_batch_id = $3 and c.id = d.company_id
          and o.id = d.org_id
        returning d.org_id, d.doc_type, d.doc_number, d.zoho_id, d.contact_name, d.contact_phone, d.total::text, d.currency,
                  to_char(d.doc_date, 'YYYY-MM-DD') as doc_date, to_char(d.due_or_expiry_date, 'YYYY-MM-DD') as due,
                  d.reference_number, d.payment_mode, coalesce(o.zoho_org_name, c.name) as company_name,
                  c.status as company_status`,
      [job.documentId, job.companyId, job.batchId],
    );
    const r = rows[0];
    if (!r) return undefined;
    const a = ADAPTERS[r.doc_type];
    return {
      orgId: r.org_id,
      zohoId: r.zoho_id,
      phone: r.contact_phone,
      companyStatus: r.company_status,
      values: documentValues(
        r.doc_type,
        {
          party: r.contact_name,
          number: r.doc_number,
          total: Number(r.total),
          currency: r.currency,
          date: r.doc_date,
          due: r.due,
          reference: r.reference_number,
          paymentMode: r.payment_mode,
        },
        r.company_name,
      ),
      fileName: pdfFileName(a.filePrefix, r.doc_number),
      pdfPath: a.path,
      noun: a.noun,
      companyName: r.company_name,
      currency: r.currency,
    };
  }

  private async sendClaimed(job: SendJob, row: Claimed): Promise<"sent" | "retry" | "failed"> {
    const { db } = this;
    const kind = jobKind(job);
    const k = T[kind];
    const id = jobRowId(job);
    try {
      return await this.deliver(job, row);
    } catch (err) {
      const e = classifySendError(err, row.noun);
      if (e.code === "zoho_auth") {
        await db.query("update zoho_orgs set zoho_needs_reconnect = true where id = $1 and company_id = $2", [row.orgId, job.companyId]);
      }
      if (e.retry && job.attempt < MAX_ATTEMPTS) {
        const at = new Date(Date.now() + RETRY_BASE_MS * 2 ** (job.attempt - 1));
        try {
          const next = await this.jobs.enqueueSend({ ...job, attempt: job.attempt + 1 }, at);
          await db.query(
            `update ${k.table} set send_status = 'queued', send_at = $3, send_job_id = $4, last_error = $5, last_error_at = now()
              where id = $1 and company_id = $2`,
            [id, job.companyId, at, next, `${e.message} Trying again.`],
          );
          this.deps.log?.warn({ companyId: job.companyId, code: e.code, attempt: job.attempt }, `${kind} send will retry`);
          return "retry";
        } catch {
          // fall through to failed
        }
      }
      await db.query(
        `update ${k.table} set send_status = 'failed', last_error = $3, last_error_at = now(), send_batch_id = null,
                send_job_id = null, send_at = null
          where id = $1 and company_id = $2`,
        [id, job.companyId, e.message],
      );
      await db.query(
        `insert into message_events (company_id, ${k.eventCol}, wa_message_id, status, error_code, error_text)
         values ($1, $2, $3, 'failed', $4, $5) on conflict (wa_message_id, status) do nothing`,
        [job.companyId, id, `failed:${id}:${job.batchId}:${job.attempt}`, e.code, e.message],
      );
      this.deps.log?.warn({ companyId: job.companyId, code: e.code }, `${kind} send failed`);
      return "failed";
    }
  }

  private async deliver(job: SendJob, row: Claimed): Promise<"sent"> {
    const { db } = this;
    const kind = jobKind(job);
    const k = T[kind];
    const id = jobRowId(job);
    if (row.companyStatus !== "active") throw new SendError("The company is disabled.", false, "company_disabled");
    if (row.typedLost) {
      throw new SendError(
        "The number typed for this send was cleared before it went out (the portal restarted). Send it again and type the number again.",
        false,
        "typed_number_lost",
      );
    }
    if (!row.phone) throw new SendError(`The ${row.noun} has no WhatsApp number.`, false, "no_number");
    if ((await this.wa.live(job.companyId)).state !== "connected") {
      throw new SendError("WhatsApp isn't connected. Open Settings → WhatsApp to reconnect.", true, "wa_offline");
    }

    const pdf = await this.downloadPdf(job, row);
    // Read before anything goes out, so a problem here sends nothing.
    const extras = job.files ? await readBatchFiles(db, this.env, job.companyId, job.batchId) : [];
    const jid = await this.wa.lookup(job.companyId, row.phone);
    if (!jid) throw new SendError("This number isn't on WhatsApp.", false, "not_on_whatsapp");

    const messageId = await this.wa.send(job.companyId, jid, {
      document: pdf,
      mimetype: "application/pdf",
      fileName: row.fileName,
      caption: renderTemplate(job.body, row.values),
    });
    this.lastSent.set(job.companyId, Date.now());

    // The message is out. A database problem from here on must never lead to a second send:
    // the row then stays "sending" and recoverStuckSends explains it.
    try {
      await db.query(
        `update ${k.table} set send_status = 'sent', sent_at = now(), last_wa_message_id = $3, last_error = null,
                last_error_at = null, send_prev_status = null, send_batch_id = null, send_job_id = null
          where id = $1 and company_id = $2`,
        [id, job.companyId, messageId],
      );
      await db.query(
        `insert into message_events (company_id, ${k.eventCol}, wa_message_id, status) values ($1, $2, $3, 'sent')
         on conflict (wa_message_id, status) do nothing`,
        [job.companyId, id, messageId],
      );
      await this.flushEarly(messageId);
    } catch (err) {
      this.deps.log?.error({ companyId: job.companyId, err: (err as Error).message?.slice(0, 200) }, `${kind} sent but not saved`);
    }
    this.deps.log?.info({ companyId: job.companyId, to: maskPhone(row.phone) }, `${kind} sent on whatsapp`);
    if (extras.length) await this.sendExtras(job, jid, extras);
    return "sent";
  }

  /**
   * The extra files, after the document's PDF: a PDF as a document, an image as a photo, a few
   * seconds apart. The document is already sent, so a file that fails is logged, never retried
   * as a whole send (that would send the document twice).
   */
  private async sendExtras(job: SendJob, jid: string, files: BatchFile[]) {
    let failed = 0;
    for (const f of files) {
      await this.sleep(1500 + Math.floor(this.rand() * 1500));
      const content =
        f.kind === "pdf"
          ? { document: f.bytes, mimetype: FILE_MIME.pdf, fileName: f.name }
          : { image: f.bytes, mimetype: FILE_MIME[f.kind] };
      try {
        await this.wa.send(job.companyId, jid, content);
      } catch {
        try {
          await this.sleep(3000);
          await this.wa.send(job.companyId, jid, content);
        } catch {
          failed++;
        }
      }
    }
    this.lastSent.set(job.companyId, Date.now());
    if (failed) this.deps.log?.warn({ companyId: job.companyId, failed, of: files.length }, "extra files not sent");
  }

  private async downloadPdf(job: SendJob, row: Claimed): Promise<Buffer> {
    const access = await orgZohoAccess(this.db, this.env, row.orgId);
    let token: string | null = access.token;
    const client = new ZohoBooksClient({
      dc: access.dc,
      orgId: access.orgId,
      token: async (fresh) => {
        if (fresh || !token) {
          forgetAccessToken(row.orgId);
          token = (await orgZohoAccess(this.db, this.env, row.orgId)).token;
        }
        return token;
      },
      ...this.deps.zoho,
    });
    // Payments made go out as the company's own Payment Voucher, not Zoho's payment advice.
    if (row.pdfPath === vendorpayments.path) return paymentVoucherPdf(client, row.zohoId, row.companyName ?? "", row.currency);
    if (row.pdfPath) return client.recordPdf(row.pdfPath, row.zohoId);
    if (job.zohoTemplateId) await client.setInvoiceTemplate(row.zohoId, job.zohoTemplateId);
    return client.invoicePdf(row.zohoId);
  }
}
