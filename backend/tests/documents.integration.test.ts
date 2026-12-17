/**
 * Phase 10: quotations, sales orders, purchase orders and payments synced from Zoho.
 * Zoho is faked; list items come from tests/fixtures/zoho (shaped like the API docs).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { ZOHO_SCOPES, grantedScopes } from "../src/lib/zoho.js";
import { parseZohoTime, resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { runSync, type SyncDeps } from "../src/services/sync.js";
import { ADAPTERS } from "../src/zoho/modules/index.js";
import { createTestDb, testEnv, TEST_ENV_VARS, useOrg, orgOf } from "./helpers.js";

const env = testEnv();
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/zoho");
const fixture = (name: string) => JSON.parse(readFileSync(path.join(dir, `${name}.json`), "utf8")) as Record<string, unknown>;
const ALL_SCOPES = ZOHO_SCOPES.split(",");
const OLD_SCOPES = ["ZohoBooks.invoices.READ", "ZohoBooks.contacts.READ", "ZohoBooks.settings.READ", "ZohoBooks.invoices.UPDATE"];

let db: Db;
let app: ReturnType<typeof createApp>;
let ip = 0;
let calls: URL[];
type Item = Record<string, unknown>;
let zoho: {
  lists: Record<string, Item[]>;
  records: Record<string, Item>;
  contacts: Record<string, Item>;
  deny: Set<string>;
  fail: Set<string>;
};

const LIST_KEYS: Record<string, string> = {
  estimates: "estimates",
  salesorders: "salesorders",
  purchaseorders: "purchaseorders",
  customerpayments: "customerpayments",
  vendorpayments: "vendorpayments",
  invoices: "invoices",
};

function fakeFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json({ access_token: "1000.at", expires_in: 3600 }));
  calls.push(url);
  const mod = url.pathname.split("/")[3]!;
  if (zoho.deny.has(mod)) return Promise.resolve(Response.json({ code: 57, message: "You are not authorized to perform this operation" }, { status: 401 }));
  if (zoho.fail.has(mod)) return Promise.resolve(Response.json({ code: 1, message: "boom" }, { status: 500 }));

  const rec = /^\/books\/v3\/(\w+)\/(\d+)$/.exec(url.pathname);
  if (rec) {
    if (rec[1] === "contacts" && zoho.contacts[rec[2]!]) return Promise.resolve(Response.json({ code: 0, contact: zoho.contacts[rec[2]!] }));
    if (rec[1] === "customerpayments" && zoho.records[rec[2]!]) return Promise.resolve(Response.json({ code: 0, payment: zoho.records[rec[2]!] }));
    return Promise.resolve(Response.json({ code: 1002, message: "not found" }, { status: 404 }));
  }
  if (mod === "contacts") {
    const type = url.searchParams.get("contact_type");
    const list = Object.values(zoho.contacts).filter((c) => !type || c.contact_type === type);
    return Promise.resolve(Response.json({ code: 0, contacts: list, page_context: { has_more_page: false } }));
  }
  let list = zoho.lists[mod] ?? [];
  const status = url.searchParams.get("status");
  if (status) list = list.filter((i) => i.status === status);
  const since = url.searchParams.get("last_modified_time");
  if (since) list = list.filter((i) => (parseZohoTime(i.last_modified_time) ?? new Date(0)) > parseZohoTime(since)!);
  return Promise.resolve(Response.json({ code: 0, [LIST_KEYS[mod] ?? mod]: list, page_context: { has_more_page: false } }));
}

const deps: SyncDeps = { client: { minIntervalMs: 0, sleep: async () => {} } };

beforeEach(async () => {
  ({ db } = await createTestDb());
  app = createApp({ env, db, jobs: { enqueueSync: async () => "job-1", enqueueSend: async () => "s", cancelSends: async () => {} } });
  calls = [];
  resetZohoThrottle();
  const items = (name: string) => fixture(name)[name] as Item[];
  zoho = {
    lists: {
      invoices: [
        { invoice_id: "1001", invoice_number: "INV-1001", customer_id: "460000000026049", customer_name: "Ceylon Spice Co.", status: "sent",
          date: "2026-12-01", due_date: "2026-12-31", total: 1000, balance: 1000, currency_code: "LKR", last_modified_time: "2026-12-01T10:00:00+0530" },
      ],
      estimates: items("estimates"),
      salesorders: items("salesorders"),
      purchaseorders: items("purchaseorders"),
      customerpayments: items("customerpayments"),
      vendorpayments: items("vendorpayments"),
    },
    records: { "460000000042001": fixture("customerpayment-record").payment as Item },
    contacts: {
      "460000000026049": { contact_id: "460000000026049", contact_type: "customer", mobile: "0771234567", last_modified_time: "2026-11-01T10:00:00+0530" },
      "460000000026050": { contact_id: "460000000026050", contact_type: "customer", mobile: "0712345678", last_modified_time: "2026-11-01T10:00:00+0530" },
      "460000000026090": { contact_id: "460000000026090", contact_type: "vendor", phone: "0112345678", last_modified_time: "2026-11-01T10:00:00+0530" },
    },
    deny: new Set(),
    fail: new Set(),
  };
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

async function setup({ scopes = ALL_SCOPES as string[] | null } = {}) {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.7.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `Docs ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.7.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  await db.query(
    `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at, zoho_scopes)
       values ($1, 'com', '1000.CLIENT', $2, '60001', $3, now(), $4)`,
    [id, encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"), encryptSecret(env.ENCRYPTION_KEY, "1000.refresh"), scopes],
  );
  await useOrg(db, company, id);
  return { id, company };
}

const ALL_ON = {
  estimate: { enabled: true, statuses: ["sent", "accepted"] },
  salesorder: { enabled: true, statuses: ["open"] },
  purchaseorder: { enabled: true, statuses: ["open", "billed"] },
  customerpayment: { enabled: true },
  vendorpayment: { enabled: true },
};

async function docs(id: string) {
  const { rows } = await db.query<{
    doc_type: string;
    zoho_id: string;
    doc_number: string;
    contact_name: string;
    zoho_contact_id: string | null;
    contact_phone: string | null;
    phone_status: string;
    total: string;
    zoho_status: string | null;
    due_or_expiry_date: string | Date | null;
    send_status: string;
    removed_at: Date | null;
    party_type: string;
    payment_mode: string | null;
    reference_number: string | null;
  }>("select * from documents where company_id = $1 order by doc_type, zoho_id", [id]);
  return Object.fromEntries(rows.map((r) => [r.doc_number, r]));
}
const states = async (id: string) =>
  (await db.query<{ doc_settings: Record<string, Record<string, unknown>> }>("select doc_settings from zoho_orgs where company_id = $1", [id])).rows[0]!
    .doc_settings;

describe("adapters", () => {
  it("map each module's list item to a document row", () => {
    const one = (name: string) => (fixture(name)[name] as Item[])[0]!;
    expect(ADAPTERS.estimate.toRow(one("estimates"))).toMatchObject({
      zohoId: "460000000041001", number: "QT-00031", contactId: "460000000026049", contactName: "Ceylon Spice Co.",
      total: 485000, currency: "LKR", date: "2026-12-12", dueOrExpiry: "2026-12-18", status: "sent", reference: "Spice export Q1",
    });
    expect(ADAPTERS.salesorder.toRow(one("salesorders"))).toMatchObject({ number: "SO-00031", dueOrExpiry: "2026-12-20", total: 1116250.5, status: "open" });
    expect(ADAPTERS.purchaseorder.toRow(one("purchaseorders"))).toMatchObject({
      number: "PO-00007", contactId: "460000000026090", contactName: "Kandy Packaging", dueOrExpiry: "2026-12-22", reference: null,
    });
    // Real customer payment list items carry the customer (the docs' example doesn't show it).
    expect(ADAPTERS.customerpayment.toRow(one("customerpayments"))).toMatchObject({
      number: "PR-00045", contactId: "460000000026050", nameKnown: true, total: 1116250, paymentMode: "Bank Transfer", dueOrExpiry: null,
    });
    expect(ADAPTERS.vendorpayment.toRow(one("vendorpayments"))).toMatchObject({ number: "PM-00009", contactId: "460000000026090", total: 50000, paymentMode: "Cash" });
    expect(ADAPTERS.vendorpayment.partyType).toBe("vendor");
    // Bad ids are skipped.
    expect(ADAPTERS.estimate.toRow({ estimate_id: "../x" })).toBeNull();
  });

  it("reads the granted scopes from Zoho's answer, or falls back to what was asked", () => {
    expect(grantedScopes("ZohoBooks.invoices.READ,ZohoBooks.estimates.READ")).toEqual(["ZohoBooks.invoices.READ", "ZohoBooks.estimates.READ"]);
    expect(grantedScopes(undefined)).toEqual(ALL_SCOPES);
    expect(ZOHO_SCOPES).toContain("ZohoBooks.salesorders.READ");
  });
});

describe("Settings → Sync: documents", () => {
  it("starts with every type off and saves switches and statuses", async () => {
    const { company } = await setup();
    const first = await company.get("/api/app/settings/documents");
    expect(first.status).toBe(200);
    expect(first.body.types.map((t: { type: string; enabled: boolean }) => [t.type, t.enabled])).toEqual([
      ["estimate", false], ["salesorder", false], ["purchaseorder", false], ["customerpayment", false], ["vendorpayment", false],
    ]);
    expect(first.body.types[0].statuses).toEqual(["approved", "sent", "accepted"]);

    const saved = await company.put("/api/app/settings/documents").send({ estimate: { enabled: true, statuses: ["accepted", "bogus"] } });
    expect(saved.status).toBe(200);
    expect(saved.body.types[0]).toMatchObject({ enabled: true, statuses: ["accepted"] });

    expect((await company.put("/api/app/settings/documents").send({ estimate: { enabled: true, statuses: [] } })).status).toBe(400);
    expect((await company.put("/api/app/settings/documents").send({ invoice: { enabled: true } })).status).toBe(400);
  });

  it("shows which types need a reconnect, and another company's settings stay apart", async () => {
    const a = await setup({ scopes: OLD_SCOPES });
    const b = await setup();
    const status = await a.company.get("/api/app/status");
    expect(status.body.zoho.missingDocScopes).toBe(true);
    expect((await b.company.get("/api/app/status")).body.zoho.missingDocScopes).toBe(false);
    const s = await a.company.get("/api/app/settings/documents");
    expect(s.body.types.every((t: { needsReconnect: boolean }) => t.needsReconnect)).toBe(true);

    await a.company.put("/api/app/settings/documents").send({ salesorder: { enabled: true } });
    const bTypes = (await b.company.get("/api/app/settings/documents")).body.types;
    expect(bTypes.find((t: { type: string }) => t.type === "salesorder").enabled).toBe(false);
  });
});

describe("document sync", () => {
  it("syncs every enabled type with phones, and invoices exactly as before", async () => {
    const { id, company } = await setup();
    await company.put("/api/app/settings/documents").send(ALL_ON);
    const counts = await runSync(db, env, await orgOf(db, id), deps);

    expect(counts?.added).toBe(1); // the invoice
    expect(Object.keys(counts!.documents!).sort()).toEqual(["customerpayment", "estimate", "purchaseorder", "salesorder", "vendorpayment"]);
    const d = await docs(id);
    expect(d["QT-00031"]).toMatchObject({ doc_type: "estimate", contact_phone: "+94771234567", phone_status: "ok", send_status: "unsent" });
    expect(new Date(d["QT-00031"]!.due_or_expiry_date!).toISOString().slice(0, 10)).toBe("2026-12-18");
    expect(d["SO-00031"]).toMatchObject({ doc_type: "salesorder", contact_phone: "+94712345678" });
    // A landline can't receive WhatsApp.
    expect(d["PO-00007"]).toMatchObject({ party_type: "vendor", phone_status: "invalid" });
    // The payment's customer came from the list item.
    expect(d["PR-00045"]).toMatchObject({ zoho_contact_id: "460000000026050", contact_name: "Lanka Hardware", contact_phone: "+94712345678", reference_number: "HNB-77821", payment_mode: "Bank Transfer" });
    expect(d["PM-00009"]).toMatchObject({ party_type: "vendor", payment_mode: "Cash" });

    const st = await states(id);
    expect(st.estimate).toMatchObject({ lastError: null, needsReconnect: false });
    expect(st.estimate!.lastFullSyncedAt).toBeTruthy();
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from invoices where company_id = $1", [id]);
    expect(rows[0]!.n).toBe(1);
  });

  it("doesn't call Zoho for a type whose scope is missing, and still syncs invoices", async () => {
    const { id, company } = await setup({ scopes: OLD_SCOPES });
    await company.put("/api/app/settings/documents").send({ estimate: { enabled: true } });
    const counts = await runSync(db, env, await orgOf(db, id), deps);
    expect(counts?.added).toBe(1);
    expect(calls.some((u) => u.pathname.includes("estimates"))).toBe(false);
    expect(await states(id)).toMatchObject({ estimate: { needsReconnect: true } });
    expect((await states(id)).estimate!.lastError).toMatch(/Reconnect Zoho Books/);
    const { rows } = await db.query("select 1 from zoho_orgs where company_id = $1 and not zoho_needs_reconnect", [id]);
    expect(rows).toHaveLength(1); // the company's Zoho connection itself is fine
  });

  it("a refused or failing module doesn't stop the others", async () => {
    const { id, company } = await setup();
    await company.put("/api/app/settings/documents").send(ALL_ON);
    zoho.deny.add("estimates");
    zoho.fail.add("salesorders");
    await runSync(db, env, await orgOf(db, id), deps);
    const st = await states(id);
    expect(st.estimate).toMatchObject({ needsReconnect: true });
    expect(st.salesorder!.lastError).toMatch(/couldn't return your sales orders/);
    expect(st.purchaseorder).toMatchObject({ lastError: null });
    const d = await docs(id);
    expect(Object.keys(d).sort()).toEqual(["PM-00009", "PO-00007", "PR-00045"]);
    const { rows } = await db.query<{ zoho_needs_reconnect: boolean; last_sync_error: string | null }>(
      "select zoho_needs_reconnect, last_sync_error from zoho_orgs where company_id = $1",
      [id],
    );
    expect(rows[0]).toEqual({ zoho_needs_reconnect: false, last_sync_error: null });
  });

  it("the next run is incremental from the last sync minus 10 minutes, per type", async () => {
    const { id, company } = await setup();
    await company.put("/api/app/settings/documents").send({ estimate: ALL_ON.estimate });
    await runSync(db, env, await orgOf(db, id), deps);
    const last = new Date((await states(id)).estimate!.lastSyncedAt as string);
    calls = [];
    await runSync(db, env, await orgOf(db, id), deps);
    const est = calls.filter((u) => u.pathname === "/books/v3/estimates");
    expect(est).toHaveLength(1);
    expect(est[0]!.searchParams.get("status")).toBeNull();
    expect(parseZohoTime(est[0]!.searchParams.get("last_modified_time"))!.getTime()).toBe(Math.floor((last.getTime() - 10 * 60_000) / 1000) * 1000); // Zoho takes whole seconds
  });

  it("never changes the send status; voids are hidden; other statuses only update what's here", async () => {
    const { id, company } = await setup();
    await company.put("/api/app/settings/documents").send({ estimate: ALL_ON.estimate, purchaseorder: ALL_ON.purchaseorder });
    await runSync(db, env, await orgOf(db, id), deps);
    await db.query("update documents set send_status = 'delivered' where company_id = $1 and doc_number = 'QT-00031'", [id]);

    const now = new Date(Date.now() + 60_000).toISOString().slice(0, 19) + "+0000";
    zoho.lists.estimates = [{ ...zoho.lists.estimates![0]!, status: "declined", total: 1, last_modified_time: now }];
    zoho.lists.purchaseorders = [{ ...zoho.lists.purchaseorders![0]!, status: "cancelled", last_modified_time: now }];
    await runSync(db, env, await orgOf(db, id), deps);
    const d = await docs(id);
    expect(d["QT-00031"]).toMatchObject({ send_status: "delivered", zoho_status: "declined", total: "1.00", removed_at: null });
    expect(d["PO-00007"]!.removed_at).not.toBeNull();
  });

  it("a full sync hides documents deleted in Zoho", async () => {
    const { id, company } = await setup();
    await company.put("/api/app/settings/documents").send({ salesorder: ALL_ON.salesorder });
    await runSync(db, env, await orgOf(db, id), deps);
    zoho.lists.salesorders = [];
    await db.query(
      `update zoho_orgs set doc_settings = jsonb_set(doc_settings, '{salesorder,lastFullSyncedAt}', '"2020-01-01T00:00:00Z"')
        where company_id = $1`,
      [id],
    );
    await runSync(db, env, await orgOf(db, id), deps);
    expect((await docs(id))["SO-00031"]!.removed_at).not.toBeNull();
  });

  it("payments: later runs ask only for changed ones and never read a record", async () => {
    const { id, company } = await setup();
    await company.put("/api/app/settings/documents").send({ customerpayment: { enabled: true } });
    await runSync(db, env, await orgOf(db, id), deps);
    calls = [];
    await runSync(db, env, await orgOf(db, id), deps);
    const lists = calls.filter((u) => u.pathname === "/books/v3/customerpayments");
    expect(lists).toHaveLength(1);
    expect(lists[0]!.searchParams.get("last_modified_time")).toBeTruthy();
    expect(calls.some((u) => /customerpayments\/\d+$/.test(u.pathname))).toBe(false);
  });

  it("types that are off aren't requested at all", async () => {
    const { id } = await setup();
    await runSync(db, env, await orgOf(db, id), deps);
    expect(calls.map((u) => u.pathname.split("/")[3])).toEqual(expect.not.arrayContaining(["estimates", "salesorders", "purchaseorders", "customerpayments", "vendorpayments"]));
  });
});
