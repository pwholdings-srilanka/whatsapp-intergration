import type { Env } from "../config/env.js";
import type { Db, Row } from "../db/db.js";
import { HttpError, notFound } from "../lib/errors.js";
import { maskPhone } from "../lib/phone.js";
import { forgetAccessToken, type ZohoDc } from "../lib/zoho.js";
import { ZohoBooksClient, type ZohoBooksOptions } from "../lib/zohoBooks.js";
import { ADAPTERS } from "../zoho/modules/index.js";
import { DOC_TYPES, isoDate, num, str, type DocType } from "../zoho/modules/types.js";
import { docStates } from "./documentSync.js";
import { BOOKS_HOST, INVOICE_VIEWS, type InvoiceView, type SendStatus } from "./portal.js";
import { classifySendError, pdfFileName } from "./send.js";
import { paymentVoucherPdf } from "./paymentVoucher.js";
import { orgZohoAccess } from "./zoho.js";

/**
 * Read side of the portal for the other documents (quotations, sales orders, purchase orders,
 * payments): lists per type with views, filters and sorting, one document with its history, its
 * PDF and (payments) what it was applied to, both read from Zoho when opened, and counts for the
 * sidebar and Home. Every query is scoped by the company id from the session.
 */

export const DOC_VIEWS = INVOICE_VIEWS;
export type DocView = InvoiceView;
export const DOC_SORTS = ["number", "party", "date", "due", "amount", "status", "sent"] as const;
export type DocSort = (typeof DOC_SORTS)[number];

const VIEW_SQL: Record<DocView, string> = {
  unsent: "send_status = 'unsent'",
  sending: "send_status in ('queued', 'sending')",
  sent: "send_status in ('sent', 'delivered', 'read')",
  delivered: "send_status = 'delivered'",
  read: "send_status = 'read'",
  failed: "send_status = 'failed'",
  all: "true",
};

const SORT_SQL: Record<DocSort, string> = {
  number: "doc_number",
  party: "lower(contact_name)",
  date: "doc_date",
  due: "due_or_expiry_date",
  amount: "total",
  status: "send_status",
  sent: "sent_at",
};

const COLUMNS = `id, doc_type, zoho_id, doc_number, reference_number, party_type, contact_name, contact_phone, phone_status,
  total::float8 as total, currency, to_char(doc_date, 'YYYY-MM-DD') as doc_date,
  to_char(due_or_expiry_date, 'YYYY-MM-DD') as due_date, zoho_status, payment_mode, send_status, last_error, sent_at,
  send_at, send_batch_id, removed_at, updated_at`;

