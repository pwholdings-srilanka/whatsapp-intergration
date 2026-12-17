import { baseRow, type DocAdapter } from "./types.js";

/** Quotations: GET /estimates (scope ZohoBooks.estimates.READ). */
export const estimates: DocAdapter = {
  type: "estimate",
  label: "Quotation",
  plural: "Quotations",
  noun: "quotation",
  filePrefix: "Quotation",
  webPath: "quotes",
  path: "/estimates",
  listKey: "estimates",
  recordKey: "estimate",
  partyType: "customer",
  statuses: [
    { value: "draft", label: "Draft" },
    { value: "pending_approval", label: "Pending approval" },
    { value: "approved", label: "Approved" },
    { value: "sent", label: "Sent" },
    { value: "accepted", label: "Accepted" },
    { value: "declined", label: "Declined" },
    { value: "expired", label: "Expired" },
    { value: "invoiced", label: "Invoiced" },
  ],
  defaultStatuses: ["approved", "sent", "accepted"],
  goneStatuses: ["void"],
  modifiedFilter: true,
  contactFromRecord: false,
  toRow: (r) =>
    baseRow(r, { id: "estimate_id", number: "estimate_number", contactId: "customer_id", contactName: "customer_name", total: "total", dueOrExpiry: "expiry_date" }, "Unknown customer"),
};
