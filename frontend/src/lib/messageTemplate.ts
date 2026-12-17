import { formatDay, formatMoney } from "./format";
import type { DocType } from "./types";

/**
 * Message templates: WhatsApp text with {placeholders} filled from each invoice.
 * Keep in sync with backend/src/lib/messageTemplate.ts.
 */
export const PLACEHOLDERS = [
  { key: "customer_name", label: "Customer name" },
  { key: "invoice_number", label: "Invoice number" },
  { key: "amount", label: "Invoice total" },
  { key: "balance", label: "Balance due" },
  { key: "due_date", label: "Due date" },
  { key: "invoice_date", label: "Invoice date" },
  { key: "company_name", label: "Your company name" },
] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number]["key"];
export type TemplateValues = Record<Placeholder, string>;

const KEYS: readonly string[] = PLACEHOLDERS.map((p) => p.key);
const TOKEN = /\{([a-zA-Z_]+)\}/g;

export const MAX_BODY = 1000;

/** Invoices plus the other document types: each has its own templates and fields. */
export type TemplateKind = "invoice" | DocType;

type Source = "party" | "number" | "total" | "date" | "due" | "reference" | "paymentMode" | "company";
type DocField = { key: string; label: string; from: Source };

/** The fields of each document type (same keys and order as the backend). */
export const DOC_FIELDS: Record<DocType, readonly DocField[]> = {
  estimate: [
    { key: "customer_name", label: "Customer name", from: "party" },
    { key: "quotation_number", label: "Quotation number", from: "number" },
    { key: "amount", label: "Amount", from: "total" },
    { key: "quote_date", label: "Quotation date", from: "date" },
    { key: "valid_until", label: "Valid until", from: "due" },
    { key: "reference", label: "Reference", from: "reference" },
    { key: "company_name", label: "Your company name", from: "company" },
  ],
  salesorder: [
    { key: "customer_name", label: "Customer name", from: "party" },
    { key: "order_number", label: "Order number", from: "number" },
    { key: "amount", label: "Amount", from: "total" },
    { key: "order_date", label: "Order date", from: "date" },
    { key: "shipment_date", label: "Shipment date", from: "due" },
    { key: "reference", label: "Reference", from: "reference" },
    { key: "company_name", label: "Your company name", from: "company" },
  ],
  purchaseorder: [
    { key: "vendor_name", label: "Vendor name", from: "party" },
    { key: "po_number", label: "PO number", from: "number" },
    { key: "amount", label: "Amount", from: "total" },
    { key: "po_date", label: "PO date", from: "date" },
    { key: "delivery_date", label: "Delivery date", from: "due" },
    { key: "reference", label: "Reference", from: "reference" },
    { key: "company_name", label: "Your company name", from: "company" },
  ],
  customerpayment: [
    { key: "customer_name", label: "Customer name", from: "party" },
    { key: "receipt_number", label: "Receipt number", from: "number" },
    { key: "amount", label: "Amount paid", from: "total" },
    { key: "payment_date", label: "Payment date", from: "date" },
    { key: "payment_mode", label: "Payment mode", from: "paymentMode" },
    { key: "reference", label: "Reference", from: "reference" },
    { key: "company_name", label: "Your company name", from: "company" },
  ],
  vendorpayment: [
    { key: "vendor_name", label: "Vendor name", from: "party" },
    { key: "payment_number", label: "Payment number", from: "number" },
    { key: "amount", label: "Amount paid", from: "total" },
    { key: "payment_date", label: "Payment date", from: "date" },
    { key: "payment_mode", label: "Payment mode", from: "paymentMode" },
    { key: "reference", label: "Reference", from: "reference" },
    { key: "company_name", label: "Your company name", from: "company" },
  ],
};

/** The "Insert field" list for a kind of template. */
export function fieldsFor(kind: TemplateKind = "invoice"): readonly { key: string; label: string }[] {
  return kind === "invoice" ? PLACEHOLDERS : DOC_FIELDS[kind];
}

export function unknownPlaceholders(body: string, kind: TemplateKind = "invoice"): string[] {
  const known = kind === "invoice" ? KEYS : DOC_FIELDS[kind].map((f) => f.key);
  const bad = new Set<string>();
  for (const [, name] of body.matchAll(TOKEN)) if (!known.includes(name!)) bad.add(name!);
  return [...bad];
}

