import { readFileSync } from "node:fs";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { InlineJobs } from "../src/services/jobs.js";
import type { WaSessions } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS, useOrg } from "./helpers.js";

/** Phase 12: the portal's read side for quotations, orders and payments. */

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let ip = 0;

const fakeWa = {
  onMessageStatus: null,
  async live() {
    return { state: "connected", qr: null, qrExpired: false };
  },
  async stop() {},
  async resume() {},
};

let zcalls: { path: string; query: URLSearchParams }[];
let zohoMode: "ok" | "missing";

function fakeFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json({ access_token: "1000.at", expires_in: 3600 }));
  zcalls.push({ path: url.pathname, query: url.searchParams });
  if (zohoMode === "missing") return Promise.resolve(Response.json({ code: 1002, message: "does not exist" }, { status: 404 }));
  if (url.searchParams.get("accept") === "pdf") return Promise.resolve(new Response(Buffer.from("%PDF-1.4 doc"), { headers: { "content-type": "application/pdf" } }));
  if (url.pathname.startsWith("/books/v3/customerpayments/")) {
    return Promise.resolve(
      Response.json({
        code: 0,
        payment: {
          payment_id: "1",
          invoices: [
            { invoice_number: "INV-000231", invoice_id: "9", date: "2026-11-02", amount_applied: 816250, total: 816250, balance: 0 },
            { invoice_number: "INV-000247", invoice_id: "10", date: "2026-11-20", amount_applied: 300000 },
          ],
        },
      }),
    );
  }
  if (url.pathname.startsWith("/books/v3/vendorpayments/")) {
    return Promise.resolve(Response.json(JSON.parse(readFileSync(new URL("./fixtures/zoho/vendorpayment-record.json", import.meta.url), "utf8"))));
  }
  return Promise.resolve(Response.json({ code: 1002 }, { status: 404 }));
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  app = createApp({ env, db, jobs: new InlineJobs(db, env), wa: fakeWa as unknown as WaSessions });
  zcalls = [];
  zohoMode = "ok";
  resetZohoThrottle();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

type DocIn = { type: string; n: string; party?: string; phone?: string | null; send?: string; removed?: boolean; due?: string | null; date?: string; total?: number };

async function setup(enabled = ["estimate", "customerpayment", "vendorpayment"]) {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.12.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `Portal ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.12.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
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
                              total, doc_date, due_or_expiry_date, zoho_status, payment_mode, send_status, removed_at)
       values ((select id from zoho_orgs where company_id = $1 order by created_at, id limit 1), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'sent', $12, $13, case when $14 then now() end) returning id`,
      [
        id,
        d.type,
        `46${d.n.replace(/\D/g, "")}`,
        d.n,
        vendor ? "vendor" : "customer",
        d.party ?? (vendor ? "Kandy Packaging" : "Ceylon Spice Co."),
        d.phone === undefined ? "+94771234567" : d.phone,
        d.phone === null ? "missing" : "ok",
        d.total ?? 1000,
        d.date ?? "2026-12-10",
        d.due === undefined ? null : d.due,
        d.type.endsWith("payment") ? "Cash" : null,
        d.send ?? "unsent",
        d.removed ?? false,
      ],
    );
    return rows[0]!.id;
  };
  return { id, company, doc };
}

const day = (offset: number) => new Date(Date.now() + offset * 86400e3).toLocaleDateString("en-CA", { timeZone: env.APP_TIMEZONE });

