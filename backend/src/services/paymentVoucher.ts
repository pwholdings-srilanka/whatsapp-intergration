import PDFDocument from "pdfkit";

/**
 * The Payment Voucher for payments made, as a PDF: the same layout and rules as the company's own
 * voucher page (payments-made.pwholdings.lk: payments-made.html / .css / .js). That page gets its
 * data from a Zoho button; here the same fields come from GET /vendorpayments/{id}.
 *
 * Sizes are the page's CSS sizes in mm (A4, 10 mm margins, 190 mm content width). Data rules
 * (amount in words, the bill allocation check, the summary row, bank charges) are ported from
 * payments-made.js unchanged, so the PDF reads the same as the printed page.
 */

/** The voucher's data: the same shape the Zoho button hands to the voucher page. */
export interface VoucherData {
  company: string;
  vendor: string;
  date: string;
  number: string;
  bank: string;
  mode: string;
  memo: string;
  ref: string;
  cheque: string;
  currency: string;
  amount: unknown;
  charges: unknown;
  rows: { bill: string; date: string; total: unknown; amount: unknown }[];
}

/** The payment can't be shown on a voucher (missing date, zero amount, ...). Sending it again won't help. */
export class VoucherDataError extends Error {}

const text = (v: unknown) => (v == null ? "" : String(v).trim());
const first = (...vs: unknown[]) => vs.find((v) => v != null && String(v).trim() !== "");

/** The Zoho button's field mapping, applied to a vendor payment record from the API. */
export function toVoucherData(p: Record<string, any>, company: string, fallbackCurrency?: string | null): VoucherData {
  const bills: Record<string, any>[] = Array.isArray(p.bills) ? p.bills : [];
  return {
    company: text(company),
    vendor: text(first(p.vendor_name, p.payee_name)),
    date: text(first(p.date, p.payment_date)),
    number: text(first(p.payment_number, p.payment_number_formatted)),
    bank: text(first(p.paid_through_account_name, p.account_name)),
    mode: text(p.payment_mode),
    memo: text(first(p.description, p.notes)),
    ref: text(p.reference_number),
    cheque: text(first(p.check_details?.check_number, p.cheque_number, p.check_number)),
    currency: text(first(p.currency_code, fallbackCurrency)).toUpperCase(),
    amount: first(p.amount, p.payment_amount),
    charges: p.bank_charges,
    rows: bills.map((b) => ({
      bill: text(b.bill_number),
      date: text(first(b.bill_date, b.date)),
      total: first(b.bill_amount, b.total),
      amount: first(b.amount_applied, b.payment_amount),
    })),
  };
}

// ── ported from payments-made.js ─────────────────────────────────────────────

const ONES = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
  "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function wordsUnder100(n: number): string {
  return n < 20 ? ONES[n]! : TENS[Math.floor(n / 10)]! + (n % 10 ? "-" + ONES[n % 10] : "");
}

export function numberWords(n: number): string {
  n = Math.floor(Math.abs(n));
  if (n < 100) return wordsUnder100(n);
  if (n < 1000) return wordsUnder100(Math.floor(n / 100)) + " Hundred" + (n % 100 ? " " + numberWords(n % 100) : "");
  for (const [size, label] of [[1e12, "Trillion"], [1e9, "Billion"], [1e6, "Million"], [1e3, "Thousand"]] as const) {
    if (n >= size) return numberWords(Math.floor(n / size)) + " " + label + (n % size ? " " + numberWords(n % size) : "");
  }
  return String(n);
}

export function currencyDigits(currency = ""): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

export function amountWords(value: unknown, currency = ""): string {
  if (value == null || String(value).trim() === "") return "";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "";
  const digits = currencyDigits(currency);
  const scale = 10 ** digits;
  const absolute = Math.round(Math.abs(amount) * scale);
  const whole = Math.floor(absolute / scale);
  const fraction = absolute % scale;
  const prefix = amount < 0 ? "Minus " : "";
  if (!fraction) return prefix + numberWords(whole) + " Only";
  const unit = digits === 2 ? "Cents" : digits === 3 ? "Thousandths" : "Fraction";
  return prefix + numberWords(whole) + " and " + numberWords(fraction) + " " + unit + " Only";
}

export function formatDate(value: unknown): string {
  const t = String(value || "").trim();
  if (!t) return "";
  const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : t;
}