export interface DocumentRow {
  id: string;
  docType: DocType;
  zohoId: string;
  number: string;
  reference: string | null;
  party: string;
  partyType: "customer" | "vendor";
  /** Only the last 4 digits ever leave the server. */
  phone: string | null;
  phoneStatus: "ok" | "missing" | "invalid";
  total: number;
  currency: string;
  date: string | null;
  /** Valid until / shipment / delivery date; null for payments. */
  dueDate: string | null;
  zohoStatus: string | null;
  paymentMode: string | null;
  sendStatus: SendStatus;
  lastError: string | null;
  sentAt: string | null;
  sendAt: string | null;
  batchId: string | null;
  removed: boolean;
  updatedAt: string;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

export function toDocumentRow(r: Record<string, unknown>): DocumentRow {
  return {
    id: r.id as string,
    docType: r.doc_type as DocType,
    zohoId: r.zoho_id as string,
    number: r.doc_number as string,
    reference: (r.reference_number as string) ?? null,
    party: r.contact_name as string,
    partyType: r.party_type as DocumentRow["partyType"],
    phone: r.contact_phone ? maskPhone(r.contact_phone as string) : null,
    phoneStatus: r.phone_status as DocumentRow["phoneStatus"],
    total: Number(r.total),
    currency: r.currency as string,
    date: (r.doc_date as string) ?? null,
    dueDate: (r.due_date as string) ?? null,
    zohoStatus: (r.zoho_status as string) ?? null,
    paymentMode: (r.payment_mode as string) ?? null,
    sendStatus: r.send_status as SendStatus,
    lastError: (r.last_error as string) ?? null,
    sentAt: iso(r.sent_at),
    sendAt: iso(r.send_at),
    batchId: (r.send_batch_id as string) ?? null,
    removed: r.removed_at != null,
    updatedAt: iso(r.updated_at)!,
  };
}

export interface DocListQuery {
  docType: DocType;
  view: DocView;
  search?: string;
  /** Valid until / shipment / delivery date today or in the next 7 days. */
  dueWeek?: boolean;
  /** No usable WhatsApp number. */
  noNumber?: boolean;
  sort?: DocSort;
  dir?: "asc" | "desc";
  page: number;
  pageSize: number;
}

const today = (tzParam: string) => `(now() at time zone ${tzParam})::date`;

export async function listDocuments(db: Db, env: Env, orgId: string, q: DocListQuery) {
  const params: unknown[] = [orgId, q.docType];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = ["org_id = $1", "doc_type = $2", "removed_at is null", VIEW_SQL[q.view]];
  if (q.search) {
    const s = p(`%${q.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(doc_number ilike ${s} or contact_name ilike ${s} or reference_number ilike ${s})`);
  }
  if (q.dueWeek) {
    const t = today(`${p(env.APP_TIMEZONE)}::text`);
    where.push(`due_or_expiry_date between ${t} and ${t} + 7`);
  }
  if (q.noNumber) where.push("phone_status <> 'ok'");
  const w = where.join(" and ");

  // Newest first by default: these are mostly sent soon after they are made.
  const sent = q.view === "sent" || q.view === "delivered" || q.view === "read";
  const sort = q.sort ?? (sent ? "sent" : "date");
  const dir = q.dir ?? (sort === "number" || sort === "party" || sort === "due" || sort === "status" ? "asc" : "desc");
  const order = `${SORT_SQL[sort]} ${dir} nulls last, doc_number ${dir}`;

  const [{ rows }, { rows: total }, { rows: counts }] = await Promise.all([
    db.query(`select ${COLUMNS} from documents where ${w} order by ${order} limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}`, params),
    db.query<{ n: number }>(`select count(*)::int as n from documents where ${w}`, params),
    db.query<Record<DocView, number> & { now: Date }>(
      `select count(*) filter (where send_status = 'unsent')::int as unsent,
              count(*) filter (where send_status in ('queued', 'sending'))::int as sending,
              count(*) filter (where send_status in ('sent', 'delivered', 'read'))::int as sent,
              count(*) filter (where send_status = 'delivered')::int as delivered,
              count(*) filter (where send_status = 'read')::int as read,
              count(*) filter (where send_status = 'failed')::int as failed,
              count(*)::int as "all",
              statement_timestamp() - interval '5 seconds' as now
         from documents where org_id = $1 and doc_type = $2 and removed_at is null`,
      [orgId, q.docType],
    ),
  ]);
  const c = counts[0]!;
  return {
    documents: rows.map(toDocumentRow),
    total: total[0]?.n ?? 0,
    page: q.page,
    pageSize: q.pageSize,
    sort,
    dir,
    counts: { unsent: c.unsent, sending: c.sending, sent: c.sent, delivered: c.delivered, read: c.read, failed: c.failed, all: c.all },
    serverTime: iso(c.now)!,
  };
}

/** Documents of one type changed since a time (polled every 15 s), plus the time to pass next. */
export async function documentChanges(db: Db, orgId: string, docType: DocType, since: Date) {
  // Same as invoiceChanges: one round trip, the time read at the start of the statement.
  const { rows } = await db.query<Row & { __now: Date; __n: number | null }>(
    `select n.now as __now, x.* from (select statement_timestamp() - interval '5 seconds' as now) n
       left join lateral (
         select ${COLUMNS}, row_number() over (order by updated_at) as __n
           from documents where org_id = $1 and doc_type = $2 and updated_at > $3 order by updated_at limit 500) x on true
      order by x.__n`,
    [orgId, docType, since],
  );
  return { documents: rows.filter((r) => r.__n !== null).map(toDocumentRow), serverTime: iso(rows[0]!.__now)! };
}

export interface DocTypeSummary {
  type: DocType;
  label: string;
  plural: string;
  partyType: "customer" | "vendor";
  unsent: number;
  /** Unsent ones without a usable WhatsApp number. */
  noNumber: number;
  failed: number;
}

/** The types the company turned on, with counts (sidebar and Home). */
export async function documentSummaries(db: Db, orgId: string): Promise<DocTypeSummary[]> {
  // Both at once: the counts of every type, then keep the types turned on.
  const [{ rows: s }, { rows }] = await Promise.all([
    db.query<{ doc_settings: unknown }>("select doc_settings from zoho_orgs where id = $1", [orgId]),
    db.query<{ doc_type: DocType; unsent: number; no_number: number; failed: number }>(
      `select doc_type,
              count(*) filter (where send_status = 'unsent')::int as unsent,
              count(*) filter (where send_status = 'unsent' and phone_status <> 'ok')::int as no_number,
              count(*) filter (where send_status = 'failed')::int as failed
         from documents where org_id = $1 and removed_at is null
        group by doc_type`,
      [orgId],
    ),
  ]);
  const states = docStates(s[0]?.doc_settings);
  const on = DOC_TYPES.filter((t) => states[t].enabled);
  if (!on.length) return [];
  const by = new Map(rows.map((r) => [r.doc_type, r]));
  return on.map((t) => {
    const a = ADAPTERS[t];
    const r = by.get(t);
    return { type: t, label: a.label, plural: a.plural, partyType: a.partyType, unsent: r?.unsent ?? 0, noNumber: r?.no_number ?? 0, failed: r?.failed ?? 0 };
  });
}

// ── one document ─────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function findRow(db: Db, orgId: string, id: string) {
  if (!UUID.test(id)) throw notFound("Document not found.");
  const { rows } = await db.query(`select ${COLUMNS} from documents where org_id = $1 and id = $2`, [orgId, id]);
  if (!rows[0]) throw notFound("Document not found.");
  return toDocumentRow(rows[0]);
}

