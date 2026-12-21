import { networkCause, ZOHO_DCS, type ZohoDc } from "./zoho.js";

/**
 * Zoho Books API v3 client used by the invoice sync (GET /invoices, /contacts, /contacts/{id}).
 *
 * Limits (Zoho Books API v3 docs): 100 requests per minute per organization, a daily cap by
 * plan (1,000 to 10,000), and a few requests in progress at once. Over a limit Zoho answers
 * HTTP 429 with code 44 (per minute: the organization is blocked for a while), 45 (daily) or
 * 1070 (too many requests in progress).
 */

export class ZohoLimitError extends Error {
  constructor(readonly kind: "daily" | "minute") {
    super(kind === "daily" ? "Zoho daily API limit reached" : "Zoho per-minute API limit reached");
  }
}
/** Zoho rejected the authorization (revoked or invalid refresh token, or no access). */
export class ZohoAuthError extends Error {
  constructor() {
    super("Zoho rejected the authorization");
  }
}
export class ZohoApiError extends Error {}
/** The invoice (or contact) no longer exists in Zoho. */
export class ZohoNotFoundError extends Error {
  constructor() {
    super("Not found in Zoho");
  }
}

export interface ZohoInvoice {
  invoice_id: string;
  invoice_number: string;
  customer_id: string | null;
  customer_name: string;
  status: string;
  date: string | null;
  due_date: string | null;
  total: number;
  balance: number;
  currency_code: string | null;
  last_modified_time: string | null;
}

export interface ZohoContactPhone {
  contact_id: string;
  /** The number to use: primary contact person's mobile, then the contact's mobile, then phone. */
  phone: string | null;
  last_modified_time: string | null;
  /** From the contacts list (not from GET /contacts/{id}). */
  contact_name?: string | null;
  company_name?: string | null;
  /** "active" or "inactive". */
  status?: string | null;
}

export interface ZohoBooksOptions {
  dc: ZohoDc;
  orgId: string;
  /** Returns an access token; `fresh` forces a refresh (after a 401). */
  token: (fresh: boolean) => Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Minimum gap between two requests for the same organization. */
  minIntervalMs?: number;
  /** How long to wait after a per-minute 429 before trying again (Zoho blocks the org briefly). */
  rateLimitWaitMs?: number;
  /** Retries after a per-minute 429 before giving up. */
  rateLimitRetries?: number;
  /** Waits before each new try after a network error or timeout (default 2 s, then 5 s). */
  networkRetryWaitsMs?: number[];
}

const TIMEOUT_MS = 20_000;
const PDF_TIMEOUT_MS = 45_000;
/** WhatsApp accepts documents up to 100 MB; invoices are far smaller. */
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Next allowed request time per organization, shared by every client in this process. */
const nextSlot = new Map<string, number>();

/** Zoho times look like 2026-12-15T10:02:51+0530; JS wants +05:30. */
export function parseZohoTime(v: unknown): Date | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The format Zoho's last_modified_time filter takes: 2026-12-15T04:32:51+0000 (UTC). */
export function zohoTimeParam(d: Date): string {
  return `${d.toISOString().slice(0, 19)}+0000`;
}

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const isoDate = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