export const renderTemplate = (body: string, values: Readonly<Record<string, string>>) =>
  body.replace(TOKEN, (whole, name: string) => (Object.hasOwn(values, name) ? values[name]! : whole));

export interface DocumentFacts {
  party: string;
  number: string;
  total: number;
  currency: string;
  date: string | null;
  due: string | null;
  reference: string | null;
  paymentMode: string | null;
}

/** The values one document puts into a message (same as the backend at send time). */
export function documentValues(type: DocType, d: DocumentFacts, companyName: string): Record<string, string> {
  const value = (from: Source): string => {
    switch (from) {
      case "party":
        return d.party;
      case "number":
        return d.number;
      case "total":
        return formatMoney(d.total, d.currency);
      case "date":
        return d.date ? formatDay(d.date) : "";
      case "due":
        return d.due ? formatDay(d.due) : "";
      case "reference":
        return d.reference ?? "";
      case "paymentMode":
        return d.paymentMode ?? "";
      case "company":
        return companyName;
    }
  };
  return Object.fromEntries(DOC_FIELDS[type].map((f) => [f.key, value(f.from)]));
}

/** Sample documents for previews in Settings → Message templates. */
export const SAMPLE_DOCS: Record<DocType, DocumentFacts & { file: string }> = {
  estimate: { party: "Ceylon Spice Co.", number: "QT-00031", total: 485000, currency: "", date: "2026-12-12", due: "2027-01-11", reference: "Spice export Q1", paymentMode: null, file: "Quotation" },
  salesorder: { party: "Lanka Hardware", number: "SO-00031", total: 1116250, currency: "", date: "2026-12-14", due: "2026-12-20", reference: "PO-8812", paymentMode: null, file: "SalesOrder" },
  purchaseorder: { party: "Kandy Packaging", number: "PO-00007", total: 250000, currency: "", date: "2026-12-15", due: "2026-12-22", reference: null, paymentMode: null, file: "PurchaseOrder" },
  customerpayment: { party: "Lanka Hardware", number: "PR-00045", total: 1116250, currency: "", date: "2026-12-15", due: null, reference: "HNB-77821", paymentMode: "Bank Transfer", file: "Receipt" },
  vendorpayment: { party: "Kandy Packaging", number: "PM-00009", total: 50000, currency: "", date: "2026-12-14", due: null, reference: "CSH-12", paymentMode: "Cash", file: "PaymentAdvice" },
};

/** Sample values and PDF file name for a kind of template. */
export function samplePreview(kind: TemplateKind, companyName: string, currency: string): { values: Record<string, string>; fileName: string } {
  if (kind === "invoice") return { values: sampleValues(companyName, currency), fileName: `Invoice-${SAMPLE_INVOICE.number}.pdf` };
  const s = SAMPLE_DOCS[kind];
  return { values: documentValues(kind, { ...s, currency }, companyName), fileName: `${s.file}-${s.number}.pdf` };
}

/** Sample invoice for previews (the same one the backend's test message uses). */
export const SAMPLE_INVOICE = {
  customer: "Nimal Perera",
  number: "INV-000123",
  total: 1116250,
  balance: 1116250,
  dueDate: "2027-01-15",
  invoiceDate: "2026-12-16",
};

export function sampleValues(companyName: string, currency: string): TemplateValues {
  const s = SAMPLE_INVOICE;
  return {
    customer_name: s.customer,
    invoice_number: s.number,
    amount: formatMoney(s.total, currency),
    balance: formatMoney(s.balance, currency),
    due_date: formatDay(s.dueDate),
    invoice_date: formatDay(s.invoiceDate),
    company_name: companyName,
  };
}

/** The values one real invoice puts into a message (same as the backend at send time). */
export function invoiceValues(
  inv: { customer: string; number: string; total: number; balance: number; dueDate: string | null; invoiceDate: string | null; currency: string },
  companyName: string,
): TemplateValues {
  return {
    customer_name: inv.customer,
    invoice_number: inv.number,
    amount: formatMoney(inv.total, inv.currency),
    balance: formatMoney(inv.balance, inv.currency),
    due_date: inv.dueDate ? formatDay(inv.dueDate) : "",
    invoice_date: inv.invoiceDate ? formatDay(inv.invoiceDate) : "",
    company_name: companyName,
  };
}
