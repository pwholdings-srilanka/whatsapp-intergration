import { baseRow, type DocAdapter } from "./types.js";

/**
 * Payments received: GET /customerpayments (scope ZohoBooks.customerpayments.READ). No status.
 * Checked on a real org (2026-12-16): list items carry customer_id and last_modified_time, and the
 * last_modified_time filter works, although the docs' example shows neither.
 */
export const customerpayments: DocAdapter = {
  type: "customerpayment",
  label: "Payment received",
  plural: "Payments received",
  noun: "payment",
  filePrefix: "Receipt",
  webPath: "paymentsreceived",
  path: "/customerpayments",
  listKey: "customerpayments",
  recordKey: "payment",
  partyType: "customer",
  statuses: null,
  defaultStatuses: [],
  goneStatuses: ["void"],
  modifiedFilter: true,
  contactFromRecord: false,
  toRow: (r) =>
    baseRow(r, { id: "payment_id", number: "payment_number", contactId: "customer_id", contactName: "customer_name", total: "amount" }, "Unknown customer"),
};
