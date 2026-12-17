import { baseRow, type DocAdapter } from "./types.js";

/** Purchase orders: GET /purchaseorders (scope ZohoBooks.purchaseorders.READ). Sent to vendors. */
export const purchaseorders: DocAdapter = {
  type: "purchaseorder",
  label: "Purchase order",
  plural: "Purchase orders",
  noun: "purchase order",
  filePrefix: "PurchaseOrder",
  webPath: "purchaseorders",
  path: "/purchaseorders",
  listKey: "purchaseorders",
  recordKey: "purchaseorder",
  partyType: "vendor",
  statuses: [
    { value: "draft", label: "Draft" },
    { value: "pending_approval", label: "Pending approval" },
    { value: "approved", label: "Approved" },
    { value: "open", label: "Open (issued)" },
    { value: "partially_billed", label: "Partially billed" },
    { value: "billed", label: "Billed" },
    { value: "closed", label: "Closed" },
  ],
  defaultStatuses: ["approved", "open", "partially_billed", "billed"],
  goneStatuses: ["cancelled", "void"],
  modifiedFilter: true,
  contactFromRecord: false,
  toRow: (r) =>
    baseRow(r, { id: "purchaseorder_id", number: "purchaseorder_number", contactId: "vendor_id", contactName: "vendor_name", total: "total", dueOrExpiry: "delivery_date" }, "Unknown vendor"),
};
