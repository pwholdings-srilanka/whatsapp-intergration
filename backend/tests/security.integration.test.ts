/**
 * Phase 9 security suite: every /api/app and /api/admin endpoint refuses the wrong role and
 * the wrong company, other companies' ids in URLs and bodies leak nothing, saved secrets
 * never come back to the browser, and stored secrets can move to a new encryption key.
 */
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { rotateEncryptionKey } from "../src/db/rotateKey.js";
import { decryptSecret, encryptSecret } from "../src/lib/crypto.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { InlineJobs } from "../src/services/jobs.js";
import type { WaSessions, WaState } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS, addOrg, useOrg } from "./helpers.js";

const env = testEnv();
const CLIENT_SECRET = "zoho-client-secret-9f3k";
const REFRESH_TOKEN = "1000.refresh-token-7x2q";
const PHONE = "+94771234567";
const NO_ID = "00000000-0000-4000-8000-000000000000";

let db: Db;
let app: ReturnType<typeof createApp>;
let ip = 0;

beforeEach(async () => {
  ({ db } = await createTestDb());
  const wa = {
    state: "not_linked" as WaState,
    live: async () => ({ state: "not_linked" as WaState, qr: null, qrExpired: false }),
    connect: async () => {},
    logout: async () => {},
    stop: async () => {},
    resume: async () => {},
  };
  app = createApp({ env, db, jobs: new InlineJobs(db, env), wa: wa as unknown as WaSessions });
  resetZohoThrottle();
  // No real network: any Zoho call gets a PDF back.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname === "/oauth/v2/token"
        ? Response.json({ access_token: "1000.at", expires_in: 3600 })
        : new Response(Buffer.from("%PDF-1.4"), { headers: { "content-type": "application/pdf" } }),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

/** An admin and two signed-in companies; company A has Zoho, an invoice and a template. */
async function world() {
  ip++;
  const admin = request.agent(app);
  const login = await admin
    .post("/api/auth/admin/login")
    .set("X-Forwarded-For", `10.9.${ip}.1`)
    .send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE });
  expect(login.status).toBe(200);

  const company = async (name: string, n: number) => {
    const created = await admin.post("/api/admin/companies").send({ name, passcodeMode: "auto" });
    const agent = request.agent(app);
    const res = await agent.post("/api/auth/login").set("X-Forwarded-For", `10.9.${ip}.${n}`).send({ passcode: created.body.passcode });
    expect(res.status).toBe(200);
    return { id: created.body.company.id as string, agent };
  };
  const a = await company(`Alpha ${ip}`, 2);
  const b = await company(`Beta ${ip}`, 3);

  await db.query(
    `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at)
       values ($1, 'eu', '1000.CLIENT', $2, '60001', $3, now())`,
    [a.id, encryptSecret(env.ENCRYPTION_KEY, CLIENT_SECRET), encryptSecret(env.ENCRYPTION_KEY, REFRESH_TOKEN)],
  );
  await useOrg(db, a.agent, a.id);
  // B has an organization the admin added but hasn't filled in.
  await addOrg(db, env, b.id, { connected: false, zohoOrgId: "60002", columns: { zoho_client_secret_enc: null } });
  await useOrg(db, b.agent, b.id);
  const { rows } = await db.query<{ id: string }>(
    `insert into invoices (org_id, zoho_invoice_id, invoice_number, customer_name, customer_phone, phone_status,
                           total, balance, currency, invoice_date, due_date, zoho_status, send_status)
     values ((select id from zoho_orgs where company_id = $1 order by created_at, id limit 1), '91', 'INV-A1', 'Alpha Customer', $2, 'ok', 5000, 5000, 'LKR', current_date, current_date + 5, 'sent', 'unsent')
     returning id`,
    [a.id, PHONE],
  );
  const template = await a.agent.post("/api/app/templates").send({ name: "Alpha only", body: "Hi {customer_name}" });
  expect(template.status).toBe(201);
  return { admin, a, b, invoiceId: rows[0]!.id, templateId: template.body.template.id as string };
}

