import { describe, expect, it } from "vitest";
import { amountWords, renderPaymentVoucher, toVoucherData, voucherModel, VoucherDataError } from "../src/services/paymentVoucher.js";

const record = {
  payment_number: "3",
  date: "2026-12-24",
  vendor_name: "ASMI BEEF",
  paid_through_account_name: "Amana JBB- 0010539512002",
  payment_mode: "Cash",
  description: "GRN 002- ASMI BEEF SECOD PAYMENY",
  reference_number: "",
  amount: 1180,
  currency_code: "LKR",
  bills: [{ bill_number: "INV 001", date: "2026-11-28", total: 1180, amount_applied: 1180 }],
};

describe("payment voucher (same rules as the voucher page)", () => {
  it("maps the payment like the Zoho button and fills the voucher", () => {
    const m = voucherModel(toVoucherData(record, "Asiana Mart Pvt Ltd"));
    expect(m.company).toBe("ASIANA MART PVT LTD");
    expect(m.fields).toEqual({
      payee: "ASMI BEEF",
      bank: "Amana JBB- 0010539512002",
      mode: "Cash",
      memo: "GRN 002- ASMI BEEF SECOD PAYMENY",
      date: "24/12/2026",
      number: "3",
      cheque: "",
      ref: "",
    });
    expect(m.headers).toEqual(["Bill Date", "Bill No", "Bill Amount", "Payment"]);
    expect(m.lines).toEqual([["28/11/2026", "INV 001", "1,180.00", "1,180.00"]]);
    expect(m.totalLabel).toBe("Total LKR");
    expect(m.total).toBe("1,180.00");
    expect(m.words).toBe("One Thousand One Hundred Eighty Only");
    expect(m.charges).toBeNull();
  });

  it("reads the cheque number and the currency from the organization when the record has none", () => {
    const d = toVoucherData({ ...record, currency_code: undefined, check_details: { check_number: "000451" } }, "X", "lkr");
    expect(d.cheque).toBe("000451");
    expect(d.currency).toBe("LKR");
  });

  it("shows one summary row when the bills don't add up to the payment, and bank charges", () => {
    const m = voucherModel(toVoucherData({ ...record, reference_number: "R-1", bank_charges: 150, bills: [{ bill_number: "B", amount_applied: 1000 }] }, "X"));
    expect(m.headers).toEqual(["Payment Date", "Description", "Reference", "Payment"]);
    expect(m.lines).toEqual([["24/12/2026", "Vendor payment", "R-1", "1,180.00"]]);
    expect(m.charges).toBe("Bank charges (separate)  LKR 150.00");
    expect(voucherModel(toVoucherData({ ...record, bills: [] }, "X")).headers[0]).toBe("Payment Date");
  });

  it("writes cents and large amounts in words", () => {
    expect(amountWords(1234567.5, "LKR")).toBe("One Million Two Hundred Thirty-Four Thousand Five Hundred Sixty-Seven and Fifty Cents Only");
    expect(amountWords(100, "LKR")).toBe("One Hundred Only");
  });

  it("refuses payments the page refuses", () => {
    expect(() => voucherModel(toVoucherData(record, ""))).toThrow(VoucherDataError);
    expect(() => voucherModel(toVoucherData({ ...record, amount: 0 }, "X"))).toThrow(/zero/);
    expect(() => voucherModel(toVoucherData({ ...record, date: "" }, "X"))).toThrow(/date/);
    expect(() => voucherModel(toVoucherData({ ...record, currency_code: "" }, "X"))).toThrow(/currency/);
    expect(() => voucherModel(toVoucherData({ ...record, amount: 10.005 }, "X"))).toThrow(VoucherDataError);
  });

  it("renders a PDF, on more pages when there are many bills", async () => {
    const one = await renderPaymentVoucher(toVoucherData(record, "Asiana Mart Pvt Ltd"));
    expect(one.subarray(0, 5).toString()).toBe("%PDF-");
    const bills = Array.from({ length: 60 }, (_, i) => ({ bill_number: `B-${i}`, date: "2026-11-01", total: 100, amount_applied: 100 }));
    const many = await renderPaymentVoucher(toVoucherData({ ...record, amount: 6000, bills }, "X"), { showSigners: false });
    expect(many.toString("latin1").match(/\/Type \/Page\b/g)!.length).toBeGreaterThan(1);
  });
});
