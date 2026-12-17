import type { DocType } from "../zoho/modules/types.js";
import { formatDay, formatMoney } from "./format.js";

/**
 * Message templates are plain WhatsApp text with {placeholders} filled from the document.
 * WhatsApp formatting (*bold*, _italic_, ~strike~) is kept as typed. Each document type has its
 * own fields (a quotation has {valid_until}, a receipt {payment_mode}).
 * Keep the lists in sync with frontend/src/lib/messageTemplate.ts.
 */

/** Invoices plus the other document types. */
export type TemplateKind = "invoice" | DocType;
export const TEMPLATE_KINDS: readonly TemplateKind[] = ["invoice", "estimate", "salesorder", "purchaseorder", "customerpayment", "vendorpayment"];

export const PLACEHOLDERS = [
  "customer_name",
  "invoice_number",
  "amount",
  "balance",
  "due_date",
  "invoice_date",
  "company_name",
] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];
export type TemplateValues = Record<Placeholder, string>;

/** Where a document field's value comes from. */
type Source = "party" | "number" | "total" | "date" | "due" | "reference" | "paymentMode" | "company";

/** The fields of each document type, in the order the editor shows them. */
export const DOC_FIELDS: Record<DocType, readonly { key: string; from: Source }[]> = {
  estimate: [
    { key: "customer_name", from: "party" },
    { key: "quotation_number", from: "number" },
    { key: "amount", from: "total" },
    { key: "quote_date", from: "date" },
    { key: "valid_until", from: "due" },
    { key: "reference", from: "reference" },
    { key: "company_name", from: "company" },
  ],
  salesorder: [
    { key: "customer_name", from: "party" },
    { key: "order_number", from: "number" },
    { key: "amount", from: "total" },
    { key: "order_date", from: "date" },
    { key: "shipment_date", from: "due" },
    { key: "reference", from: "reference" },
    { key: "company_name", from: "company" },
  ],
  purchaseorder: [
    { key: "vendor_name", from: "party" },
    { key: "po_number", from: "number" },
    { key: "amount", from: "total" },
    { key: "po_date", from: "date" },
    { key: "delivery_date", from: "due" },
    { key: "reference", from: "reference" },
    { key: "company_name", from: "company" },
  ],
  customerpayment: [
    { key: "customer_name", from: "party" },
    { key: "receipt_number", from: "number" },
    { key: "amount", from: "total" },
    { key: "payment_date", from: "date" },
    { key: "payment_mode", from: "paymentMode" },
    { key: "reference", from: "reference" },
    { key: "company_name", from: "company" },
  ],
  vendorpayment: [
    { key: "vendor_name", from: "party" },
    { key: "payment_number", from: "number" },
    { key: "amount", from: "total" },
    { key: "payment_date", from: "date" },
    { key: "payment_mode", from: "paymentMode" },
    { key: "reference", from: "reference" },
    { key: "company_name", from: "company" },
  ],
};

/** The placeholder names a template of this kind may use. */
export function placeholdersFor(kind: TemplateKind = "invoice"): readonly string[] {
  return kind === "invoice" ? PLACEHOLDERS : DOC_FIELDS[kind].map((f) => f.key);
}

const TOKEN = /\{([a-zA-Z_]+)\}/g;

/** Placeholders in the text that this kind of document doesn't have (e.g. a typo like {amout}). */
export function unknownPlaceholders(body: string, kind: TemplateKind = "invoice"): string[] {
  const known = placeholdersFor(kind);
  const bad = new Set<string>();
  for (const [, name] of body.matchAll(TOKEN)) if (!known.includes(name!)) bad.add(name!);
  return [...bad];
}

/** Fills the known {placeholders}; anything else is left as typed. */
export function renderTemplate(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(TOKEN, (whole, name: string) => (Object.hasOwn(values, name) ? values[name]! : whole));
}

export interface InvoiceFacts {
  customer: string;
  number: string;
  total: number;
  balance: number;
  dueDate: string | null;
  invoiceDate: string | null;
  currency: string;
}

export function invoiceValues(inv: InvoiceFacts, companyName: string): TemplateValues {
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

export interface DocumentFacts {
  party: string;
  number: string;
  total: number;
  currency: string;
  date: string | null;
  /** Valid until / shipment / delivery date. */
  due: string | null;
  reference: string | null;
  paymentMode: string | null;
}

/** The values one document puts into a message (the same in the send window's preview). */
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

/** Sample invoice for previews and test messages. */
export const SAMPLE_INVOICE: Omit<InvoiceFacts, "currency"> = {
  customer: "Nimal Perera",
  number: "INV-000123",
  total: 1116250,
  balance: 1116250,
  dueDate: "2027-01-15",
  invoiceDate: "2026-12-16",
};

/** Created for a company the first time it opens its templates of a kind. */
export const STARTER_TEMPLATES: Record<TemplateKind, readonly { name: string; isDefault: boolean; body: string }[]> = {
  invoice: [
    {
      name: "New invoice",
      isDefault: true,
      body:
        "Hello {customer_name},\n\nPlease find attached invoice *{invoice_number}* for *{amount}*, due on {due_date}.\n\nThank you for your business.\n{company_name}",
    },
    {
      name: "Payment reminder",
      isDefault: false,
      body:
        "Hello {customer_name},\n\nThis is a friendly reminder that invoice *{invoice_number}* has a balance of *{balance}*, due on {due_date}. The invoice is attached.\n\nIf you have already paid, please ignore this message.\n{company_name}",
    },
  ],
  estimate: [
    {
      name: "Quotation",
      isDefault: true,
      body:
        "Hello {customer_name},\n\nPlease find attached our quotation *{quotation_number}* for *{amount}*, valid until {valid_until}.\n\nReply to this message if you have any questions.\n{company_name}",
    },
    {
      name: "Quotation follow-up",
      isDefault: false,
      body:
        "Hello {customer_name},\n\nJust following up on quotation *{quotation_number}* for *{amount}*. It is valid until {valid_until}; the quotation is attached again.\n\n{company_name}",
    },
  ],
  salesorder: [
    {
      name: "Order confirmation",
      isDefault: true,
      body:
        "Hello {customer_name},\n\nThank you for your order. Please find attached sales order *{order_number}* for *{amount}*.\n\n{company_name}",
    },
  ],
  purchaseorder: [
    {
      name: "Purchase order",
      isDefault: true,
      body:
        "Hello {vendor_name},\n\nPlease find attached purchase order *{po_number}* for *{amount}*. Expected delivery: {delivery_date}.\n\nPlease confirm on this chat.\n{company_name}",
    },
  ],
  customerpayment: [
    {
      name: "Payment receipt",
      isDefault: true,
      body:
        "Hello {customer_name},\n\nThank you. We received your payment of *{amount}* on {payment_date}. Your receipt *{receipt_number}* is attached.\n\n{company_name}",
    },
  ],
  vendorpayment: [
    {
      name: "Payment advice",
      isDefault: true,
      body:
        "Hello {vendor_name},\n\nWe paid *{amount}* on {payment_date} ({payment_mode}). The payment advice *{payment_number}* is attached.\n\n{company_name}",
    },
  ],
};
