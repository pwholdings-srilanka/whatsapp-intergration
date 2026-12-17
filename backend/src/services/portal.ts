import type { Env } from "../config/env.js";
import type { Db, Row } from "../db/db.js";
import { HttpError, notFound } from "../lib/errors.js";
import { maskPhone } from "../lib/phone.js";
import { forgetAccessToken, type ZohoDc } from "../lib/zoho.js";
import { ZohoBooksClient, type ZohoBooksOptions } from "../lib/zohoBooks.js";
import { classifySendError } from "./send.js";
import { orgZohoAccess } from "./zoho.js";

/**
 * Read side of the company portal: invoice lists with filters, one invoice with its history,
 * the invoice PDF (streamed from Zoho), changes since a time, and the Home dashboard.
 * Every query is scoped by the company id from the session.
 */

export type SendStatus = "unsent" | "queued" | "sending" | "sent" | "delivered" | "read" | "failed";
export const INVOICE_VIEWS = ["unsent", "sending", "sent", "delivered", "read", "failed", "all"] as const;
export type InvoiceView = (typeof INVOICE_VIEWS)[number];
export const INVOICE_SORTS = ["number", "customer", "due", "balance", "status", "sent"] as const;
export type InvoiceSort = (typeof INVOICE_SORTS)[number];

const VIEW_SQL: Record<InvoiceView, string> = {
  unsent: "send_status = 'unsent'",
  sending: "send_status in ('queued', 'sending')",
  sent: "send_status in ('sent', 'delivered', 'read')",
  delivered: "send_status = 'delivered'",
  read: "send_status = 'read'",
  failed: "send_status = 'failed'",
  all: "true",
};

const SORT_SQL: Record<InvoiceSort, string> = {
  number: "invoice_number",
  customer: "lower(customer_name)",
  due: "due_date",
  balance: "balance",
  status: "send_status",
  sent: "sent_at",
};

const LIST_COLUMNS = `id, zoho_invoice_id, invoice_number, customer_name, customer_phone, phone_status, total::float8 as total,
  balance::float8 as balance, currency, to_char(invoice_date, 'YYYY-MM-DD') as invoice_date,
  to_char(due_date, 'YYYY-MM-DD') as due_date, zoho_status, send_status, last_error, sent_at, send_at, send_batch_id,
  removed_at, updated_at`;

