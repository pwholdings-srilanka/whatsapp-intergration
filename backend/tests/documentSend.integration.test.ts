import { readFileSync } from "node:fs";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { HttpError } from "../src/lib/errors.js";
import { documentValues, renderTemplate, unknownPlaceholders } from "../src/lib/messageTemplate.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { InlineJobs } from "../src/services/jobs.js";
import { SendWorker, pdfFileName, recoverStuckSends } from "../src/services/send.js";
import type { WaSessions, WaState } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS, useOrg } from "./helpers.js";

/** Phase 11: quotations, orders and payments are sent on WhatsApp like invoices. */

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let jobs: InlineJobs;
let wa: FakeWa;
let ip = 0;

class FakeWa {
  state: WaState = "connected";
  onWhatsApp = new Set(["+94771111111", "+94772222222", "+94773333333"]);
  sent: { companyId: string; jid: string; content: Record<string, unknown> }[] = [];
  onMessageStatus: ((companyId: string, id: string, status: number) => void) | null = null;
  private n = 0;
  async live() {
    return { state: this.state, qr: null, qrExpired: false };
  }
  async lookup(_c: string, e164: string) {
    if (this.state !== "connected") throw new HttpError(409, "WhatsApp isn't connected.", { reason: "wa_not_connected" });
    return this.onWhatsApp.has(e164) ? `${e164.slice(1)}@s.whatsapp.net` : null;
  }
  async send(companyId: string, jid: string, content: Record<string, unknown>) {
    this.sent.push({ companyId, jid, content });
    return `DOCMSG${++this.n}`;
  }
  async stop() {}
  async resume() {}
}

let zcalls: { method: string; path: string; query: URLSearchParams }[];
let zohoMode: "ok" | "missing";
let vendorPaymentPatch: Record<string, unknown>;
const PDF = Buffer.from("%PDF-1.4 fake document");

function fakeFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json({ access_token: "1000.at", expires_in: 3600 }));
  zcalls.push({ method: init.method ?? "GET", path: url.pathname, query: url.searchParams });
  if (zohoMode === "missing") return Promise.resolve(Response.json({ code: 1002, message: "does not exist" }, { status: 404 }));
  if (url.searchParams.get("accept") === "pdf") return Promise.resolve(new Response(PDF, { headers: { "content-type": "application/pdf" } }));
  if (url.pathname.startsWith("/books/v3/vendorpayments/")) {
    const record = JSON.parse(readFileSync(new URL("./fixtures/zoho/vendorpayment-record.json", import.meta.url), "utf8"));
    return Promise.resolve(Response.json({ ...record, vendorpayment: { ...record.vendorpayment, ...vendorPaymentPatch } }));
  }
  return Promise.resolve(Response.json({ code: 1002 }, { status: 404 }));
}

