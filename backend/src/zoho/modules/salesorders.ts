import { baseRow, type DocAdapter } from "./types.js";

/** Sales orders: GET /salesorders (scope ZohoBooks.salesorders.READ). "Confirmed" orders have status open;
 * ?status=open also returns overdue ones (checked on a real org, 2026-12-16). */
export const salesorders: DocAdapter = {
  type: "salesorder",
  label: "Sales order",
  plural: "Sales orders",
  noun: "sales order",
  filePrefix: "SalesOrder",
  webPath: "salesorders",
  path: "/salesorders",
  listKey: "salesorders",
  recordKey: "salesorder",
  partyType: "customer",
  statuses: [
    { value: "draft", label: "Draft" },
    { value: "pending_approval", label: "Pending approval" },
    { value: "approved", label: "Approved" },
    { value: "open", label: "Open (confirmed)" },
    { value: "partially_invoiced", label: "Partially invoiced" },
    { value: "invoiced", label: "Invoiced" },
    { value: "overdue", label: "Overdue" },
    { value: "closed", label: "Closed" },
  ],
  defaultStatuses: ["approved", "open", "overdue"],
  goneStatuses: ["void"],
  modifiedFilter: true,
  contactFromRecord: false,
  toRow: (r) =>
    baseRow(r, { id: "salesorder_id", number: "salesorder_number", contactId: "customer_id", contactName: "customer_name", total: "total", dueOrExpiry: "shipment_date" }, "Unknown customer"),
};
