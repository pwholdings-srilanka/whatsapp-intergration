import { strToU8, zipSync } from "fflate";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { HttpError } from "../src/lib/errors.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { extractNumbers, importNumbers, parseCsv } from "../src/services/broadcastImport.js";
import { InlineJobs } from "../src/services/jobs.js";
import { runSync } from "../src/services/sync.js";
import type { WaState } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS } from "./helpers.js";

/** The Broadcast page's API: Zoho contacts, numbers from Excel/CSV, WhatsApp checks and broadcasts. */

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let jobs: InlineJobs;
let wa: FakeWa;
let ip = 0;

class FakeWa {
  state: WaState = "connected";
  onWa = new Set(["+94771111111", "+94772222222"]);
  onIncomingText = null;
  onMessageStatus = null;
  lookups = 0;
  async live() {
    return { state: this.state, qr: null, qrExpired: false };
  }
  async lookupMany(_c: string, phones: string[]) {
    if (this.state !== "connected") throw new HttpError(409, "WhatsApp isn't connected.", { reason: "wa_not_connected" });
    this.lookups++;
    return new Map(phones.map((p) => [p, this.onWa.has(p)]));
  }
  async send() {
    return "M1";
  }
  async stop() {}
  async resume() {}
}

type ZContact = { contact_id: string; contact_name: string; company_name?: string; mobile?: string; phone?: string; status?: string; contact_type: string; last_modified_time: string };
let contacts: ZContact[];
const zt = (d: Date) => d.toISOString().replace("Z", "+0000");

function fakeFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json({ access_token: "1000.at", expires_in: 3600 }));
  if (url.pathname === "/books/v3/invoices") return Promise.resolve(Response.json({ code: 0, invoices: [], page_context: { has_more_page: false } }));
  if (url.pathname === "/books/v3/contacts") {
    const type = url.searchParams.get("contact_type");
    const list = contacts
      .filter((c) => c.contact_type === type)
      .sort((a, b) => b.last_modified_time.localeCompare(a.last_modified_time));
    return Promise.resolve(Response.json({ code: 0, contacts: list, page_context: { has_more_page: false } }));
  }
  return Promise.resolve(Response.json({ code: 1002 }, { status: 404 }));
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  resetZohoThrottle();
  jobs = new InlineJobs(db, env, (d, e, orgId) => runSync(d, e, orgId, { client: { minIntervalMs: 0, sleep: async () => {} } }));
  wa = new FakeWa();
  app = createApp({ env, db, jobs, wa: wa as never });
  const old = new Date(Date.now() - 3 * 86400_000);
  contacts = [
    { contact_id: "701", contact_name: "Ceylon Spice", mobile: "077 111 1111", contact_type: "customer", last_modified_time: zt(old) },
    { contact_id: "702", contact_name: "Lanka Hardware", phone: "0112345678", contact_type: "customer", last_modified_time: zt(old) }, // landline
    { contact_id: "703", contact_name: "Old Customer", mobile: "0773333333", status: "inactive", contact_type: "customer", last_modified_time: zt(old) },
    { contact_id: "801", contact_name: "Kandy Packaging", mobile: "+94 77 222 2222", contact_type: "vendor", last_modified_time: zt(old) },
  ];
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  ip++;
  const admin = request.agent(app);
  await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.12.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE });
  const created = await admin.post("/api/admin/companies").send({ name: `Shop ${ip}`, passcodeMode: "auto" });
  const companyId = created.body.company.id as string;
  const { rows } = await db.query<{ id: string }>(
    `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at, zoho_org_name)
       values ($1, 'com', '1000.C', $2, '60001', $3, now(), 'Ceylon Traders') returning id`,
    [companyId, encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"), encryptSecret(env.ENCRYPTION_KEY, "1000.refresh")],
  );
  const orgId = rows[0]!.id;
  const company = request.agent(app);
  await company.post("/api/auth/login").set("X-Forwarded-For", `10.12.${ip}.2`).send({ passcode: created.body.passcode });
  company.set("X-Org-Id", orgId);
  return { companyId, orgId, company };
}

/** A minimal .xlsx: one sheet, shared strings for text, numbers as numbers. */
function xlsx(rows: (string | number)[][]): Buffer {
  const strings: string[] = [];
  const col = (i: number) => String.fromCharCode(65 + i);
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const sheetRows = rows
    .map((r, i) =>
      `<row r="${i + 1}">${r
        .map((v, j) => {
          const ref = `${col(j)}${i + 1}`;
          if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
          strings.push(v);
          return `<c r="${ref}" t="s"><v>${strings.length - 1}</v></c>`;
        })
        .join("")}</row>`,
    )
    .join("");
  const files = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
    "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`,
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
}

// ── reading numbers from files ───────────────────────────────────────────────