export function fmt(value: unknown, currency = ""): string {
  if (value == null || String(value).trim() === "") return "";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "";
  const digits = currencyDigits(currency);
  return amount.toLocaleString("en-LK", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Everything the PDF shows, worked out by the page's render() rules. */
export interface VoucherModel {
  company: string;
  fields: { payee: string; bank: string; mode: string; memo: string; date: string; number: string; cheque: string; ref: string };
  headers: [string, string, string, string];
  lines: [string, string, string, string][];
  totalLabel: string;
  total: string;
  words: string;
  /** "Bank charges (separate)  LKR 150.00", or null. */
  charges: string | null;
}

export function voucherModel(p: VoucherData): VoucherModel {
  const company = p.company.trim();
  const cur = p.currency.trim().toUpperCase();
  if (!company) throw new VoucherDataError("The organization name is missing.");
  if (!/^[A-Z]{3}$/.test(cur)) throw new VoucherDataError("The payment's currency is missing.");
  if (!p.date) throw new VoucherDataError("The payment date is missing.");

  const scale = 10 ** currencyDigits(cur);
  const units = (x: unknown) => {
    const value = Number(x) * scale;
    const rounded = Math.round(value);
    if (x == null || String(x).trim() === "" || !Number.isSafeInteger(rounded) || rounded < 0 || Math.abs(value - rounded) > 0.0001) {
      throw new VoucherDataError("The payment amount isn't valid for its currency.");
    }
    return rounded;
  };
  const total = units(p.amount);
  if (!total) throw new VoucherDataError("The payment amount is zero. Check the payment in Zoho Books.");

  const rows = p.rows;
  const validRows = rows.length > 0 && rows.every((b) => b.amount != null && String(b.amount).trim() !== "");
  const allocated = validRows ? rows.reduce((sum, b) => sum + units(b.amount), 0) : 0;

  let headers: VoucherModel["headers"] = ["Bill Date", "Bill No", "Bill Amount", "Payment"];
  const lines: VoucherModel["lines"] = [];
  if (validRows && allocated === total) {
    for (const b of rows) {
      if (units(b.amount) <= 0) continue;
      const billAmount = b.total == null || b.total === "" ? "" : fmt(units(b.total) / scale, cur);
      lines.push([formatDate(b.date), b.bill ?? "", billAmount, fmt(b.amount, cur)]);
    }
  } else {
    // The bills don't add up to the payment (or there are none): one summary row, like the page.
    headers = ["Payment Date", "Description", "Reference", "Payment"];
    lines.push([formatDate(p.date), "Vendor payment", p.ref ?? "", fmt(p.amount, cur)]);
  }

  return {
    company: company.toUpperCase(),
    fields: {
      payee: p.vendor,
      bank: p.bank,
      mode: p.mode,
      memo: p.memo,
      date: formatDate(p.date),
      number: p.number,
      cheque: p.cheque,
      ref: p.ref,
    },
    headers,
    lines,
    totalLabel: "Total " + cur,
    total: fmt(p.amount, cur),
    words: amountWords(p.amount, cur),
    charges: Number(p.charges) > 0 ? `Bank charges (separate)  ${cur} ${fmt(units(p.charges) / scale, cur)}` : null,
  };
}

// ── drawing ─────────────────────────────────────────────────────────────────

const MM = 72 / 25.4;
const mm = (n: number) => n * MM;
const PAGE_H = mm(297);
const LEFT = mm(10);
const WIDTH = mm(190);
const BOTTOM = PAGE_H - mm(10);
const SIZE = 10;
const LINE = 0.25 * MM;
const REG = "Helvetica";
const BOLD = "Helvetica-Bold";

export interface VoucherOptions {
  /** Show the Prepared By and Checked By signature lines (the page's checkbox). Default true. */
  showSigners?: boolean;
}

/** Fetches the payment from Zoho and returns its voucher PDF. */
export async function paymentVoucherPdf(
  client: { vendorPayment(id: string): Promise<Record<string, any>> },
  paymentId: string,
  company: string,
  fallbackCurrency?: string | null,
): Promise<Buffer> {
  return renderPaymentVoucher(toVoucherData(await client.vendorPayment(paymentId), company, fallbackCurrency));
}

/** The voucher as PDF bytes. Throws VoucherDataError when the payment can't be shown. */
export function renderPaymentVoucher(data: VoucherData, opts: VoucherOptions = {}): Promise<Buffer> {
  const m = voucherModel(data);
  const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `${data.company} - Payment Voucher`, Author: data.company } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  draw(doc, m, opts.showSigners ?? true);
  doc.end();
  return done;
}

type Doc = PDFKit.PDFDocument;

function h(doc: Doc, s: string, width: number, font = REG, size = SIZE) {
  return doc.font(font).fontSize(size).heightOfString(s || " ", { width, lineGap: 1 });
}

function put(doc: Doc, s: string, x: number, y: number, width: number, o: { font?: string; size?: number; align?: "left" | "center" | "right" } = {}) {
  doc.font(o.font ?? REG).fontSize(o.size ?? SIZE).fillColor("#111").text(s, x, y, { width, align: o.align ?? "left", lineGap: 1 });
}

function line(doc: Doc, x1: number, y1: number, x2: number, y2: number, color = "#555", width = LINE, dash?: number) {
  doc.save().lineWidth(width).strokeColor(color);
  if (dash) doc.dash(dash, { space: dash });
  doc.moveTo(x1, y1).lineTo(x2, y2).stroke().restore();
}

function draw(doc: Doc, m: VoucherModel, showSigners: boolean) {
  let y = mm(10) + mm(8);

  // Company and title.
  put(doc, m.company, LEFT, y, WIDTH, { font: BOLD, size: 16, align: "center" });
  y += h(doc, m.company, WIDTH, BOLD, 16) + mm(5);
  put(doc, "Payment Voucher", LEFT, y, WIDTH, { font: BOLD, size: 13, align: "center" });
  y += h(doc, "Payment Voucher", WIDTH, BOLD, 13) + mm(4);

  // Payee / Bank / Mode / Memo on the left, the Date box on the right; both end on the same line.
  const rightW = mm(57);
  const leftW = WIDTH - rightW - mm(5);
  const labelW = mm(15);
  const colonW = mm(4);
  const valueX = LEFT + labelW + colonW;
  const valueW = leftW - labelW - colonW;
  const left: [string, string][] = [
    ["Payee", m.fields.payee],
    ["Bank", m.fields.bank],
    ["Mode", m.fields.mode],
    ["Memo", m.fields.memo],
  ];
  const leftRowH = left.map(([, v]) => Math.max(mm(7), h(doc, v, valueW) + mm(1.5)));
  const leftH = leftRowH.reduce((a, b) => a + b, 0);

  const pad = { x: mm(1.3), y: mm(1.1) };
  const keyW = rightW * 0.48;
  const right: [string, string][] = [
    ["Date", m.fields.date],
    ["Payment No", m.fields.number],
    ["Cheque No", m.fields.cheque],
    ["Ref No", m.fields.ref],
  ];
  const rightRowH = right.map(([k, v]) => Math.max(h(doc, k, keyW - 2 * pad.x), h(doc, v, rightW - keyW - 2 * pad.x)) + 2 * pad.y);
  const rightH = rightRowH.reduce((a, b) => a + b, 0);

  const metaH = Math.max(leftH, rightH);
  let ly = y + metaH - leftH;
  left.forEach(([k, v], i) => {
    const rowBottom = ly + leftRowH[i]!;
    const vh = h(doc, v, valueW);
    const textY = rowBottom - vh - mm(0.6);
    put(doc, k, LEFT, rowBottom - h(doc, k, labelW, BOLD) - mm(0.6), labelW, { font: BOLD });
    put(doc, ":", LEFT + labelW, textY, colonW);
    put(doc, v, valueX, textY, valueW);
    line(doc, valueX, rowBottom, valueX + valueW, rowBottom);
    ly = rowBottom;
  });

  const rx = LEFT + leftW + mm(5);
  let ry = y + metaH - rightH;
  doc.save().lineWidth(LINE).strokeColor("#555").rect(rx, ry, rightW, rightH).stroke().restore();
  line(doc, rx + keyW, ry, rx + keyW, ry + rightH);
  right.forEach(([k, v], i) => {
    put(doc, k, rx + pad.x, ry + pad.y, keyW - 2 * pad.x);
    put(doc, v, rx + keyW + pad.x, ry + pad.y, rightW - keyW - 2 * pad.x);
    ry += rightRowH[i]!;
    if (i < right.length - 1) line(doc, rx, ry, rx + rightW, ry);
  });
  y += metaH + mm(4);

  // The bills table (repeats its header on a new page).
  const cols = [0.21, 0.31, 0.24, 0.24].map((f) => f * WIDTH);
  const cell = { x: mm(1.5), y: mm(1.4) };
  const rowH = (cells: string[], font: string) => Math.max(...cells.map((c, i) => h(doc, c, cols[i]! - 2 * cell.x, font))) + 2 * cell.y;
  const drawRow = (cells: string[], top: number, height: number, header: boolean) => {
    let x = LEFT;
    cells.forEach((c, i) => {
      put(doc, c, x + cell.x, top + cell.y, cols[i]! - 2 * cell.x, {
        font: header ? BOLD : REG,
        align: header ? "center" : i > 1 ? "right" : "left",
      });
      if (i > 0) line(doc, x, top, x, top + height);
      x += cols[i]!;
    });
  };
  const headH = rowH(m.headers, BOLD);
  let frameTop = y;
  drawRow(m.headers, y, headH, true);
  y += headH;
  line(doc, LEFT, y, LEFT + WIDTH, y, "#444");
  for (const cells of m.lines) {
    const rh = rowH(cells, REG);
    if (y + rh > BOTTOM) {
      doc.save().lineWidth(LINE).strokeColor("#444").rect(LEFT, frameTop, WIDTH, y - frameTop).stroke().restore();
      doc.addPage({ size: "A4", margin: 0 });
      y = frameTop = mm(10);
      drawRow(m.headers, y, headH, true);
      y += headH;
      line(doc, LEFT, y, LEFT + WIDTH, y, "#444");
    }
    drawRow(cells, y, rh, false);
    y += rh;
  }
  doc.save().lineWidth(LINE).strokeColor("#444").rect(LEFT, frameTop, WIDTH, y - frameTop).stroke().restore();

  // Amount in words, the total, signatures and the receipt stay together on one page.
  const totalBoxW = mm(32);
  const labelTW = doc.font(BOLD).fontSize(SIZE).widthOfString(m.totalLabel);
  const wordsW = WIDTH - totalBoxW - labelTW - 2 * mm(2);
  const wordsLabelW = mm(21);
  const wordsH = Math.max(mm(11), h(doc, m.words, wordsW - wordsLabelW - 2 * mm(1.5)) + 2 * mm(1.5), h(doc, "Amount In\nWords", wordsLabelW - 2 * mm(1.5)) + 2 * mm(1.5));
  const chargesH = m.charges ? h(doc, m.charges, WIDTH) + mm(1) : 0;
  const footerH = mm(3) + wordsH + chargesH + mm(13) + mm(7) + mm(1.5) + mm(5) + mm(10) + mm(5) + 3 * mm(11.5);
  if (y + footerH > BOTTOM) {
    doc.addPage({ size: "A4", margin: 0 });
    y = mm(10);
  } else {
    y += mm(3);
  }

  doc.save().lineWidth(LINE).strokeColor("#555").rect(LEFT, y, wordsW, wordsH).stroke().restore();
  line(doc, LEFT + wordsLabelW, y, LEFT + wordsLabelW, y + wordsH);
  put(doc, "Amount In\nWords", LEFT + mm(1.5), y + mm(1.5), wordsLabelW - 2 * mm(1.5));
  put(doc, m.words, LEFT + wordsLabelW + mm(1.5), y + mm(1.5), wordsW - wordsLabelW - 2 * mm(1.5));
  put(doc, m.totalLabel, LEFT + wordsW + mm(2), y + mm(2), labelTW + 1, { font: BOLD });
  const tx = LEFT + WIDTH - totalBoxW;
  const totalH = Math.max(mm(7), h(doc, m.total, totalBoxW - 2 * mm(1.4)) + 2 * mm(1.4));
  doc.save().lineWidth(LINE).strokeColor("#555").rect(tx, y, totalBoxW, totalH).stroke().restore();
  put(doc, m.total, tx + mm(1.4), y + mm(1.4), totalBoxW - 2 * mm(1.4), { align: "right" });
  y += wordsH;
  if (m.charges) {
    put(doc, m.charges, LEFT, y + mm(1), WIDTH, { align: "right" });
    y += chargesH;
  }

  // Prepared By / Checked By / Approved By (only Approved By when the signers are hidden).
  y += mm(13);
  const gap = mm(12);
  const sigW = (WIDTH - 2 * gap) / 3;
  ["Prepared By", "Checked By", "Approved By"].forEach((label, i) => {
    if (!showSigners && i < 2) return;
    const x = LEFT + i * (sigW + gap);
    line(doc, x, y + mm(7), x + sigW, y + mm(7), "#444", LINE, 1);
    put(doc, label, x, y + mm(7) + mm(1.5), sigW, { font: BOLD, align: "center" });
  });
  y += mm(7) + mm(1.5) + h(doc, "Approved By", sigW, BOLD);

  // Receipt: Received By / Name / NIC.
  y += mm(10);
  line(doc, LEFT, y, LEFT + WIDTH, y, "#555", 0.5 * MM, 3);
  y += mm(5);
  const receiptLeftW = WIDTH - mm(72) - mm(8);
  for (const label of ["Received By", "Name", "NIC"]) {
    y += mm(2.5);
    const rowBottom = y + mm(4);
    put(doc, label, LEFT, rowBottom - h(doc, label, mm(34), BOLD), mm(34), { font: BOLD });
    put(doc, ":", LEFT + mm(34), rowBottom - h(doc, ":", mm(4)), mm(4));
    line(doc, LEFT + mm(38), rowBottom, LEFT + receiptLeftW, rowBottom, "#444", LINE, 1);
    y = rowBottom + mm(5);
  }
}