type Call = [method: "get" | "post" | "put" | "patch" | "delete", path: string];

/** Every company endpoint (ids point at nothing; access is checked before the id). */
const APP_ENDPOINTS: Call[] = [
  ["get", "/api/app/orgs"],
  ["get", "/api/app/status"],
  ["get", "/api/app/dashboard"],
  ["post", "/api/app/sync"],
  ["get", "/api/app/sync/status"],
  ["get", "/api/app/invoices"],
  ["get", "/api/app/invoices/changes?since=2026-01-01T00:00:00Z"],
  ["get", "/api/app/invoices/send/options"],
  ["post", "/api/app/invoices/send"],
  ["post", "/api/app/invoices/send/undo"],
  ["post", "/api/app/documents/send"],
  ["post", "/api/app/documents/send/undo"],
  ["get", `/api/app/invoices/${NO_ID}`],
  ["get", `/api/app/invoices/${NO_ID}/pdf`],
  ["get", "/api/app/settings/zoho"],
  ["post", "/api/app/settings/zoho/connect"],
  ["post", "/api/app/settings/zoho/disconnect"],
  ["get", "/api/app/settings/zoho/templates"],
  ["put", "/api/app/settings/zoho/template"],
  ["get", "/api/app/settings/zoho/related"],
  ["post", "/api/app/settings/documents/apply-all"],
  ["post", "/api/app/send-files"],
  ["post", `/api/app/send-files/${NO_ID}/parts`],
  ["delete", `/api/app/send-files/${NO_ID}`],
  ["post", "/api/app/settings/zoho/related"],
  ["get", "/api/app/settings/whatsapp"],
  ["post", "/api/app/settings/whatsapp/connect"],
  ["post", "/api/app/settings/whatsapp/logout"],
  ["post", "/api/app/settings/whatsapp/test-message"],
  ["get", "/api/app/templates"],
  ["post", "/api/app/templates"],
  ["put", `/api/app/templates/${NO_ID}`],
  ["delete", `/api/app/templates/${NO_ID}`],
  ["get", "/api/app/settings/sync"],
  ["put", "/api/app/settings/sync"],
];

const ADMIN_ENDPOINTS: Call[] = [
  ["get", "/api/admin/companies"],
  ["post", "/api/admin/companies"],
  ["post", "/api/admin/companies/status"],
  ["get", `/api/admin/companies/${NO_ID}`],
  ["patch", `/api/admin/companies/${NO_ID}`],
  ["post", `/api/admin/companies/${NO_ID}/reset-passcode`],
  ["post", `/api/admin/companies/${NO_ID}/status`],
  ["get", `/api/admin/companies/${NO_ID}/orgs`],
  ["post", `/api/admin/companies/${NO_ID}/orgs`],
  ["put", `/api/admin/companies/${NO_ID}/orgs/${NO_ID}`],
  ["delete", `/api/admin/companies/${NO_ID}/orgs/${NO_ID}`],
  ["post", "/api/admin/change-passcode"],
  ["post", "/api/admin/sign-out-others"],
];

/** Sends JSON for writes (non-JSON writes are refused earlier with 415). */
function call(agent: ReturnType<typeof request.agent> | ReturnType<typeof request>, [method, path]: Call) {
  const req = (agent as ReturnType<typeof request.agent>)[method](path);
  return method === "get" ? req : req.send({});
}