export async function documentDetail(db: Db, orgId: string, id: string) {
  if (!UUID.test(id)) throw notFound("Document not found."); // before any query
  // All at once; findRow throws 404 for another company's id, so its events are never returned.
  const [doc, { rows: ev }, { rows: zs }] = await Promise.all([
    findRow(db, orgId, id),
    db.query<{ status: "queued" | "sent" | "delivered" | "read" | "failed"; created_at: Date; error_text: string | null }>(
      "select status, created_at, error_text from message_events where org_id = $1 and document_id = $2 order by created_at desc, id desc limit 100",
      [orgId, id],
    ),
    db.query<{ zoho_dc: ZohoDc | null; zoho_org_id: string | null }>("select zoho_dc, zoho_org_id from zoho_orgs where id = $1", [
      orgId,
    ]),
  ]);
  const z = zs[0];
  return {
    document: doc,
    events: ev.map((e) => ({ status: e.status, at: iso(e.created_at)!, error: e.error_text })),
    zohoUrl: z?.zoho_dc && z.zoho_org_id ? `${BOOKS_HOST[z.zoho_dc]}/app/${z.zoho_org_id}#/${ADAPTERS[doc.docType].webPath}/${doc.zohoId}` : null,
  };
}

type ZohoTest = Partial<Pick<ZohoBooksOptions, "fetch" | "sleep" | "minIntervalMs">>;

/** A Zoho client for a person who is waiting: no minute-long waits on a rate limit. */
async function portalClient(db: Db, env: Env, orgId: string, zoho: ZohoTest) {
  const access = await orgZohoAccess(db, env, orgId);
  let token: string | null = access.token;
  return new ZohoBooksClient({
    dc: access.dc,
    orgId: access.orgId,
    token: async (fresh) => {
      if (fresh || !token) {
        forgetAccessToken(orgId);
        token = (await orgZohoAccess(db, env, orgId)).token;
      }
      return token;
    },
    rateLimitRetries: 0,
    ...zoho,
  });
}

/** Zoho problems as plain answers for the browser. */
function zohoHttpError(err: unknown, noun: string): never {
  const e = classifySendError(err, noun);
  if (e.code === "wa_send") throw err;
  throw new HttpError(e.code === "zoho_not_found" ? 404 : e.retry ? 502 : 409, e.message.replace(" Trying again.", ""), { reason: e.code });
}

/** The name on a Payment Voucher: the Zoho organization's name, else the company's. */
async function companyName(db: Db, orgId: string) {
  const { rows } = await db.query<{ n: string | null }>(
    "select coalesce(o.zoho_org_name, c.name) as n from zoho_orgs o join companies c on c.id = o.company_id where o.id = $1",
    [orgId],
  );
  return rows[0]?.n ?? "";
}

/** The document's PDF (nothing is changed in Zoho). Payments made: the company's Payment Voucher. */
export async function documentPdf(db: Db, env: Env, orgId: string, id: string, zoho: ZohoTest = {}) {
  const doc = await findRow(db, orgId, id);
  const a = ADAPTERS[doc.docType];
  try {
    const client = await portalClient(db, env, orgId, zoho);
    const pdf =
      doc.docType === "vendorpayment"
        ? await paymentVoucherPdf(client, doc.zohoId, await companyName(db, orgId), doc.currency)
        : await client.recordPdf(a.path, doc.zohoId);
    return { pdf, fileName: pdfFileName(a.filePrefix, doc.number) };
  } catch (err) {
    zohoHttpError(err, a.noun);
  }
}

export interface AppliedTo {
  number: string;
  date: string | null;
  amount: number;
}

/**
 * Payments only: the invoices (payments received) or bills (payments made) the payment was
 * applied to, read from the payment in Zoho when it is opened (not stored).
 */
export async function documentApplied(db: Db, env: Env, orgId: string, id: string, zoho: ZohoTest = {}): Promise<{ items: AppliedTo[] }> {
  const doc = await findRow(db, orgId, id);
  if (doc.docType !== "customerpayment" && doc.docType !== "vendorpayment") return { items: [] };
  const a = ADAPTERS[doc.docType];
  let record: Record<string, unknown>;
  try {
    record = await (await portalClient(db, env, orgId, zoho)).getRecord(a.path, a.recordKey, doc.zohoId);
  } catch (err) {
    zohoHttpError(err, a.noun);
  }
  const list = record[doc.docType === "customerpayment" ? "invoices" : "bills"];
  const numberKey = doc.docType === "customerpayment" ? "invoice_number" : "bill_number";
  const items = (Array.isArray(list) ? list : [])
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x) => ({ number: (str(x[numberKey]) ?? "").slice(0, 100), date: isoDate(x.date), amount: num(x.amount_applied) }))
    .filter((x) => x.number)
    .slice(0, 100);
  return { items };
}