describe("GET /api/app/documents", () => {
  it("lists one type with views, counts, filters, search and sorting, never other types or removed ones", async () => {
    const { company, doc } = await setup();
    await doc({ type: "estimate", n: "QT-1", party: "Alpha", date: "2026-12-01", due: day(3), total: 300 });
    await doc({ type: "estimate", n: "QT-2", party: "Beta", date: "2026-12-05", due: day(20), phone: null, total: 100 });
    await doc({ type: "estimate", n: "QT-3", party: "Gamma", date: "2026-12-03", send: "read", total: 200 });
    await doc({ type: "estimate", n: "QT-4", party: "Delta", removed: true });
    await doc({ type: "customerpayment", n: "PR-1" });

    const all = await company.get("/api/app/documents?docType=estimate&view=all");
    expect(all.status).toBe(200);
    // Newest first by default.
    expect(all.body.documents.map((d: { number: string }) => d.number)).toEqual(["QT-2", "QT-3", "QT-1"]);
    expect(all.body.counts).toMatchObject({ unsent: 2, sent: 1, read: 1, all: 3 });
    expect(all.body.documents[0]).toMatchObject({ docType: "estimate", party: "Beta", partyType: "customer", phone: null, phoneStatus: "missing" });
    expect(all.body.documents[1].phone).toBe("••••4567");
    expect(JSON.stringify(all.body)).not.toContain("+94771234567");

    const unsent = await company.get("/api/app/documents?docType=estimate");
    expect(unsent.body.documents.map((d: { number: string }) => d.number)).toEqual(["QT-2", "QT-1"]);
    const week = await company.get("/api/app/documents?docType=estimate&view=all&dueWeek=1");
    expect(week.body.documents.map((d: { number: string }) => d.number)).toEqual(["QT-1"]);
    const noNumber = await company.get("/api/app/documents?docType=estimate&noNumber=1");
    expect(noNumber.body.documents.map((d: { number: string }) => d.number)).toEqual(["QT-2"]);
    const search = await company.get("/api/app/documents?docType=estimate&view=all&q=gam");
    expect(search.body.documents.map((d: { number: string }) => d.number)).toEqual(["QT-3"]);
    const byAmount = await company.get("/api/app/documents?docType=estimate&view=all&sort=amount&dir=desc");
    expect(byAmount.body.documents.map((d: { total: number }) => d.total)).toEqual([300, 200, 100]);

    expect((await company.get("/api/app/documents?docType=invoice")).status).toBe(400);
    expect((await company.get("/api/app/documents")).status).toBe(400);
    expect((await company.get("/api/app/documents?docType=estimate&sort=balance")).status).toBe(400);
  });

  it("only shows the company's own documents", async () => {
    const one = await setup();
    const two = await setup();
    const theirs = await two.doc({ type: "estimate", n: "QT-9" });
    await one.doc({ type: "estimate", n: "QT-1" });
    const list = await one.company.get("/api/app/documents?docType=estimate&view=all");
    expect(list.body.documents.map((d: { number: string }) => d.number)).toEqual(["QT-1"]);
    expect((await one.company.get(`/api/app/documents/${theirs}`)).status).toBe(404);
    expect((await one.company.get(`/api/app/documents/${theirs}/pdf`)).status).toBe(404);
    expect((await one.company.get(`/api/app/documents/${theirs}/applied`)).status).toBe(404);
    expect((await one.company.get("/api/app/documents/not-a-uuid")).status).toBe(404);
    expect(zcalls).toHaveLength(0);
  });

  it("reports changes since a time", async () => {
    const { company, doc } = await setup();
    const first = await company.get("/api/app/documents?docType=estimate");
    const id = await doc({ type: "estimate", n: "QT-1" });
    await new Promise((r) => setTimeout(r, 10));
    const c = await company.get(`/api/app/documents/changes?docType=estimate&since=${encodeURIComponent(first.body.serverTime)}`);
    expect(c.status).toBe(200);
    expect(c.body.documents.map((d: { id: string }) => d.id)).toContain(id);
    expect((await company.get("/api/app/documents/changes?docType=estimate&since=yesterday")).status).toBe(400);
  });
});

