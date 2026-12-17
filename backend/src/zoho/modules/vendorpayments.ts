import { baseRow, type DocAdapter } from "./types.js";

/** Payments made: GET /vendorpayments (scope ZohoBooks.vendorpayments.READ). Payment advice to vendors.
 * Status is paid or void. accept=pdf works here too (checked on a real org, 2026-12-16). */
export const vendorpayments: DocAdapter = {
  type: "vendorpayment",
  label: "Payment made",
  plural: "Payments made",
  noun: "payment",
  filePrefix: "PaymentAdvice",
  webPath: "paymentsmade",
  path: "/vendorpayments",
  listKey: "vendorpayments",
  recordKey: "vendorpayment",
  partyType: "vendor",
  statuses: null,
  defaultStatuses: [],
  goneStatuses: ["void"],
  modifiedFilter: true,
  contactFromRecord: false,
  toRow: (r) =>
    baseRow(r, { id: "payment_id", number: "payment_number", contactId: "vendor_id", contactName: "vendor_name", total: "amount" }, "Unknown vendor"),
};
