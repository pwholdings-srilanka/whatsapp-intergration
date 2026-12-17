/**
 * One adapter per Zoho Books module the portal syncs besides invoices. An adapter says where the
 * list lives, which field is which, and maps one list item to a row of the `documents` table.
 * Field names follow the Zoho Books API v3 docs; mappers accept missing fields (Zoho's list
 * answers differ a little between modules and organizations).
 */
export type DocType = "estimate" | "salesorder" | "purchaseorder" | "customerpayment" | "vendorpayment";
export const DOC_TYPES: readonly DocType[] = ["estimate", "salesorder", "purchaseorder", "customerpayment", "vendorpayment"];

export interface DocRow {
  zohoId: string;
  number: string;
  reference: string | null;
  contactId: string | null;
  contactName: string;
  /** False when Zoho's item had no name (the fallback is shown until the record fills it in). */
  nameKnown: boolean;
  total: number;
  currency: string | null;
  date: string | null;
  dueOrExpiry: string | null;
  status: string;
  paymentMode: string | null;
  lastModified: string | null;
}

export interface StatusOption {
  value: string;
  label: string;
}

export interface DocAdapter {
  type: DocType;
  /** UI names. */
  label: string;
  plural: string;
  /** In sentences ("This quotation no longer exists in Zoho Books"). */
  noun: string;
  /** PDF file name start: Quotation-QT-00012.pdf. */
  filePrefix: string;
  /** Zoho Books web app route for one record ("Open in Zoho Books"): #/quotes/{id}. */
  webPath: string;
  /** API path (GET list, GET /{id}) and the JSON keys of the list and of one record. */
  path: string;
  listKey: string;
  recordKey: string;
  partyType: "customer" | "vendor";
  /** Zoho statuses a company can choose to sync; null = no status (payments: all are synced). */
  statuses: readonly StatusOption[] | null;
  defaultStatuses: readonly string[];
  /** Statuses that mean "gone" (voided / cancelled): hidden like a deletion. */
  goneStatuses: readonly string[];
  /** Supports the last_modified_time filter (incremental sync); otherwise newest pages until known. */
  modifiedFilter: boolean;
  /** The list item may not carry the contact id: read it from the single record. */
  contactFromRecord: boolean;
  toRow(r: Record<string, unknown>): DocRow | null;
}

export const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
export const num = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
export const isoDate = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const ZOHO_ID = /^\d{1,30}$/;

/** The fields every module shares; each adapter passes its own field names. */
export function baseRow(
  r: Record<string, unknown>,
  f: { id: string; number: string; contactId: string; contactName: string; total: string; dueOrExpiry?: string },
  fallbackName: string,
): DocRow | null {
  const id = str(r[f.id]);
  if (!id || !ZOHO_ID.test(id)) return null;
  const contactId = str(r[f.contactId]);
  return {
    zohoId: id,
    number: (str(r[f.number]) || id).slice(0, 100),
    reference: str(r.reference_number)?.slice(0, 200) || null,
    contactId: contactId && ZOHO_ID.test(contactId) ? contactId : null,
    contactName: (str(r[f.contactName]) || fallbackName).slice(0, 200),
    nameKnown: !!str(r[f.contactName]),
    total: num(r[f.total]),
    currency: str(r.currency_code)?.toUpperCase().match(/^[A-Z]{3}$/)?.[0] ?? null,
    date: isoDate(r.date),
    dueOrExpiry: f.dueOrExpiry ? isoDate(r[f.dueOrExpiry]) : null,
    status: (str(r.status) ?? "").toLowerCase().slice(0, 40),
    paymentMode: str(r.payment_mode)?.slice(0, 60) || null,
    lastModified: str(r.last_modified_time),
  };
}