describe("who may call what", () => {
  it("a visitor without a session gets 401 from every endpoint, with no data", async () => {
    for (const c of [...APP_ENDPOINTS, ...ADMIN_ENDPOINTS]) {
      const res = await call(request(app), c);
      expect(res.status, `${c[0]} ${c[1]}`).toBe(401);
      expect(Object.keys(res.body)).toEqual(["error"]);
    }
  });

  it("a company session can't use any admin endpoint, even for its own id", async () => {
    const { a } = await world();
    for (const [m, p] of ADMIN_ENDPOINTS) {
      const res = await call(a.agent, [m, p.replace(NO_ID, a.id)]);
      expect(res.status, `${m} ${p}`).toBe(403);
    }
  });

  it("an admin session can't use the company portal endpoints", async () => {
    const { admin } = await world();
    for (const c of APP_ENDPOINTS) {
      const res = await call(admin, c);
      expect(res.status, `${c[0]} ${c[1]}`).toBe(401);
    }
  });

  it("a forged or tampered session cookie is refused", async () => {
    const { a } = await world();
    const cookie = (await a.agent.get("/api/auth/session?area=company")).headers["set-cookie"] as unknown as string[];
    const token = cookie.find((c) => c.startsWith("wp_company_session="))!.split(";")[0]!.split("=")[1]!;
    const [h, p, s] = token.split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, role: "admin", sub: "admin" })).toString("base64url");
    for (const bad of [`${h}.${forged}.${s}`, `${h}.${p}.${s!.slice(0, -2)}xx`, "garbage"]) {
      expect((await request(app).get("/api/app/status").set("Cookie", `wp_company_session=${bad}`)).status).toBe(401);
      expect((await request(app).get("/api/admin/companies").set("Cookie", `wp_admin_session=${bad}`)).status).toBe(401);
    }
  });

  it("writes must be JSON (CSRF guard)", async () => {
    const { a } = await world();
    const res = await a.agent.post("/api/app/sync").type("form").send("x=1");
    expect(res.status).toBe(415);
  });
});

describe("another company's ids", () => {
  it("company B can't read, download, send or undo company A's invoice", async () => {
    const { a, b, invoiceId } = await world();
    expect((await b.agent.get(`/api/app/invoices/${invoiceId}`)).status).toBe(404);
    expect((await b.agent.get(`/api/app/invoices/${invoiceId}/pdf`)).status).toBe(404);

    const list = await b.agent.get("/api/app/invoices?view=all");
    expect(list.body.total ?? list.body.items?.length ?? 0).toBe(0);
    expect(JSON.stringify(list.body)).not.toContain("INV-A1");

    const send = await b.agent.post("/api/app/invoices/send").send({ invoiceIds: [invoiceId], body: "Hello" });
    expect(send.status).not.toBe(202);
    // Undo with a batch id B doesn't own changes nothing.
    const undo = await b.agent.post("/api/app/invoices/send/undo").send({ batchId: NO_ID });
    expect([200, 404]).toContain(undo.status);

    const { rows } = await db.query<{ send_status: string }>("select send_status from invoices where id = $1", [invoiceId]);
    expect(rows[0]!.send_status).toBe("unsent");
    // A still sees it.
    expect((await a.agent.get(`/api/app/invoices/${invoiceId}`)).status).toBe(200);
  });

  it("company B can't change, delete or send with company A's template", async () => {
    const { a, b, templateId } = await world();
    expect((await b.agent.put(`/api/app/templates/${templateId}`).send({ name: "Hacked", body: "x" })).status).toBe(404);
    expect((await b.agent.delete(`/api/app/templates/${templateId}`).send({})).status).toBe(404);
    const list = await b.agent.get("/api/app/templates");
    expect(JSON.stringify(list.body)).not.toContain("Alpha only");
    const mine = await a.agent.get("/api/app/templates");
    expect(mine.body.templates.map((t: { name: string }) => t.name)).toContain("Alpha only");
  });

  it("malformed ids are a plain 404, never a server error", async () => {
    const { a } = await world();
    for (const path of ["/api/app/invoices/not-a-uuid", "/api/app/invoices/1'%20or%201=1--/pdf"]) {
      expect((await a.agent.get(path)).status).toBe(404);
    }
    expect((await a.agent.put("/api/app/templates/not-a-uuid").send({ name: "x", body: "y" })).status).toBe(404);
    expect((await a.agent.delete("/api/app/templates/not-a-uuid").send({})).status).toBe(404);
  });
});

