import type { DocFilter, DocSort, DocType, InvoiceFilter, InvoiceSort, InvoiceView } from "./types";

/**
 * What the invoice and document lists read from the address bar, and the API request each one makes.
 * Shared by the list pages and the company shell, which starts the page's request while the portal
 * status loads (see `preload` in api.ts): both must build exactly the same URL.
 */

export const LIST_PAGE_SIZE = 50;
const VIEWS: readonly InvoiceView[] = ["all", "unsent", "sending", "sent", "delivered", "read", "failed"];
const INVOICE_FILTERS: readonly InvoiceFilter[] = ["overdue", "dueWeek", "noNumber"];
const INVOICE_SORTS: readonly InvoiceSort[] = ["number", "customer", "due", "balance", "status", "sent"];
const DOC_FILTERS: readonly DocFilter[] = ["dueWeek", "noNumber"];
const DOC_SORTS: readonly DocSort[] = ["number", "party", "date", "due", "amount", "status", "sent"];
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const readView = (p: URLSearchParams) => (VIEWS.includes(p.get("view") as InvoiceView) ? (p.get("view") as InvoiceView) : "unsent");
const readDir = (p: URLSearchParams) => (p.get("dir") === "asc" || p.get("dir") === "desc" ? (p.get("dir") as "asc" | "desc") : null);
const readPage = (p: URLSearchParams) => Math.max(1, Number(p.get("page")) || 1);

// ── invoices ──

export function readInvoiceQuery(p: URLSearchParams) {
  const sort = INVOICE_SORTS.includes(p.get("sort") as InvoiceSort) ? (p.get("sort") as InvoiceSort) : null;
  const filters = new Set(INVOICE_FILTERS.filter((f) => p.get(f) === "1"));
  const dueFrom = YMD.test(p.get("dueFrom") ?? "") ? p.get("dueFrom")! : "";
  const dueTo = YMD.test(p.get("dueTo") ?? "") ? p.get("dueTo")! : "";
  return { view: readView(p), q: (p.get("q") ?? "").slice(0, 100), sort, dir: readDir(p), filters, dueFrom, dueTo, page: readPage(p) };
}
export type InvoiceQuery = ReturnType<typeof readInvoiceQuery>;

/** The page's own address (only what differs from the defaults). */
export function writeInvoiceQuery(q: InvoiceQuery): string {
  const p = new URLSearchParams();
  if (q.view !== "unsent") p.set("view", q.view);
  if (q.q) p.set("q", q.q);
  for (const f of q.filters) p.set(f, "1");
  if (q.dueFrom) p.set("dueFrom", q.dueFrom);
  if (q.dueTo) p.set("dueTo", q.dueTo);
  if (q.sort) p.set("sort", q.sort);
  if (q.dir) p.set("dir", q.dir);
  if (q.page > 1) p.set("page", String(q.page));
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** The API request for one page of the list. */
export function invoiceListApiPath(q: InvoiceQuery): string {
  const p = new URLSearchParams({ view: q.view, page: String(q.page), pageSize: String(LIST_PAGE_SIZE) });
  if (q.q) p.set("q", q.q);
  for (const f of q.filters) p.set(f, "1");
  if (q.dueFrom) p.set("dueFrom", q.dueFrom);
  if (q.dueTo) p.set("dueTo", q.dueTo);
  if (q.sort) p.set("sort", q.sort);
  if (q.dir) p.set("dir", q.dir);
  return `/app/invoices?${p}`;
}

// ── quotations, orders, payments ──

export function readDocQuery(p: URLSearchParams) {
  const sort = DOC_SORTS.includes(p.get("sort") as DocSort) ? (p.get("sort") as DocSort) : null;
  const filters = new Set(DOC_FILTERS.filter((f) => p.get(f) === "1"));
  return { view: readView(p), q: (p.get("q") ?? "").slice(0, 100), sort, dir: readDir(p), filters, page: readPage(p) };
}
export type DocQuery = ReturnType<typeof readDocQuery>;

export function writeDocQuery(q: DocQuery): string {
  const p = new URLSearchParams();
  if (q.view !== "unsent") p.set("view", q.view);
  if (q.q) p.set("q", q.q);
  for (const f of q.filters) p.set(f, "1");
  if (q.sort) p.set("sort", q.sort);
  if (q.dir) p.set("dir", q.dir);
  if (q.page > 1) p.set("page", String(q.page));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export function docListApiPath(type: DocType, q: DocQuery): string {
  const p = new URLSearchParams({ docType: type, view: q.view, page: String(q.page), pageSize: String(LIST_PAGE_SIZE) });
  if (q.q) p.set("q", q.q);
  for (const f of q.filters) p.set(f, "1");
  if (q.sort) p.set("sort", q.sort);
  if (q.dir) p.set("dir", q.dir);
  return `/app/documents?${p}`;
}
