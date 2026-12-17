import { PGlite } from "@electric-sql/pglite";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { InlineJobs } from "../src/services/jobs.js";
import type { WaSessions, WaState } from "../src/services/waSessions.js";
import { addOrg, createTestDb, testEnv, TEST_ENV_VARS } from "./helpers.js";

/**
 * Several Zoho Books organizations in one company: each organization's data stays its own, the
 * browser can only name the company's own organizations, and the data from before organizations
 * existed becomes the first one.
 */

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let jobs: InlineJobs;
let ip = 0;
let wa: { state: WaState; live: () => Promise<{ state: WaState; qr: null; qrExpired: boolean }> };

beforeEach(async () => {
  ({ db } = await createTestDb());
  wa = { state: "connected", live: async () => ({ state: wa.state, qr: null, qrExpired: false }) };
  jobs = new InlineJobs(db, env);
  app = createApp({ env, db, jobs, wa: wa as unknown as WaSessions });
  resetZohoThrottle();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function company(name: string) {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.14.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `${name} ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const agent = request.agent(app);
  expect((await agent.post("/api/auth/login").set("X-Forwarded-For", `10.14.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  return { id, agent, admin };
}

async function invoice(orgId: string, zohoId: string, number: string) {
  const { rows } = await db.query<{ id: string }>(
    `insert into invoices (org_id, zoho_invoice_id, invoice_number, customer_name, customer_phone, phone_status, total, balance, zoho_status)
     values ($1, $2, $3, 'Customer', '+94771234567', 'ok', 100, 100, 'sent') returning id`,
    [orgId, zohoId, number],
  );
  return rows[0]!.id;
}

const numbers = (body: { invoices: { number: string }[] }) => body.invoices.map((i) => i.number);

describe("one company, two organizations", () => {
  it("lists them for the chooser and shows the one in use with the switcher's list", async () => {
    const c = await company("Holdings");
    const one = await addOrg(db, env, c.id, { zohoOrgId: "60001", columns: { zoho_org_name: "Holdings Lanka" } });
    const two = await addOrg(db, env, c.id, { zohoOrgId: "60002", connected: false });
    const list = await c.agent.get("/api/app/orgs");
    expect(list.body.orgs).toMatchObject([
      { id: one, name: "Holdings Lanka", connected: true },
      { id: two, name: "Organization 60002", connected: false, configured: true },
    ]);
    expect(JSON.stringify(list.body)).not.toContain("1000.C"); // never the API details

    const st = await c.agent.get("/api/app/status").set("X-Org-Id", two);
    expect(st.status).toBe(200);
    expect(st.body.org).toMatchObject({ id: two, name: "Organization 60002" });
    expect(st.body.orgs).toHaveLength(2);
    expect(st.body.zoho).toMatchObject({ connected: false });
  });

  it("keeps each organization's invoices, history and templates apart", async () => {
    const c = await company("Holdings");
    const one = await addOrg(db, env, c.id, { zohoOrgId: "60001" });
    const two = await addOrg(db, env, c.id, { zohoOrgId: "60002" });
    // The same Zoho invoice id can exist in both organizations.
    const a = await invoice(one, "900", "INV-ONE");
    const b = await invoice(two, "900", "INV-TWO");
    await db.query("insert into message_events (company_id, invoice_id, wa_message_id, status) values ($1, $2, 'W1', 'sent')", [c.id, a]);

    const inOne = c.agent.get("/api/app/invoices?view=all").set("X-Org-Id", one);
    expect(numbers((await inOne).body)).toEqual(["INV-ONE"]);
    expect(numbers((await c.agent.get("/api/app/invoices?view=all").set("X-Org-Id", two)).body)).toEqual(["INV-TWO"]);
    expect((await c.agent.get(`/api/app/invoices/${a}`).set("X-Org-Id", two)).status).toBe(404);
    expect((await c.agent.get(`/api/app/invoices/${a}/pdf`).set("X-Org-Id", two)).status).toBe(404);
    expect((await c.agent.get(`/api/app/invoices/${b}`).set("X-Org-Id", two)).status).toBe(200);
    // A link (PDF, new tab) names the organization in the query instead of the header.
    expect((await c.agent.get(`/api/app/invoices/${b}?org=${two}`)).status).toBe(200);

    const dashOne = (await c.agent.get("/api/app/dashboard").set("X-Org-Id", one)).body;
    const dashTwo = (await c.agent.get("/api/app/dashboard").set("X-Org-Id", two)).body;
    expect(dashOne.sent.current).toBe(1);
    expect(dashTwo.sent.current).toBe(0);
    expect(dashTwo.activity).toEqual([]);

    // Templates: each organization starts with its own, and edits stay in it.
    const t1 = (await c.agent.get("/api/app/templates").set("X-Org-Id", one)).body.templates;
    const t2 = (await c.agent.get("/api/app/templates").set("X-Org-Id", two)).body.templates;
    expect(t1.map((t: { id: string }) => t.id)).not.toContain(t2[0].id);
    const made = await c.agent.post("/api/app/templates").set("X-Org-Id", two).send({ name: "Exports only", body: "Hi {customer_name}" });
    expect(made.status).toBe(201);
    expect((await c.agent.get("/api/app/templates").set("X-Org-Id", one)).body.templates.map((t: { name: string }) => t.name)).not.toContain("Exports only");
    expect((await c.agent.put(`/api/app/templates/${made.body.template.id}`).set("X-Org-Id", one).send({ name: "X", body: "x" })).status).toBe(404);
  });

  it("sends only the organization's own invoices; pacing and the daily limit are the company's", async () => {
    const c = await company("Holdings");
    const one = await addOrg(db, env, c.id, { zohoOrgId: "60001" });
    const two = await addOrg(db, env, c.id, { zohoOrgId: "60002" });
    const a = await invoice(one, "901", "INV-ONE");
    const b = await invoice(two, "902", "INV-TWO");

    const wrong = await c.agent.post("/api/app/invoices/send").set("X-Org-Id", two).send({ invoiceIds: [a], body: "Hi" });
    expect(wrong.body).toMatchObject({ queued: 0, skipped: [{ id: a, reason: "not_found" }] });

    const first = await c.agent.post("/api/app/invoices/send").set("X-Org-Id", one).send({ invoiceIds: [a], body: "Hi" });
    const second = await c.agent.post("/api/app/invoices/send").set("X-Org-Id", two).send({ invoiceIds: [b], body: "Hi" });
    expect(first.body.queued).toBe(1);
    expect(second.body.queued).toBe(1);
    // One WhatsApp account: the second organization's send is planned after the first's.
    expect(new Date(second.body.firstAt).getTime()).toBeGreaterThan(new Date(first.body.firstAt).getTime());
    expect(second.body.remainingToday).toBe(env.WA_DAILY_SEND_LIMIT - 2);
  });

  it("removing an organization deletes only its copy of the data", async () => {
    const c = await company("Holdings");
    const one = await addOrg(db, env, c.id, { zohoOrgId: "60001" });
    const two = await addOrg(db, env, c.id, { zohoOrgId: "60002" });
    await invoice(one, "903", "INV-ONE");
    await invoice(two, "904", "INV-TWO");
    expect((await c.admin.delete(`/api/admin/companies/${c.id}/orgs/${one}`).send({})).status).toBe(200);
    const { rows } = await db.query<{ invoice_number: string }>("select invoice_number from invoices where company_id = $1", [c.id]);
    expect(rows.map((r) => r.invoice_number)).toEqual(["INV-TWO"]);
    expect((await c.agent.get("/api/app/status").set("X-Org-Id", one)).body.reason).toBe("org_required");
  });
});

describe("the browser can only name the company's own organizations", () => {
  it("another company's organization, a made-up id or none at all: choose again", async () => {
    const a = await company("Alpha");
    const b = await company("Beta");
    const aOrg = await addOrg(db, env, a.id);
    const bOrg = await addOrg(db, env, b.id);
    const aInvoice = await invoice(aOrg, "905", "INV-A");

    for (const header of [aOrg, "00000000-0000-4000-8000-000000000000", "not-a-uuid", ""]) {
      const res = await b.agent.get(`/api/app/invoices/${aInvoice}`).set("X-Org-Id", header);
      expect(res.status, header).toBe(409);
      expect(res.body.reason).toBe("org_required");
    }
    expect((await b.agent.get(`/api/app/invoices/${aInvoice}?org=${aOrg}`)).status).toBe(409);
    expect((await b.agent.get(`/api/app/invoices/${aInvoice}`).set("X-Org-Id", bOrg)).status).toBe(404);
    // The organization can't be swapped by writing it into the data either.
    await expect(
      db.query("update invoices set company_id = $2 where id = $1", [aInvoice, b.id]),
    ).resolves.toBeDefined();
    const { rows } = await db.query<{ company_id: string }>("select company_id from invoices where id = $1", [aInvoice]);
    expect(rows[0]!.company_id).toBe(a.id); // company_id always follows the organization
  });

  it("WhatsApp is the company's: it works without choosing an organization", async () => {
    const a = await company("Alpha");
    expect((await a.agent.get("/api/app/settings/whatsapp")).status).toBe(200);
    expect((await a.agent.get("/api/app/orgs")).status).toBe(200);
  });
});

// ── the migration ────────────────────────────────────────────────────────────

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/db/migrations");

describe("migration 0010: existing data becomes the first organization", () => {
  it("moves the Zoho connection, settings and data without losing anything", async () => {
    const pg = new PGlite();
    await pg.exec("create role anon; create role authenticated;");
    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    const before = files.filter((f) => f < "0010");
    for (const f of before) await pg.exec(await readFile(path.join(migrationsDir, f), "utf8"));

    await pg.exec(`
      insert into companies (id, name, passcode_lookup) values
        ('11111111-1111-4111-8111-111111111111', 'With Zoho', 'x1'),
        ('22222222-2222-4222-8222-222222222222', 'Nothing yet', 'x2');
      insert into company_settings (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id,
                                    zoho_refresh_token_enc, zoho_org_name, zoho_connected_at, zoho_template_id,
                                    sync_statuses, doc_settings, default_country)
        values ('11111111-1111-4111-8111-111111111111', 'eu', '1000.C', 'enc-secret', '60001', 'enc-refresh',
                'Lanka Org', now(), '777', '{paid}', '{"estimate":{"enabled":true}}', 'IN'),
               ('22222222-2222-4222-8222-222222222222', null, null, null, null, null, null, null, null,
                default, default, 'LK');
      insert into invoices (id, company_id, zoho_invoice_id, invoice_number, customer_name)
        values ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', '9001', 'INV-1', 'C');
      insert into documents (company_id, doc_type, zoho_id, doc_number, party_type, contact_name)
        values ('11111111-1111-4111-8111-111111111111', 'estimate', '7001', 'QT-1', 'customer', 'C');
      insert into contacts_cache (company_id, zoho_customer_id, phone_raw)
        values ('11111111-1111-4111-8111-111111111111', '5001', '0771234567');
      insert into message_templates (company_id, name, body, is_default)
        values ('11111111-1111-4111-8111-111111111111', 'New invoice', 'Hi', true);
      insert into message_events (company_id, invoice_id, wa_message_id, status)
        values ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', 'W1', 'sent');
    `);
    for (const f of files.filter((x) => x >= "0010")) await pg.exec(await readFile(path.join(migrationsDir, f), "utf8"));

    const orgs = await pg.query<Record<string, unknown>>("select * from zoho_orgs");
    expect(orgs.rows).toHaveLength(1); // the company without Zoho or data gets none
    const o = orgs.rows[0]!;
    expect(o).toMatchObject({
      company_id: "11111111-1111-4111-8111-111111111111",
      zoho_dc: "eu",
      zoho_client_id: "1000.C",
      zoho_client_secret_enc: "enc-secret",
      zoho_refresh_token_enc: "enc-refresh",
      zoho_org_id: "60001",
      zoho_org_name: "Lanka Org",
      zoho_template_id: "777",
      sync_statuses: ["paid"],
      doc_settings: { estimate: { enabled: true } },
      sync_state: "idle",
    });
    for (const t of ["invoices", "documents", "contacts_cache", "message_templates", "message_events"]) {
      const r = await pg.query<{ org_id: string }>(`select org_id from ${t}`);
      expect(r.rows.map((x) => x.org_id), t).toEqual([o.id]);
    }
    // The company keeps its own values.
    const cs = await pg.query<{ default_country: string }>(
      "select default_country from company_settings where company_id = '11111111-1111-4111-8111-111111111111'",
    );
    expect(cs.rows[0]!.default_country).toBe("IN");
    const cols = await pg.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = 'company_settings' and column_name like 'zoho%'",
    );
    expect(cols.rows).toEqual([]); // no Zoho secrets left behind
  });
});

describe("document settings for every organization", () => {
  it("applies this organization's sync choices (automatic sync, invoice statuses, document types) to the company's other organizations only", async () => {
    const c = await company("Holdings");
    const one = await addOrg(db, env, c.id, { zohoOrgId: "60001", connected: false });
    const two = await addOrg(db, env, c.id, { zohoOrgId: "60002", connected: false });
    const three = await addOrg(db, env, c.id, { zohoOrgId: "60003", connected: false });
    const other = await company("Other");
    const theirs = await addOrg(db, env, other.id, { zohoOrgId: "60004", connected: false });
    // Organization three keeps its own sync progress.
    await db.query(`update zoho_orgs set doc_settings = '{"estimate":{"enabled":true,"statuses":["sent"],"lastSyncedAt":"2026-12-01T00:00:00Z"}}' where id = $1`, [three]);

    c.agent.set("X-Org-Id", one);
    const saved = await c.agent
      .put("/api/app/settings/documents")
      .send({ estimate: { enabled: true, statuses: ["sent", "accepted"] }, salesorder: { enabled: true }, vendorpayment: { enabled: false } });
    expect(saved.status).toBe(200);
    const sync = await c.agent.put("/api/app/settings/sync").send({ auto: false, statuses: ["overdue", "partially_paid"], defaultCountry: "LK" });
    expect(sync.status).toBe(200);
    const res = await c.agent.post("/api/app/settings/documents/apply-all").send({});
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(2);

    const types = async (orgId: string) => {
      c.agent.set("X-Org-Id", orgId);
      const t = (await c.agent.get("/api/app/settings/documents")).body.types as { type: string; enabled: boolean; statuses: string[] }[];
      return Object.fromEntries(t.map((x) => [x.type, x.enabled ? x.statuses.join("+") || "on" : "off"]));
    };
    const expected = await types(one);
    expect(expected).toMatchObject({ estimate: "sent+accepted", vendorpayment: "off" });
    expect(await types(two)).toEqual(expected);
    expect(await types(three)).toEqual(expected);
    const { rows } = await db.query<{ doc_settings: { estimate: { lastSyncedAt: string; lastFullSyncedAt: string | null } } }>(
      "select doc_settings from zoho_orgs where id = $1",
      [three],
    );
    expect(rows[0]!.doc_settings.estimate.lastSyncedAt).toBe("2026-12-01T00:00:00Z");
    expect(rows[0]!.doc_settings.estimate.lastFullSyncedAt).toBeNull(); // other statuses: a full sync next time

    // Automatic sync and invoice statuses go along too; a new status list means a full sync next time.
    const syncOf = async (orgId: string) =>
      (await db.query<{ sync_auto: boolean; sync_statuses: string[] }>("select sync_auto, sync_statuses from zoho_orgs where id = $1", [orgId])).rows[0];
    expect(await syncOf(two)).toEqual({ sync_auto: false, sync_statuses: ["overdue", "partially_paid"] });
    expect(await syncOf(three)).toEqual({ sync_auto: false, sync_statuses: ["overdue", "partially_paid"] });

    const untouched = await db.query<{ doc_settings: object; sync_auto: boolean }>("select doc_settings, sync_auto from zoho_orgs where id = $1", [theirs]);
    expect(untouched.rows[0]!.doc_settings).toEqual({});
    expect(untouched.rows[0]!.sync_auto).toBe(true);
  });
});