export interface InvoiceRow {
  id: string;
  zohoInvoiceId: string;
  number: string;
  customer: string;
  /** Only the last 4 digits ever leave the server. */
  phone: string | null;
  phoneStatus: "ok" | "missing" | "invalid";
  total: number;
  balance: number;
  currency: string;
  invoiceDate: string | null;
  dueDate: string | null;
  zohoStatus: string | null;
  sendStatus: SendStatus;
  lastError: string | null;
  sentAt: string | null;
  sendAt: string | null;
  batchId: string | null;
  removed: boolean;
  updatedAt: string;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

export function toInvoiceRow(r: Record<string, unknown>): InvoiceRow {
  return {
    id: r.id as string,
    zohoInvoiceId: r.zoho_invoice_id as string,
    number: r.invoice_number as string,
    customer: r.customer_name as string,
    phone: r.customer_phone ? maskPhone(r.customer_phone as string) : null,
    phoneStatus: r.phone_status as InvoiceRow["phoneStatus"],
    total: Number(r.total),
    balance: Number(r.balance),
    currency: r.currency as string,
    invoiceDate: (r.invoice_date as string) ?? null,
    dueDate: (r.due_date as string) ?? null,
    zohoStatus: (r.zoho_status as string) ?? null,
    sendStatus: r.send_status as SendStatus,
    lastError: (r.last_error as string) ?? null,
    sentAt: iso(r.sent_at),
    sendAt: iso(r.send_at),
    batchId: (r.send_batch_id as string) ?? null,
    removed: r.removed_at != null,
    updatedAt: iso(r.updated_at)!,
  };
}

export interface ListQuery {
  view: InvoiceView;
  search?: string;
  /** Unpaid and past the due date. */
  overdue?: boolean;
  /** Due today or in the next 7 days. */
  dueWeek?: boolean;
  /** Overdue or due within 7 days ("Send due invoices"). */
  dueSoon?: boolean;
  /** No usable WhatsApp number. */
  noNumber?: boolean;
  dueFrom?: string;
  dueTo?: string;
  sort?: InvoiceSort;
  dir?: "asc" | "desc";
  page: number;
  pageSize: number;
}

/** "Today" in the portal's time zone, as SQL. */
const today = (tzParam: string) => `(now() at time zone ${tzParam})::date`;

export async function listInvoices(db: Db, env: Env, orgId: string, q: ListQuery) {
  const params: unknown[] = [orgId];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  // The time zone is added only when a filter uses it (Postgres can't type an unused parameter).
  let tz: string | undefined;
  const t = () => today((tz ??= `${p(env.APP_TIMEZONE)}::text`));
  const where = [`org_id = $1`, `removed_at is null`, VIEW_SQL[q.view]];
  if (q.search) {
    const s = p(`%${q.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(invoice_number ilike ${s} or customer_name ilike ${s})`);
  }
  if (q.overdue) where.push(`due_date < ${t()} and balance > 0`);
  if (q.dueWeek) where.push(`due_date between ${t()} and ${t()} + 7`);
  if (q.dueSoon) where.push(`due_date <= ${t()} + 7 and balance > 0`);
  if (q.noNumber) where.push(`phone_status <> 'ok'`);
  if (q.dueFrom) where.push(`due_date >= ${p(q.dueFrom)}::date`);
  if (q.dueTo) where.push(`due_date <= ${p(q.dueTo)}::date`);
  const w = where.join(" and ");

  const defaultSort: InvoiceSort = q.view === "sent" || q.view === "delivered" || q.view === "read" ? "sent" : "due";
  const sort = q.sort ?? defaultSort;
  const dir = q.dir ?? (sort === "sent" ? "desc" : "asc");
  const order = `${SORT_SQL[sort]} ${dir} nulls last, invoice_number ${dir}`;

  const [{ rows }, { rows: total }, { rows: counts }] = await Promise.all([
    db.query(`select ${LIST_COLUMNS} from invoices where ${w} order by ${order} limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}`, params),
    db.query<{ n: number }>(`select count(*)::int as n from invoices where ${w}`, params),
    db.query<Record<InvoiceView, number> & { now: Date }>(
      `select count(*) filter (where send_status = 'unsent')::int as unsent,
              count(*) filter (where send_status in ('queued', 'sending'))::int as sending,
              count(*) filter (where send_status in ('sent', 'delivered', 'read'))::int as sent,
              count(*) filter (where send_status = 'delivered')::int as delivered,
              count(*) filter (where send_status = 'read')::int as read,
              count(*) filter (where send_status = 'failed')::int as failed,
              count(*)::int as "all",
              statement_timestamp() - interval '5 seconds' as now
         from invoices where org_id = $1 and removed_at is null`,
      [orgId],
    ),
  ]);
  const c = counts[0]!;
  return {
    invoices: rows.map(toInvoiceRow),
    total: total[0]?.n ?? 0,
    page: q.page,
    pageSize: q.pageSize,
    sort,
    dir,
    counts: { unsent: c.unsent, sending: c.sending, sent: c.sent, delivered: c.delivered, read: c.read, failed: c.failed, all: c.all },
    /** Pass to /invoices/changes as `since`. Set 5 s back so a write still in progress isn't missed. */
    serverTime: iso(c.now)!,
  };
}

/** Invoices changed since a time (polled every 15 s), plus the time to pass next. */
export async function invoiceChanges(db: Db, orgId: string, since: Date) {
  // The time is read at the start of the statement and set 5 s back: updated_at is its transaction's
  // start time. Repeats are harmless. One round trip: always one row, with x.__n null when nothing changed.
  const { rows } = await db.query<Row & { __now: Date; __n: number | null }>(
    `select n.now as __now, x.* from (select statement_timestamp() - interval '5 seconds' as now) n
       left join lateral (
         select ${LIST_COLUMNS}, row_number() over (order by updated_at) as __n
           from invoices where org_id = $1 and updated_at > $2 order by updated_at limit 500) x on true
      order by x.__n`,
    [orgId, since],
  );
  return { invoices: rows.filter((r) => r.__n !== null).map(toInvoiceRow), serverTime: iso(rows[0]!.__now)! };
}

/** Sidebar counts. */
export async function invoiceCounts(db: Db, orgId: string) {
  const { rows } = await db.query<{ unsent: number; sent: number; failed: number }>(
    `select count(*) filter (where send_status = 'unsent')::int as unsent,
            count(*) filter (where send_status in ('sent', 'delivered', 'read'))::int as sent,
            count(*) filter (where send_status = 'failed')::int as failed
       from invoices where org_id = $1 and removed_at is null`,
    [orgId],
  );
  return rows[0]!;
}

// ── one invoice ──────────────────────────────────────────────────────────────

/** The invoice in Zoho Books' web app (for "Open in Zoho Books"). */
export const BOOKS_HOST: Record<ZohoDc, string> = {
  com: "https://books.zoho.com",
  in: "https://books.zoho.in",
  eu: "https://books.zoho.eu",
  "com.au": "https://books.zoho.com.au",
  jp: "https://books.zoho.jp",
  ca: "https://books.zohocloud.ca",
  sa: "https://books.zoho.sa",
  uk: "https://books.zoho.uk",
};

export interface InvoiceEvent {
  status: "queued" | "sent" | "delivered" | "read" | "failed";
  at: string;
  error: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function invoiceDetail(db: Db, orgId: string, id: string) {
  if (!UUID.test(id)) throw notFound("Invoice not found.");
  const [{ rows }, { rows: ev }, { rows: zs }] = await Promise.all([
    db.query(`select ${LIST_COLUMNS} from invoices where org_id = $1 and id = $2`, [orgId, id]),
    db.query<{ status: InvoiceEvent["status"]; created_at: Date; error_text: string | null }>(
      "select status, created_at, error_text from message_events where org_id = $1 and invoice_id = $2 order by created_at desc, id desc limit 100",
      [orgId, id],
    ),
    db.query<{ zoho_dc: ZohoDc | null; zoho_org_id: string | null }>("select zoho_dc, zoho_org_id from zoho_orgs where id = $1", [
      orgId,
    ]),
  ]);
  if (!rows[0]) throw notFound("Invoice not found.");
  const inv = toInvoiceRow(rows[0]);
  const z = zs[0];
  return {
    invoice: inv,
    events: ev.map((e) => ({ status: e.status, at: iso(e.created_at)!, error: e.error_text })) as InvoiceEvent[],
    zohoUrl: z?.zoho_dc && z.zoho_org_id ? `${BOOKS_HOST[z.zoho_dc]}/app/${z.zoho_org_id}#/invoices/${inv.zohoInvoiceId}` : null,
  };
}

/** The invoice PDF from Zoho (its own template; nothing is changed in Zoho). */
export async function invoicePdf(
  db: Db,
  env: Env,
  orgId: string,
  id: string,
  zoho: Partial<Pick<ZohoBooksOptions, "fetch" | "sleep" | "minIntervalMs">> = {},
): Promise<{ pdf: Buffer; fileName: string }> {
  if (!UUID.test(id)) throw notFound("Invoice not found.");
  const { rows } = await db.query<{ zoho_invoice_id: string; invoice_number: string }>(
    "select zoho_invoice_id, invoice_number from invoices where org_id = $1 and id = $2",
    [orgId, id],
  );
  const inv = rows[0];
  if (!inv) throw notFound("Invoice not found.");
  try {
    const access = await orgZohoAccess(db, env, orgId);
    let token: string | null = access.token;
    const client = new ZohoBooksClient({
      dc: access.dc,
      orgId: access.orgId,
      token: async (fresh) => {
        if (fresh || !token) {
          forgetAccessToken(orgId);
          token = (await orgZohoAccess(db, env, orgId)).token;
        }
        return token;
      },
      rateLimitRetries: 0, // a person is waiting: answer instead of waiting a minute
      ...zoho,
    });
    const pdf = await client.invoicePdf(inv.zoho_invoice_id);
    return { pdf, fileName: `Invoice-${inv.invoice_number.replace(/[^\w.-]+/g, "-").slice(0, 80)}.pdf` };
  } catch (err) {
    const e = classifySendError(err);
    if (e.code === "wa_send") throw err;
    throw new HttpError(e.code === "zoho_not_found" ? 404 : e.retry ? 502 : 409, e.message.replace(" Trying again.", ""), { reason: e.code });
  }
}

// ── Home dashboard ───────────────────────────────────────────────────────────

export interface Dashboard {
  setup: { zohoConnected: boolean; whatsappLinked: boolean; synced: boolean; done: boolean };
  unsent: number;
  unsentOverdue: number;
  unsentDueWeek: number;
  noNumber: number;
  /** This 7 days vs the 7 before. */
  sent: { current: number; previous: number };
  /** Share of messages sent in the period that were delivered or read (0-1; null when none sent). */
  deliveredRate: { current: number | null; previous: number | null };
  failed: { current: number; previous: number };
  /** Last 7 days, oldest first, in the portal's time zone. */
  days: { date: string; sent: number; delivered: number; read: number; failed: number }[];
  waiting: InvoiceRow[];
  /** Invoices and other documents; documentId / docType are set for documents. */
  activity: {
    invoiceId: string | null;
    documentId: string | null;
    docType: string | null;
    number: string | null;
    customer: string | null;
    status: InvoiceEvent["status"];
    at: string;
    error: string | null;
  }[];
}

/** `linked` may be a promise, so the caller can look it up while these queries run. */
export async function dashboard(db: Db, env: Env, orgId: string, linked: boolean | Promise<boolean>): Promise<Dashboard> {
  const tz = env.APP_TIMEZONE;
  const [{ rows: s }, { rows: counts }, { rows: periods }, { rows: days }, { rows: waiting }, { rows: activity }, whatsappLinked] = await Promise.all([
    db.query<{ zoho: boolean; synced: boolean }>(
      `select (zoho_refresh_token_enc is not null and zoho_connected_at is not null) as zoho, zoho_last_synced_at is not null as synced
         from zoho_orgs where id = $1`,
      [orgId],
    ),
    db.query<{ unsent: number; overdue: number; due_week: number; no_number: number }>(
      `select count(*) filter (where send_status = 'unsent')::int as unsent,
              count(*) filter (where send_status = 'unsent' and due_date < ${today("$2")} and balance > 0)::int as overdue,
              count(*) filter (where send_status = 'unsent' and due_date between ${today("$2")} and ${today("$2")} + 7)::int as due_week,
              count(*) filter (where send_status = 'unsent' and phone_status <> 'ok')::int as no_number
         from invoices where org_id = $1 and removed_at is null`,
      [orgId, tz],
    ),
    // Per period: messages sent, how many of those were delivered or read, and failures.
    db.query<{ period: "current" | "previous"; sent: number; reached: number; failed: number }>(
      `with p(period, since, until) as (
         values ('current', now() - interval '7 days', now()), ('previous', now() - interval '14 days', now() - interval '7 days'))
       select p.period,
              (select count(*) from message_events e
                where e.org_id = $1 and e.status = 'sent' and e.created_at >= p.since and e.created_at < p.until)::int as sent,
              (select count(distinct r.wa_message_id) from message_events r
                where r.org_id = $1 and r.status in ('delivered', 'read')
                  and r.wa_message_id in (select e.wa_message_id from message_events e
                                           where e.org_id = $1 and e.status = 'sent'
                                             and e.created_at >= p.since and e.created_at < p.until))::int as reached,
              (select count(*) from message_events e
                where e.org_id = $1 and e.status = 'failed' and e.created_at >= p.since and e.created_at < p.until)::int as failed
         from p`,
      [orgId],
    ),
    db.query<{ date: string; sent: number; delivered: number; read: number; failed: number }>(
      `with d as (select generate_series(${today("$2")} - 6, ${today("$2")}, interval '1 day')::date as day)
       select to_char(d.day, 'YYYY-MM-DD') as date,
              count(e.id) filter (where e.status = 'sent')::int as sent,
              count(e.id) filter (where e.status = 'delivered')::int as delivered,
              count(e.id) filter (where e.status = 'read')::int as read,
              count(e.id) filter (where e.status = 'failed')::int as failed
         from d left join message_events e
           on e.org_id = $1 and (e.created_at at time zone $2)::date = d.day
        group by d.day order by d.day`,
      [orgId, tz],
    ),
    db.query(
      `select ${LIST_COLUMNS} from invoices
        where org_id = $1 and removed_at is null and send_status = 'unsent' and phone_status = 'ok'
        order by due_date nulls last, invoice_number limit 5`,
      [orgId],
    ),
    db.query<{
      invoice_id: string | null;
      document_id: string | null;
      doc_type: string | null;
      number: string | null;
      party: string | null;
      status: InvoiceEvent["status"];
      created_at: Date;
      error_text: string | null;
    }>(
      `select e.invoice_id, e.document_id, d.doc_type, coalesce(i.invoice_number, d.doc_number) as number,
              coalesce(i.customer_name, d.contact_name) as party, e.status, e.created_at, e.error_text
         from message_events e
         left join invoices i on i.id = e.invoice_id and i.company_id = e.company_id
         left join documents d on d.id = e.document_id and d.company_id = e.company_id
        where e.org_id = $1 and e.status <> 'queued'
        order by e.created_at desc, e.id desc limit 10`,
      [orgId],
    ),
    linked,
  ]);
  const per = Object.fromEntries(periods.map((p) => [p.period, p]));
  const rate = (p?: { sent: number; reached: number }) => (p && p.sent ? Math.min(1, p.reached / p.sent) : null);
  const c = counts[0]!;
  const zoho = Boolean(s[0]?.zoho);
  const synced = Boolean(s[0]?.synced);
  return {
    setup: { zohoConnected: zoho, whatsappLinked, synced, done: zoho && whatsappLinked && synced },
    unsent: c.unsent,
    unsentOverdue: c.overdue,
    unsentDueWeek: c.due_week,
    noNumber: c.no_number,
    sent: { current: per.current?.sent ?? 0, previous: per.previous?.sent ?? 0 },
    deliveredRate: { current: rate(per.current), previous: rate(per.previous) },
    failed: { current: per.current?.failed ?? 0, previous: per.previous?.failed ?? 0 },
    days,
    waiting: waiting.map(toInvoiceRow),
    activity: activity.map((a) => ({
      invoiceId: a.invoice_id,
      documentId: a.document_id,
      docType: a.doc_type,
      number: a.number,
      customer: a.party,
      status: a.status,
      at: iso(a.created_at)!,
      error: a.error_text,
    })),
  };
}