describe("numbers from Excel and CSV", () => {
  it("reads the phone and name columns of an .xlsx, as text (no lost leading zeros)", async () => {
    const out = await importNumbers(
      "customers.xlsx",
      xlsx([
        ["Customer Name", "Mobile", "Amount"],
        ["Nimal", "077 111 1111", 1500],
        ["Kumari", 94772222222, 2500],
        ["Ruwan", "0112345678", 100], // landline
        ["Nimal again", "+94771111111", 1],
        ["Sunil", 771234567, 1],
      ]),
      "LK",
    );
    expect(out).toMatchObject({
      rows: 5,
      phoneColumns: ["Mobile"],
      nameColumn: "Customer Name",
      invalid: ["0112345678"],
      invalidCount: 1,
      duplicates: 1,
      truncated: false,
    });
    expect(out.numbers).toEqual([
      { phone: "+94771111111", name: "Nimal" },
      { phone: "+94772222222", name: "Kumari" },
      { phone: "+94771234567", name: "Sunil" },
    ]);
  });

  it("without a header, finds numbers anywhere (several in one cell) and ignores amounts and ids", () => {
    const rows = parseCsv('Nimal,"077 111 1111 / 071 234 5678",1500.00\r\nKumari;x,INV-000123,0772222222\n');
    const out = extractNumbers(rows, "LK");
    expect(out.numbers.map((n) => n.phone)).toEqual(["+94771111111", "+94712345678", "+94772222222"]);
    expect(out).toMatchObject({ phoneColumns: [], nameColumn: null, invalidCount: 0 });
    // Semicolon CSV with a header.
    expect(extractNumbers(parseCsv("Name;Phone\nA;0771111111\n"), "LK").numbers).toEqual([{ phone: "+94771111111", name: "A" }]);
  });

  it("refuses old .xls files, other files, and files without numbers", async () => {
    await expect(importNumbers("old.xls", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]), "LK")).rejects.toMatchObject({ status: 400, message: /Save As/ });
    await expect(importNumbers("a.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 0, 0]), "LK")).rejects.toMatchObject({ status: 400 });
    await expect(importNumbers("a.csv", Buffer.from("name\nNimal\n"), "LK")).rejects.toMatchObject({ status: 400, message: /No mobile numbers/ });
  });
});

// ── the API ──────────────────────────────────────────────────────────────────

describe("Zoho customers and vendors", () => {
  it("loads them when turned on, then keeps them in step with each sync", async () => {
    const { company } = await setup();
    expect((await company.get("/api/app/broadcast/contacts/status")).body).toMatchObject({ enabled: false, counts: { customers: 0 } });
    // Not synced before contacts are turned on.
    expect((await company.post("/api/app/sync").send({})).status).toBe(202);
    await jobs.idle();
    expect((await db.query("select 1 from zoho_contacts")).rows).toHaveLength(0);

    const load = await company.post("/api/app/broadcast/contacts/load").send({});
    expect(load.status).toBe(202);
    await jobs.idle();
    const status = await company.get("/api/app/broadcast/contacts/status");
    expect(status.body).toMatchObject({ enabled: true, counts: { customers: 2, vendors: 1, withNumber: 2 } });
    expect(status.body.syncedAt).toBeTruthy();

    const all = await company.get("/api/app/broadcast/contacts");
    expect(all.body.items.map((c: { name: string; phone: string; phoneStatus: string; type: string }) => [c.name, c.type, c.phone, c.phoneStatus])).toEqual([
      ["Ceylon Spice", "customer", "+94771111111", "ok"],
      ["Kandy Packaging", "vendor", "+94772222222", "ok"],
      ["Lanka Hardware", "customer", "0112345678", "invalid"],
    ]); // the inactive one isn't offered
    expect((await company.get("/api/app/broadcast/contacts?type=vendor")).body.total).toBe(1);
    expect((await company.get("/api/app/broadcast/contacts?q=spice")).body.items[0].name).toBe("Ceylon Spice");

    // A changed contact comes with the next (incremental) sync.
    contacts[0] = { ...contacts[0]!, contact_name: "Ceylon Spice Ltd", last_modified_time: zt(new Date()) };
    await company.post("/api/app/sync").send({});
    await jobs.idle();
    expect((await company.get("/api/app/broadcast/contacts?q=ltd")).body.total).toBe(1);
  });

  it("checks numbers on WhatsApp, remembers the answers, and filters by them", async () => {
    const { company } = await setup();
    await company.post("/api/app/broadcast/contacts/load").send({});
    await jobs.idle();
    const check = await company.post("/api/app/broadcast/check").send({ phones: ["+94771111111", "+94779999999"] });
    expect(check.body.results).toEqual([
      { phone: "+94771111111", onWhatsApp: true },
      { phone: "+94779999999", onWhatsApp: false },
    ]);
    expect((await company.get("/api/app/broadcast/contacts?wa=yes")).body.items.map((c: { name: string }) => c.name)).toEqual(["Ceylon Spice"]);
    expect((await company.get("/api/app/broadcast/contacts?wa=unknown")).body.items.map((c: { name: string }) => c.name)).toEqual(["Kandy Packaging"]);
    // Asked again: answered from memory, even with WhatsApp offline.
    wa.state = "offline";
    expect((await company.post("/api/app/broadcast/check").send({ phones: ["+94771111111"] })).body.results[0].onWhatsApp).toBe(true);
    expect(wa.lookups).toBe(1);
    expect((await company.post("/api/app/broadcast/check").send({ phones: ["+94772222222"] })).status).toBe(409);
    expect((await company.post("/api/app/broadcast/check").send({ phones: ["0771111111"] })).status).toBe(400);
  });
});