export class ZohoBooksClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Requests made by this client (for the sync summary). */
  requests = 0;

  constructor(private readonly o: ZohoBooksOptions) {
    this.fetchFn = o.fetch ?? fetch;
    this.sleep = o.sleep ?? realSleep;
  }

  private async throttle() {
    const key = `${this.o.dc}:${this.o.orgId}`;
    const now = Date.now();
    const at = Math.max(now, nextSlot.get(key) ?? 0);
    nextSlot.set(key, at + (this.o.minIntervalMs ?? 700));
    if (at > now) await this.sleep(at - now);
  }

  /** GET a JSON resource (throttled, token refresh on 401, back-off on 429). */
  async get(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    return (await this.request("GET", path, params, false)) as Record<string, unknown>;
  }

  /** One request. With `pdf`, a successful answer is returned as bytes (kept in memory only). */
  private async request(method: "GET" | "PUT", path: string, params: Record<string, string>, pdf: boolean): Promise<Record<string, unknown> | Buffer> {
    const q = new URLSearchParams({ organization_id: this.o.orgId, ...params });
    const url = `${ZOHO_DCS[this.o.dc].api}/books/v3${path}?${q}`;
    let fresh = false;
    let minuteRetries = 0;
    let busyRetries = 0;
    let networkRetries = 0;
    for (;;) {
      await this.throttle();
      const token = await this.o.token(fresh);
      let res: Response;
      try {
        this.requests++;
        res = await this.fetchFn(url, {
          method,
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
          signal: AbortSignal.timeout(pdf ? PDF_TIMEOUT_MS : TIMEOUT_MS),
        });
      } catch (err) {
        // A dropped connection or a slow answer: a GET (or setting the same template again) is safe to repeat.
        const wait = (this.o.networkRetryWaitsMs ?? [2000, 5000])[networkRetries];
        if (wait !== undefined) {
          networkRetries++;
          await this.sleep(wait);
          continue;
        }
        throw new ZohoApiError(`Couldn't reach Zoho (${networkCause(err)})`);
      }
      if (pdf && res.ok && /application\/pdf/i.test(res.headers.get("content-type") ?? "")) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_PDF_BYTES) throw new ZohoApiError("The invoice PDF is too large");
        return buf;
      }
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;

      if (res.status === 429 || body.code === 44 || body.code === 45 || body.code === 1070) {
        if (body.code === 45) throw new ZohoLimitError("daily");
        if (body.code === 1070 && busyRetries < 5) {
          busyRetries++;
          await this.sleep(2000 * busyRetries);
          continue;
        }
        if (minuteRetries >= (this.o.rateLimitRetries ?? 2)) throw new ZohoLimitError("minute");
        minuteRetries++;
        await this.sleep((this.o.rateLimitWaitMs ?? 60_000) * minuteRetries);
        continue;
      }
      if (res.status === 401 || body.code === 57) {
        // The cached access token may have expired early: refresh once, then give up.
        if (!fresh) {
          fresh = true;
          continue;
        }
        throw new ZohoAuthError();
      }
      if (res.status === 404 || body.code === 1002 || body.code === 5) throw new ZohoNotFoundError();
      if (res.status >= 500) throw new ZohoApiError(`Zoho returned HTTP ${res.status}`);
      if (body.code !== 0) throw new ZohoApiError(`Zoho returned code ${String(body.code)}`);
      if (pdf) throw new ZohoApiError("Zoho didn't return a PDF");
      return body;
    }
  }

  /** The invoice PDF (GET /invoices/{id}?accept=pdf), kept in memory only. */
  async invoicePdf(invoiceId: string): Promise<Buffer> {
    return (await this.request("GET", `/invoices/${encodeURIComponent(invoiceId)}`, { accept: "pdf" }, true)) as Buffer;
  }

  /** Any document's PDF (GET {path}/{id}?accept=pdf, e.g. /estimates/123), kept in memory only. */
  async recordPdf(path: string, id: string): Promise<Buffer> {
    return (await this.request("GET", `${path}/${encodeURIComponent(id)}`, { accept: "pdf" }, true)) as Buffer;
  }

  /** One payment made with the bills it paid (GET /vendorpayments/{id}), for the Payment Voucher. */
  async vendorPayment(id: string): Promise<Record<string, any>> {
    const body = (await this.request("GET", `/vendorpayments/${encodeURIComponent(id)}`, {}, false)) as Record<string, unknown>;
    const p = body.vendorpayment;
    if (!p || typeof p !== "object") throw new ZohoApiError("Zoho didn't return the payment");
    return p as Record<string, any>;
  }

  /**
   * Sets the invoice's PDF template (PUT /invoices/{id}/templates/{template_id}, scope invoices.UPDATE).
   * Zoho has no way to pick a template when downloading, so this changes the invoice in Zoho too.
   */
  async setInvoiceTemplate(invoiceId: string, templateId: string): Promise<void> {
    await this.request("PUT", `/invoices/${encodeURIComponent(invoiceId)}/templates/${encodeURIComponent(templateId)}`, {}, false);
  }

  /**
   * One page (200) of invoices. `status` filters by one Zoho status; `modifiedSince` returns only
   * invoices changed after that time (any status, so payments and voids come through).
   */
  async listInvoices(page: number, f: { status?: string; modifiedSince?: Date }) {
    const params: Record<string, string> = { page: String(page), per_page: "200" };
    if (f.status) params.status = f.status;
    if (f.modifiedSince) params.last_modified_time = zohoTimeParam(f.modifiedSince);
    const body = await this.get("/invoices", params);
    const list = Array.isArray(body.invoices) ? (body.invoices as Record<string, unknown>[]) : [];
    const invoices: ZohoInvoice[] = [];
    for (const r of list) {
      const id = str(r.invoice_id);
      if (!id || !/^\d{1,30}$/.test(id)) continue;
      invoices.push({
        invoice_id: id,
        invoice_number: (str(r.invoice_number) ?? id).slice(0, 100),
        customer_id: str(r.customer_id),
        customer_name: (str(r.customer_name) ?? "Unknown customer").slice(0, 200),
        status: (str(r.status) ?? "").toLowerCase(),
        date: isoDate(r.date),
        due_date: isoDate(r.due_date),
        total: num(r.total),
        balance: num(r.balance),
        currency_code: str(r.currency_code)?.toUpperCase().slice(0, 3) ?? null,
        last_modified_time: str(r.last_modified_time),
      });
    }
    return { invoices, hasMore: hasMore(body) };
  }

  /**
   * One page (200) of another module's list (estimates, salesorders…), as raw items. The array is
   * read from `listKey`, or from the answer's only array if Zoho names it differently.
   */
  async listModule(path: string, listKey: string, page: number, f: { status?: string; modifiedSince?: Date } = {}) {
    const params: Record<string, string> = { page: String(page), per_page: "200" };
    if (f.status) params.status = f.status;
    if (f.modifiedSince) params.last_modified_time = zohoTimeParam(f.modifiedSince);
    const body = await this.get(path, params);
    let list = body[listKey];
    if (!Array.isArray(list)) list = Object.values(body).find((v) => Array.isArray(v)) ?? [];
    return { items: (list as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === "object"), hasMore: hasMore(body) };
  }

  /** One record of another module (GET {path}/{id}), its object under `recordKey`. */
  async getRecord(path: string, recordKey: string, id: string): Promise<Record<string, unknown>> {
    const body = await this.get(`${path}/${encodeURIComponent(id)}`);
    const r = body[recordKey];
    return r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
  }

  /** One page (200) of customers, most recently changed first. */
  async listCustomers(page: number) {
    return this.listContacts(page, "customer");
  }

  /** One page (200) of customers or vendors, most recently changed first. */
  async listContacts(page: number, type: "customer" | "vendor") {
    const body = await this.get("/contacts", {
      page: String(page),
      per_page: "200",
      contact_type: type,
      sort_column: "last_modified_time",
      sort_order: "D",
    });
    const list = Array.isArray(body.contacts) ? (body.contacts as Record<string, unknown>[]) : [];
    const contacts: ZohoContactPhone[] = [];
    for (const c of list) {
      const id = str(c.contact_id);
      if (!id) continue;
      contacts.push({
        contact_id: id,
        phone: pickPhone(null, c),
        last_modified_time: str(c.last_modified_time),
        contact_name: str(c.contact_name),
        company_name: str(c.company_name),
        status: str(c.status),
      });
    }
    return { contacts, hasMore: hasMore(body) };
  }

  /** One contact with its contact persons (for the primary contact person's mobile). */
  async getContact(id: string): Promise<ZohoContactPhone> {
    const body = await this.get(`/contacts/${encodeURIComponent(id)}`);
    const c = (body.contact ?? {}) as Record<string, unknown>;
    const persons = Array.isArray(c.contact_persons) ? (c.contact_persons as Record<string, unknown>[]) : [];
    const primary = persons.find((p) => p.is_primary_contact === true) ?? null;
    return { contact_id: id, phone: pickPhone(primary, c), last_modified_time: str(c.last_modified_time) };
  }
}

function hasMore(body: Record<string, unknown>): boolean {
  const pc = body.page_context as Record<string, unknown> | undefined;
  return pc?.has_more_page === true;
}

/** Primary contact person mobile → contact mobile → contact phone. */
export function pickPhone(primary: Record<string, unknown> | null, contact: Record<string, unknown>): string | null {
  for (const v of [primary?.mobile, contact.mobile, contact.phone]) {
    const s = str(v)?.trim();
    if (s) return s.slice(0, 60);
  }
  return null;
}

/** Test helper: forget throttle slots. */
export function resetZohoThrottle() {
  nextSlot.clear();
}