describe("one document", () => {
  it("returns the document with its history and its Zoho Books link", async () => {
    const { id, company, doc } = await setup();
    const q = await doc({ type: "estimate", n: "QT-00031" });
    await db.query("insert into message_events (company_id, document_id, wa_message_id, status) values ($1, $2, 'M1', 'sent'), ($1, $2, 'M1', 'read')", [id, q]);
    const r = await company.get(`/api/app/documents/${q}`);
    expect(r.status).toBe(200);
    expect(r.body.document).toMatchObject({ number: "QT-00031", docType: "estimate" });
    expect(r.body.events.map((e: { status: string }) => e.status).sort()).toEqual(["read", "sent"]);
    expect(r.body.zohoUrl).toBe("https://books.zoho.com/app/60001#/quotes/4600031");
  });

  it("streams the PDF of the right module from Zoho", async () => {
    const { company, doc } = await setup();
    const q = await doc({ type: "estimate", n: "QT-00031" });
    const qr = await company.get(`/api/app/documents/${q}/pdf`);
    expect(qr.status).toBe(200);
    expect(qr.body.toString()).toBe("%PDF-1.4 doc");
    expect(zcalls.map((c) => [c.path, c.query.get("accept")])).toEqual([["/books/v3/estimates/4600031", "pdf"]]);

    // Payments made: the company's Payment Voucher, made from the payment record (not Zoho's PDF).
    zcalls = [];
    const pm = await doc({ type: "vendorpayment", n: "PM-00009" });
    const r = await company.get(`/api/app/documents/${pm}/pdf?download=1`).buffer(true);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(r.headers["content-disposition"]).toBe('attachment; filename="PaymentAdvice-PM-00009.pdf"');
    expect(Buffer.from(r.body).subarray(0, 5).toString()).toBe("%PDF-");
    expect(zcalls.map((c) => [c.path, c.query.get("accept")])).toEqual([["/books/v3/vendorpayments/4600009", null]]);

    zohoMode = "missing";
    const gone = await company.get(`/api/app/documents/${pm}/pdf`);
    expect(gone.status).toBe(404);
    expect(gone.body.error).toBe("This payment no longer exists in Zoho Books.");
  });

  it("payments: lists what the payment was applied to, read from Zoho", async () => {
    const { company, doc } = await setup();
    const pr = await doc({ type: "customerpayment", n: "PR-00045" });
    const r = await company.get(`/api/app/documents/${pr}/applied`);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([
      { number: "INV-000231", date: "2026-11-02", amount: 816250 },
      { number: "INV-000247", date: "2026-11-20", amount: 300000 },
    ]);
    const pm = await doc({ type: "vendorpayment", n: "PM-00009" });
    expect((await company.get(`/api/app/documents/${pm}/applied`)).body.items).toEqual([{ number: "BILL-0012", date: "2026-12-01", amount: 50000 }]);
    // Quotations have nothing applied and don't call Zoho.
    zcalls = [];
    const q = await doc({ type: "estimate", n: "QT-1" });
    expect((await company.get(`/api/app/documents/${q}/applied`)).body.items).toEqual([]);
    expect(zcalls).toHaveLength(0);
  });
});

describe("sidebar and Home", () => {
  it("status lists the types turned on with counts; Home adds them and their activity", async () => {
    const { id, company, doc } = await setup(["estimate", "vendorpayment"]);
    await doc({ type: "estimate", n: "QT-1" });
    await doc({ type: "estimate", n: "QT-2", phone: null });
    const failed = await doc({ type: "estimate", n: "QT-3", send: "failed" });
    await doc({ type: "salesorder", n: "SO-1" }); // type is off: not listed
    await db.query("insert into message_events (company_id, document_id, wa_message_id, status) values ($1, $2, 'M9', 'failed')", [id, failed]);

    const s = await company.get("/api/app/status");
    expect(s.body.documents).toEqual([
      { type: "estimate", label: "Quotation", plural: "Quotations", partyType: "customer", unsent: 2, noNumber: 1, failed: 1 },
      { type: "vendorpayment", label: "Payment made", plural: "Payments made", partyType: "vendor", unsent: 0, noNumber: 0, failed: 0 },
    ]);
    // Invoice counts are unchanged.
    expect(s.body.counts).toEqual({ unsent: 0, sent: 0, failed: 0 });

    const d = await company.get("/api/app/dashboard");
    expect(d.body.documents).toHaveLength(2);
    expect(d.body.activity[0]).toMatchObject({ invoiceId: null, documentId: failed, docType: "estimate", number: "QT-3", customer: "Ceylon Spice Co.", status: "failed" });
  });
});