describe("broadcasts through the API", () => {
  it("creates one from Zoho contacts (chosen or all), and from Excel numbers", async () => {
    const { company } = await setup();
    await company.post("/api/app/broadcast/contacts/load").send({});
    await jobs.idle();
    const ids = (await company.get("/api/app/broadcast/contacts")).body.items.map((c: { id: string }) => c.id);

    const chosen = await company.post("/api/app/broadcasts").send({ source: "zoho", name: "Offer", body: "Hi {name}", contactIds: ids });
    expect(chosen.status).toBe(201);
    expect(chosen.body).toMatchObject({ recipients: 2, noNumber: 1, broadcast: { status: "sending", source: "zoho", counts: { total: 2, pending: 2 } } });

    const vendors = await company.post("/api/app/broadcasts").send({ source: "zoho", name: "Vendors", body: "Hi", all: { type: "vendor" } });
    expect(vendors.body).toMatchObject({ recipients: 1, broadcast: { counts: { total: 1 } } });

    const file = await company
      .post("/api/app/broadcast/import")
      .send({ name: "list.xlsx", data: xlsx([["Phone"], ["0771111111"], ["0775555555"]]).toString("base64") });
    expect(file.status).toBe(200);
    const excel = await company.post("/api/app/broadcasts").send({ source: "excel", name: "Excel", body: "Hello {name}", recipients: file.body.numbers });
    expect(excel.body).toMatchObject({ recipients: 2 });

    const list = await company.get("/api/app/broadcasts");
    expect(list.body.broadcasts.map((b: { name: string }) => b.name)).toEqual(["Excel", "Vendors", "Offer"]);
    const recips = await company.get(`/api/app/broadcasts/${chosen.body.broadcastId}/recipients`);
    expect(recips.body.items.map((r: { name: string; phone: string }) => [r.name, r.phone])).toEqual([
      ["Ceylon Spice", "+94771111111"],
      ["Kandy Packaging", "+94772222222"],
    ]);

    const paused = await company.post(`/api/app/broadcasts/${chosen.body.broadcastId}/pause`).send({});
    expect(paused.body.broadcast.status).toBe("paused");
    expect((await company.post(`/api/app/broadcasts/${chosen.body.broadcastId}/resume`).send({})).body.broadcast.status).toBe("sending");
    const cancelled = await company.post(`/api/app/broadcasts/${chosen.body.broadcastId}/cancel`).send({});
    expect(cancelled.body.broadcast).toMatchObject({ status: "cancelled", counts: { skipped: 2 } });
  });

  it("checks the request, and keeps each organization's broadcasts to itself", async () => {
    const { company } = await setup();
    const bad = (body: object) => company.post("/api/app/broadcasts").send(body);
    expect((await bad({ source: "excel", name: "X", body: "Hi {amount}", recipients: [{ phone: "0771111111" }] })).status).toBe(400);
    expect((await bad({ source: "zoho", name: "X", body: "Hi" })).status).toBe(400); // neither ids nor all
    expect((await bad({ source: "excel", name: "X", body: "Hi", recipients: [] })).status).toBe(400);
    const big = Array.from({ length: 5001 }, (_, i) => ({ phone: `+9477${String(i).padStart(7, "0")}` }));
    expect((await bad({ source: "excel", name: "X", body: "Hi", recipients: big })).status).toBe(400);

    const ok = await company.post("/api/app/broadcasts").send({ source: "excel", name: "Mine", body: "Hi", recipients: [{ phone: "0771111111" }] });
    const other = await setup();
    expect((await other.company.get(`/api/app/broadcasts/${ok.body.broadcastId}`)).status).toBe(404);
    expect((await other.company.post(`/api/app/broadcasts/${ok.body.broadcastId}/cancel`).send({})).status).toBe(404);
    expect((await other.company.get("/api/app/broadcasts")).body.broadcasts).toEqual([]);
    expect((await request(app).get("/api/app/broadcasts")).status).toBe(401);

    const opts = await company.get("/api/app/broadcast/options");
    expect(opts.body).toMatchObject({ whatsapp: "connected", dailyLimit: 100, sentToday: 0, batchSize: 30, startHour: 8, endHour: 20, maxRecipients: 5000 });
  });
});