function worker() {
  return new SendWorker(db, env, wa as unknown as WaSessions, jobs, {
    zoho: { minIntervalMs: 0, sleep: async () => {} },
    sleep: async () => {},
    rand: () => 0.5,
  });
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  jobs = new InlineJobs(db, env);
  wa = new FakeWa();
  app = createApp({ env, db, jobs, wa: wa as unknown as WaSessions });
  zcalls = [];
  zohoMode = "ok";
  vendorPaymentPatch = {};
  resetZohoThrottle();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

type DocIn = { type: string; n: string; phone?: string | null; status?: string; send?: string; removed?: boolean; due?: string | null };

async function setup(opts: { enabled?: string[] } = {}) {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.9.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `Docs ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.9.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  const enabled = opts.enabled ?? ["estimate", "vendorpayment"];
  await db.query(
    `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at, doc_settings)
       values ($1, 'com', '1000.C', $2, '60001', $3, now(), $4::jsonb)`,
    [
      id,
      encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"),
      encryptSecret(env.ENCRYPTION_KEY, "1000.refresh"),
      JSON.stringify(Object.fromEntries(enabled.map((t) => [t, { enabled: true }]))),
    ],
  );
  await useOrg(db, company, id);
  const doc = async (d: DocIn) => {
    const vendor = d.type === "purchaseorder" || d.type === "vendorpayment";
    const { rows } = await db.query<{ id: string }>(
      `insert into documents (org_id, doc_type, zoho_id, doc_number, party_type, contact_name, contact_phone, phone_status,
                              total, currency, doc_date, due_or_expiry_date, zoho_status, reference_number, payment_mode,
                              send_status, removed_at)
       values ((select id from zoho_orgs where company_id = $1 order by created_at, id limit 1), $2, $3, $4, $5, $6, $7, $8, 485000, 'LKR', '2026-12-12', $9, 'sent', 'Spice export Q1', $10, $11,
               case when $12 then now() end)
       returning id`,
      [
        id,
        d.type,
        `46${d.n}`,
        d.n,
        vendor ? "vendor" : "customer",
        vendor ? "Kandy Packaging" : "Ceylon Spice Co.",
        d.phone === undefined ? "+94771111111" : d.phone,
        d.status ?? (d.phone === null ? "missing" : "ok"),
        d.due === undefined ? "2026-12-18" : d.due,
        vendor ? "Cash" : null,
        d.send ?? "unsent",
        d.removed ?? false,
      ],
    );
    return rows[0]!.id;
  };
  return { id, company, doc };
}

async function row(id: string) {
  const { rows } = await db.query<{ send_status: string; last_error: string | null; last_wa_message_id: string | null }>(
    "select send_status, last_error, last_wa_message_id from documents where id = $1",
    [id],
  );
  return rows[0]!;
}
async function events(documentId: string) {
  const { rows } = await db.query<{ status: string; invoice_id: string | null }>(
    "select status, invoice_id from message_events where document_id = $1 order by id",
    [documentId],
  );
  return rows;
}

const QUOTE = "Hello {customer_name}, quotation {quotation_number} for {amount}, valid until {valid_until}. {reference} – {company_name}";

describe("message templates per document type", () => {
  it("each type gets its own starter templates, fields and default; invoices are untouched", async () => {
    const { company } = await setup();
    const inv = await company.get("/api/app/templates");
    expect(inv.body.templates.map((t: { name: string }) => t.name)).toEqual(["New invoice", "Payment reminder"]);
    expect(inv.body.templates[0]).toMatchObject({ docType: "invoice", isDefault: true });

    const q = await company.get("/api/app/templates?docType=estimate");
    expect(q.status).toBe(200);
    expect(q.body.templates.map((t: { name: string; isDefault: boolean }) => [t.name, t.isDefault])).toEqual([
      ["Quotation", true],
      ["Quotation follow-up", false],
    ]);
    for (const type of ["salesorder", "purchaseorder", "customerpayment", "vendorpayment"]) {
      const r = await company.get(`/api/app/templates?docType=${type}`);
      expect(r.body.templates).toHaveLength(1);
      expect(unknownPlaceholders(r.body.templates[0].body, type as "salesorder")).toEqual([]);
    }
    expect((await company.get("/api/app/templates?docType=bogus")).status).toBe(400);

    // Fields are checked per type.
    const wrong = await company.post("/api/app/templates").send({ name: "Bad", body: "Invoice {invoice_number}", docType: "estimate" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toMatch(/Unknown field \{invoice_number\}.*\{quotation_number\}/);
    // The same name can exist once per type; a new default replaces the old one of that type only.
    const made = await company.post("/api/app/templates").send({ name: "New invoice", body: QUOTE, docType: "estimate", isDefault: true });
    expect(made.status).toBe(201);
    expect(made.body.templates.filter((t: { isDefault: boolean }) => t.isDefault).map((t: { name: string }) => t.name)).toEqual(["New invoice"]);
    expect((await company.get("/api/app/templates")).body.templates.find((t: { isDefault: boolean }) => t.isDefault).name).toBe("New invoice");

    // A template keeps its type and its type's fields.
    const id = made.body.template.id as string;
    expect((await company.put(`/api/app/templates/${id}`).send({ name: "X", body: QUOTE, docType: "invoice" })).status).toBe(400);
    expect((await company.put(`/api/app/templates/${id}`).send({ name: "X", body: "Due {due_date}" })).status).toBe(400);
    const ok = await company.put(`/api/app/templates/${id}`).send({ name: "Quote v2", body: QUOTE, isDefault: true });
    expect(ok.status).toBe(200);
    expect(ok.body.templates.every((t: { docType: string }) => t.docType === "estimate")).toBe(true);

    // The last template of a type can't be deleted, even though other types have templates.
    const so = (await company.get("/api/app/templates?docType=salesorder")).body.templates[0];
    expect((await company.delete(`/api/app/templates/${so.id}`).send({})).status).toBe(409);
    const del = await company.delete(`/api/app/templates/${id}`).send({});
    expect(del.status).toBe(200);
    expect(del.body.templates.find((t: { isDefault: boolean }) => t.isDefault).name).toBe("Quotation");
  });

  it("fills a document's values into the text", () => {
    const v = documentValues(
      "customerpayment",
      { party: "Lanka Hardware", number: "PR-00045", total: 1116250.5, currency: "LKR", date: "2026-12-15", due: null, reference: null, paymentMode: "Bank Transfer" },
      "PW Holdings",
    );
    expect(renderTemplate("{customer_name} paid {amount} on {payment_date} by {payment_mode}. {receipt_number}{reference} {invoice_number}", v)).toBe(
      "Lanka Hardware paid LKR 1,116,250.50 on 15 Dec 2026 by Bank Transfer. PR-00045 {invoice_number}",
    );
    expect(pdfFileName("Quotation", "QT-00012")).toBe("Quotation-QT-00012.pdf");
    expect(pdfFileName("PaymentAdvice", "PM 9/A")).toBe("PaymentAdvice-PM-9-A.pdf");
  });
});

describe("POST /api/app/documents/send", () => {
  it("queues eligible documents of the type, explains the rest, and never twice", async () => {
    const { company, doc } = await setup();
    const a = await doc({ type: "estimate", n: "QT-00031" });
    const b = await doc({ type: "estimate", n: "QT-00032", phone: "+94772222222", send: "failed" });
    const noNumber = await doc({ type: "estimate", n: "QT-00033", phone: null });
    const sent = await doc({ type: "estimate", n: "QT-00034", send: "read" });
    const removed = await doc({ type: "estimate", n: "QT-00035", removed: true });
    const otherType = await doc({ type: "vendorpayment", n: "PM-00009" });

    const res = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [a, b, noNumber, sent, removed, otherType], body: QUOTE });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ queued: 2, undoSeconds: 8 });
    expect(Object.fromEntries(res.body.skipped.map((s: { id: string; reason: string }) => [s.id, s.reason]))).toEqual({
      [noNumber]: "no_number",
      [sent]: "already_sent",
      [removed]: "removed",
      [otherType]: "not_found", // another type's document isn't sent as a quotation
    });
    expect(res.body.skipped.find((s: { id: string }) => s.id === sent).number).toBe("QT-00034");
    expect(jobs.sends.map((s) => s.job)).toEqual([
      expect.objectContaining({ kind: "document", documentId: expect.any(String), zohoTemplateId: null }),
      expect.objectContaining({ kind: "document" }),
    ]);
    expect((await row(a)).send_status).toBe("queued");
    expect((await events(a)).map((e) => e.status)).toEqual(["queued"]);

    // A double click doesn't queue again.
    const again = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [a], body: QUOTE });
    expect(again.status).toBe(200);
    expect(again.body.skipped).toEqual([{ id: a, number: "QT-00031", reason: "already_queued" }]);
    // Resend picks up already-sent ones.
    const re = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [sent], body: QUOTE, resend: true });
    expect(re.body.queued).toBe(1);
  });

  it("refuses types that are off, unknown fields and bad input", async () => {
    const { company, doc } = await setup({ enabled: ["estimate"] });
    const so = await doc({ type: "salesorder", n: "SO-00031" });
    const off = await company.post("/api/app/documents/send").send({ docType: "salesorder", documentIds: [so], body: "Order {order_number}" });
    expect(off.status).toBe(409);
    expect(off.body.error).toMatch(/Turn on sales orders in Settings → Sync/);

    const q = await doc({ type: "estimate", n: "QT-1" });
    const bad = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [q], body: "Invoice {invoice_number}" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Unknown field \{invoice_number\}/);
    expect((await company.post("/api/app/documents/send").send({ docType: "invoice", documentIds: [q], body: "x" })).status).toBe(400);
    expect((await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [], body: "x" })).status).toBe(400);
    expect((await row(q)).send_status).toBe("unsent");
  });

  it("Undo puts the documents back", async () => {
    const { company, doc } = await setup();
    const a = await doc({ type: "estimate", n: "QT-1", send: "failed" });
    const res = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [a], body: QUOTE });
    const undo = await company.post("/api/app/documents/send/undo").send({ batchId: res.body.batchId });
    expect(undo.body).toEqual({ restored: 1, alreadySent: 0 });
    expect((await row(a)).send_status).toBe("failed");
    expect(jobs.sends).toHaveLength(0);
    expect(await events(a)).toEqual([]);
  });

  it("documents and invoices share the pacing and the daily limit", async () => {
    const { id, company, doc } = await setup();
    const a = await doc({ type: "estimate", n: "QT-1" });
    await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [a], body: QUOTE });
    const { rows } = await db.query<{ id: string }>(
      `insert into invoices (org_id, zoho_invoice_id, invoice_number, customer_name, customer_phone, phone_status, total, balance, zoho_status)
       values ((select id from zoho_orgs where company_id = $1 order by created_at, id limit 1), '9001', 'INV-1', 'C', '+94772222222', 'ok', 10, 10, 'sent') returning id`,
      [id],
    );
    const inv = await company.post("/api/app/invoices/send").send({ invoiceIds: [rows[0]!.id], body: "Hi {customer_name}" });
    expect(inv.body.remainingToday).toBe(env.WA_DAILY_SEND_LIMIT - 2);
    const [d, i] = jobs.sends.map((s) => s.startAfter.getTime());
    expect(i! - d!).toBeGreaterThanOrEqual(env.WA_SEND_MIN_GAP_SECONDS * 1000);
  });

  it("another company's documents are never queued", async () => {
    const one = await setup();
    const two = await setup();
    const theirs = await two.doc({ type: "estimate", n: "QT-9" });
    const res = await one.company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [theirs], body: QUOTE });
    expect(res.body.skipped).toEqual([{ id: theirs, number: null, reason: "not_found" }]);
    expect((await row(theirs)).send_status).toBe("unsent");
  });
});

describe("sending a document (the wa.send job)", () => {
  it("sends Zoho's PDF of the right module with the file name and the filled-in message", async () => {
    const { company, doc } = await setup();
    const q = await doc({ type: "estimate", n: "QT-00031" });
    const pm = await doc({ type: "vendorpayment", n: "PM-00009", phone: "+94773333333", due: null });
    await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [q], body: QUOTE });
    await company
      .post("/api/app/documents/send")
      .send({ docType: "vendorpayment", documentIds: [pm], body: "Hello {vendor_name}, we paid {amount} on {payment_date} ({payment_mode}). {payment_number}" });

    const w = worker();
    for (const s of [...jobs.sends]) expect(await w.process(s.job)).toBe("sent");

    expect(zcalls.map((c) => [c.path, c.query.get("accept")])).toEqual([
      ["/books/v3/estimates/46QT-00031", "pdf"],
      ["/books/v3/vendorpayments/46PM-00009", null], // the payment record, for the Payment Voucher
    ]);
    expect(zcalls.every((c) => c.method === "GET")).toBe(true); // nothing is changed in Zoho
    expect(wa.sent.map((s) => [s.jid, s.content.fileName, s.content.mimetype])).toEqual([
      ["94771111111@s.whatsapp.net", "Quotation-QT-00031.pdf", "application/pdf"],
      ["94773333333@s.whatsapp.net", "PaymentAdvice-PM-00009.pdf", "application/pdf"],
    ]);
    expect(wa.sent[0]!.content.caption).toMatch(
      /^Hello Ceylon Spice Co\., quotation QT-00031 for LKR 485,000, valid until 18 Dec 2026\. Spice export Q1 – Docs \d+$/,
    );
    expect(wa.sent[1]!.content.caption).toBe("Hello Kandy Packaging, we paid LKR 485,000 on 12 Dec 2026 (Cash). PM-00009");
    // The payment goes out as the company's Payment Voucher, not Zoho's PDF.
    const voucher = wa.sent[1]!.content.document as Buffer;
    expect(voucher.subarray(0, 5).toString()).toBe("%PDF-");
    expect(voucher.equals(PDF)).toBe(false);
    expect(wa.sent[0]!.content.document).toEqual(PDF);
    expect(await row(q)).toMatchObject({ send_status: "sent", last_wa_message_id: "DOCMSG1", last_error: null });
    expect((await events(q)).map((e) => [e.status, e.invoice_id])).toEqual([
      ["queued", null],
      ["sent", null],
    ]);

    // Receipts move the document forward, like invoices.
    await w.onReceipt((await db.query<{ company_id: string }>("select company_id from documents where id = $1", [q])).rows[0]!.company_id, "DOCMSG1", "read");
    expect((await row(q)).send_status).toBe("read");
    expect((await events(q)).map((e) => e.status)).toEqual(["queued", "sent", "read"]);
  });

  it("explains failures with the document's own name and keeps it retryable", async () => {
    const { company, doc } = await setup();
    const q = await doc({ type: "estimate", n: "QT-1" });
    const gone = await doc({ type: "estimate", n: "QT-2", phone: "+94770000000" });
    await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [q, gone], body: QUOTE });
    zohoMode = "missing";
    const w = worker();
    const [first, second] = [...jobs.sends];
    expect(await w.process(first!.job)).toBe("failed");
    expect(await row(q)).toMatchObject({ send_status: "failed", last_error: "This quotation no longer exists in Zoho Books." });
    zohoMode = "ok";
    expect(await w.process(second!.job)).toBe("failed");
    expect((await row(gone)).last_error).toBe("This number isn't on WhatsApp.");
    // Failed documents can be sent again.
    const retry = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [q], body: QUOTE });
    expect(retry.body.queued).toBe(1);
  });

  it("a payment that can't make a voucher fails with the reason and isn't retried", async () => {
    const { company, doc } = await setup();
    const pm = await doc({ type: "vendorpayment", n: "PM-00009", phone: "+94773333333", due: null });
    await company.post("/api/app/documents/send").send({ docType: "vendorpayment", documentIds: [pm], body: "Paid {payment_number}" });
    vendorPaymentPatch = { amount: 0 };
    expect(await worker().process(jobs.sends[0]!.job)).toBe("failed");
    expect(await row(pm)).toMatchObject({
      send_status: "failed",
      last_error: "Couldn't make the payment voucher: The payment amount is zero. Check the payment in Zoho Books.",
    });
    expect(wa.sent).toHaveLength(0);
  });

  it("an undone document is not sent, and lost sends are marked failed", async () => {
    const { company, doc } = await setup();
    const q = await doc({ type: "estimate", n: "QT-1" });
    const res = await company.post("/api/app/documents/send").send({ docType: "estimate", documentIds: [q], body: QUOTE });
    const job = jobs.sends[0]!.job;
    await company.post("/api/app/documents/send/undo").send({ batchId: res.body.batchId });
    expect(await worker().process(job)).toBe("skipped");
    expect(wa.sent).toHaveLength(0);

    await db.query("update documents set send_status = 'sending', updated_at = now() - interval '2 hours' where id = $1", [q]);
    await db.query("alter table documents disable trigger all");
    await db.query("update documents set updated_at = now() - interval '2 hours' where id = $1", [q]);
    await db.query("alter table documents enable trigger all");
    expect(await recoverStuckSends(db)).toBe(1);
    expect(await row(q)).toMatchObject({ send_status: "failed", last_error: expect.stringMatching(/It may have reached the contact/) });
  });
});