describe("what reaches the browser", () => {
  it("saved Zoho secrets and full phone numbers never come back", async () => {
    const { admin, a } = await world();
    const bodies = [
      (await a.agent.get("/api/app/status")).body,
      (await a.agent.get("/api/app/settings/zoho")).body,
      (await a.agent.get("/api/app/invoices?view=all")).body,
      (await a.agent.get("/api/app/dashboard")).body,
      (await admin.get(`/api/admin/companies/${a.id}`)).body,
      (await admin.get(`/api/admin/companies/${a.id}/zoho`)).body,
      (await admin.get("/api/admin/companies")).body,
    ];
    const invoice = (await a.agent.get("/api/app/invoices?view=all")).body.items?.[0]?.id as string | undefined;
    if (invoice) bodies.push((await a.agent.get(`/api/app/invoices/${invoice}`)).body);
    const all = JSON.stringify(bodies);
    for (const secret of [CLIENT_SECRET, REFRESH_TOKEN, "_enc", "passcode_lookup", PHONE.slice(1)]) {
      expect(all).not.toContain(secret);
    }
  });

  it("every API response has a request id and security headers", async () => {
    const { a } = await world();
    const res = await a.agent.get("/api/app/status");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    // A request id sent by the client is not echoed back.
    const spoof = await request(app).get("/api/health").set("X-Request-Id", "evil");
    expect(spoof.headers["x-request-id"]).not.toBe("evil");
  });
});

describe("encryption key rotation", () => {
  it("re-encrypts Zoho secrets and WhatsApp keys, and is safe to run twice", async () => {
    const { a } = await world();
    await db.query("insert into wa_auth_keys (company_id, key_type, key_id, value_enc) values ($1, 'creds', 'creds', $2)", [
      a.id,
      encryptSecret(env.ENCRYPTION_KEY, '{"me":"x"}'),
    ]);
    const newKey = Buffer.alloc(32, 9).toString("base64");

    expect(await rotateEncryptionKey(db, env.ENCRYPTION_KEY, newKey)).toEqual({ rotated: 3, alreadyNew: 0 });
    const { rows } = await db.query<{ s: string; r: string }>(
      "select zoho_client_secret_enc as s, zoho_refresh_token_enc as r from zoho_orgs where company_id = $1",
      [a.id],
    );
    expect(decryptSecret(newKey, rows[0]!.s)).toBe(CLIENT_SECRET);
    expect(decryptSecret(newKey, rows[0]!.r)).toBe(REFRESH_TOKEN);
    const keys = await db.query<{ v: string }>("select value_enc as v from wa_auth_keys where company_id = $1", [a.id]);
    expect(decryptSecret(newKey, keys.rows[0]!.v)).toBe('{"me":"x"}');

    expect(await rotateEncryptionKey(db, env.ENCRYPTION_KEY, newKey)).toEqual({ rotated: 0, alreadyNew: 3 });
  });

  it("changes nothing when a value can't be read with either key", async () => {
    const { a } = await world();
    const stranger = encryptSecret(Buffer.alloc(32, 3).toString("base64"), "other");
    await db.query("insert into wa_auth_keys (company_id, key_type, key_id, value_enc) values ($1, 'creds', 'creds', $2)", [a.id, stranger]);
    const before = await db.query("select zoho_refresh_token_enc as r from zoho_orgs where company_id = $1", [a.id]);
    await expect(rotateEncryptionKey(db, env.ENCRYPTION_KEY, Buffer.alloc(32, 9).toString("base64"))).rejects.toThrow();
    const after = await db.query("select zoho_refresh_token_enc as r from zoho_orgs where company_id = $1", [a.id]);
    expect(after.rows).toEqual(before.rows);
  });
});
