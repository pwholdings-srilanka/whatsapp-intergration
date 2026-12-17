import { customerpayments } from "./customerpayments.js";
import { estimates } from "./estimates.js";
import { purchaseorders } from "./purchaseorders.js";
import { salesorders } from "./salesorders.js";
import type { DocAdapter, DocType } from "./types.js";
import { vendorpayments } from "./vendorpayments.js";

export * from "./types.js";

export const ADAPTERS: Record<DocType, DocAdapter> = {
  estimate: estimates,
  salesorder: salesorders,
  purchaseorder: purchaseorders,
  customerpayment: customerpayments,
  vendorpayment: vendorpayments,
};
