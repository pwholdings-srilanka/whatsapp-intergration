import type { DocType } from "./types";

/**
 * How each Zoho document type appears in the portal: its URL, names, columns and the ribbon
 * on its preview. One workspace and one detail pane read this, for all five types.
 */
export interface DocTypeUi {
  type: DocType;
  /** /app/quotations */
  slug: string;
  label: string;
  plural: string;
  /** In sentences: "quotation", "receipt". */
  noun: string;
  /** Title on the paper preview. */
  title: string;
  group: "sales" | "purchases";
  partyLabel: "Customer" | "Vendor";
  /** "Quote to", "Received from". */
  partyHeading: string;
  dateLabel: string;
  /** Valid until / shipment / delivery; null for payments. */
  dueLabel: string | null;
  /** Filter chip for a due date within 7 days; null when the type has none. */
  dueWeekLabel: string | null;
  amountLabel: string;
  numberPlaceholder: string;
  /** The PDF file name start (same as the backend). */
  filePrefix: string;
  /** Payments: the table of what was applied. */
  applied: { heading: string; numberLabel: string } | null;
}

export const DOC_UI: Record<DocType, DocTypeUi> = {
  estimate: {
    type: "estimate",
    slug: "quotations",
    label: "Quotation",
    plural: "Quotations",
    noun: "quotation",
    title: "Quotation",
    group: "sales",
    partyLabel: "Customer",
    partyHeading: "Quote to",
    dateLabel: "Quote date",
    dueLabel: "Valid until",
    dueWeekLabel: "Expiring this week",
    amountLabel: "Total",
    numberPlaceholder: "Quotation number or customer",
    filePrefix: "Quotation",
    applied: null,
  },
  salesorder: {
    type: "salesorder",
    slug: "sales-orders",
    label: "Sales order",
    plural: "Sales orders",
    noun: "sales order",
    title: "Sales order",
    group: "sales",
    partyLabel: "Customer",
    partyHeading: "Order from",
    dateLabel: "Order date",
    dueLabel: "Shipment date",
    dueWeekLabel: "Shipping this week",
    amountLabel: "Total",
    numberPlaceholder: "Order number or customer",
    filePrefix: "SalesOrder",
    applied: null,
  },
  customerpayment: {
    type: "customerpayment",
    slug: "payments-received",
    label: "Payment received",
    plural: "Payments received",
    noun: "receipt",
    title: "Payment receipt",
    group: "sales",
    partyLabel: "Customer",
    partyHeading: "Received from",
    dateLabel: "Payment date",
    dueLabel: null,
    dueWeekLabel: null,
    amountLabel: "Amount received",
    numberPlaceholder: "Receipt number or customer",
    filePrefix: "Receipt",
    applied: { heading: "Applied to invoices", numberLabel: "Invoice #" },
  },
  purchaseorder: {
    type: "purchaseorder",
    slug: "purchase-orders",
    label: "Purchase order",
    plural: "Purchase orders",
    noun: "purchase order",
    title: "Purchase order",
    group: "purchases",
    partyLabel: "Vendor",
    partyHeading: "Vendor",
    dateLabel: "PO date",
    dueLabel: "Delivery date",
    dueWeekLabel: "Delivery this week",
    amountLabel: "Total",
    numberPlaceholder: "PO number or vendor",
    filePrefix: "PurchaseOrder",
    applied: null,
  },
  vendorpayment: {
    type: "vendorpayment",
    slug: "payments-made",
    label: "Payment made",
    plural: "Payments made",
    noun: "payment advice",
    title: "Payment advice",
    group: "purchases",
    partyLabel: "Vendor",
    partyHeading: "Paid to",
    dateLabel: "Payment date",
    dueLabel: null,
    dueWeekLabel: null,
    amountLabel: "Amount paid",
    numberPlaceholder: "Payment number or vendor",
    filePrefix: "PaymentAdvice",
    applied: { heading: "Applied to bills", numberLabel: "Bill #" },
  },
};

/** Sidebar order inside each group. */
export const DOC_ORDER: readonly DocType[] = ["estimate", "salesorder", "customerpayment", "purchaseorder", "vendorpayment"];

export const docHref = (type: DocType, id?: string) => `/app/${DOC_UI[type].slug}${id ? `/${id}` : ""}`;

/** The ribbon on the paper preview, from Zoho's status. */
export function docRibbon(type: DocType, zohoStatus: string | null, dueDate: string | null, today: string): { text: string; cls: string } {
  const z = zohoStatus ?? "";
  if (type === "customerpayment") return { text: "Received", cls: "bg-ok" };
  if (type === "vendorpayment") return z === "void" ? { text: "Void", cls: "bg-draft" } : { text: "Paid", cls: "bg-ok" };
  const map: Record<string, { text: string; cls: string }> = {
    draft: { text: "Draft", cls: "bg-draft" },
    pending_approval: { text: "Pending", cls: "bg-warn" },
    approved: { text: "Approved", cls: "bg-info" },
    sent: { text: "Sent", cls: "bg-info" },
    accepted: { text: "Accepted", cls: "bg-ok" },
    declined: { text: "Declined", cls: "bg-bad" },
    expired: { text: "Expired", cls: "bg-bad" },
    invoiced: { text: "Invoiced", cls: "bg-ok" },
    partially_invoiced: { text: "Part invoiced", cls: "bg-warn" },
    open: { text: "Open", cls: "bg-info" },
    overdue: { text: "Overdue", cls: "bg-bad" },
    closed: { text: "Closed", cls: "bg-draft" },
    billed: { text: "Billed", cls: "bg-ok" },
    partially_billed: { text: "Part billed", cls: "bg-warn" },
  };
  if (type === "estimate" && (z === "sent" || z === "approved") && dueDate && dueDate < today) return map.expired!;
  return map[z] ?? { text: z ? z.replace(/_/g, " ") : "Open", cls: "bg-info" };
}
