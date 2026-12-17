import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { InlineJobs } from "../src/services/jobs.js";
import type { WaSessions, WaState } from "../src/services/waSessions.js";
import { addOrg, createTestDb, testEnv, TEST_ENV_VARS } from "./helpers.js";

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let wa: { state: WaState; live: () => Promise<{ state: WaState; qr: null; qrExpired: boolean }> };
let ip = 0;
let zohoMode: "ok" | "missing" | "auth";
let zpaths: string[];
const PDF = Buffer.from("%PDF-1.4 fake invoice");

function fakeFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json({ access_token: "1000.at", expires_in: 3600 }));
  zpaths.push(`${url.pathname}?${url.searchParams}`);
  if (zohoMode === "auth") return Promise.resolve(Response.json({ code: 57, message: "unauthorized" }, { status: 401 }));
  if (zohoMode === "missing") return Promise.resolve(Response.json({ code: 1002, message: "Invoice does not exist." }, { status: 404 }));
  return Promise.resolve(new Response(PDF, { headers: { "content-type": "application/pdf" } }));
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  wa = { state: "not_linked", live: async () => ({ state: wa.state, qr: null, qrExpired: false }) };
  app = createApp({ env, db, jobs: new InlineJobs(db, env), wa: wa as unknown as WaSessions });
  zohoMode = "ok";
  zpaths = [];
  resetZohoThrottle();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

/** "Today" in the portal's time zone, plus n days. */
const TODAY = `(now() at time zone '${env.APP_TIMEZONE}')::date`;

async function setup(name = "Acme", { zoho = true } = {}) {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.8.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `${name} ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.8.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  // Without Zoho: an organization the admin hasn't set up yet (its invoices still need an owner).
  const orgId = zoho
    ? await addOrg(db, env, id, { dc: "eu" })
    : await addOrg(db, env, id, { connected: false, columns: { zoho_dc: null, zoho_org_id: null } });
  company.set("X-Org-Id", orgId);
  /** due: days from today; balance 0 = paid. */
  const inv = async (n: string, o: { due: number; send?: string; phone?: "ok" | "missing"; balance?: number; customer?: string; removed?: boolean }) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into invoices (org_id, zoho_invoice_id, invoice_number, customer_name, customer_phone, phone_status,
                             total, balance, currency, invoice_date, due_date, zoho_status, send_status, sent_at, removed_at)
       values ((select id from zoho_orgs where company_id = $1 order by created_at, id limit 1), $2, $3, $4, $5, $6, 5000, $7, 'LKR', ${TODAY} - 30, ${TODAY} + $8::int, 'sent', $9,
               case when $9 in ('sent', 'delivered', 'read') then now() end, case when $10 then now() end)
       returning id`,
      [
        id,
        `9${n}`,
        `INV-${n}`,
        o.customer ?? `Customer ${n}`,
        o.phone === "missing" ? null : "+94771234567",
        o.phone ?? "ok",
        o.balance ?? 5000,
        o.due,
        o.send ?? "unsent",
        o.removed ?? false,
      ],
    );
    return rows[0]!.id;
  };
  const ids = {
    overdue: await inv("001", { due: -5, customer: "Zeta Stores", balance: 9000 }),
    today: await inv("002", { due: 0, customer: "alpha mart", balance: 100 }),
    soon: await inv("003", { due: 6, phone: "missing" }),
    later: await inv("004", { due: 20 }),
    paidLate: await inv("005", { due: -3, balance: 0 }),
    delivered: await inv("006", { due: 1, send: "delivered" }),
    read: await inv("007", { due: 1, send: "read" }),
    failed: await inv("008", { due: 2, send: "failed" }),
    queued: await inv("009", { due: 2, send: "queued" }),
    gone: await inv("010", { due: -1, removed: true }),
  };
  return { id, orgId, company, ids };
}

async function event(companyId: string, invoiceId: string | null, msg: string, status: string, daysAgo = 0, error: string | null = null) {
  await db.query(
    `insert into message_events (company_id, invoice_id, wa_message_id, status, error_text, created_at)
     values ($1, $2, $3, $4, $5, now() - make_interval(days => $6::int))`,
    [companyId, invoiceId, msg, status, error, daysAgo],
  );
}

const numbers = (body: { invoices: { number: string }[] }) => body.invoices.map((i) => i.number);

describe("invoice list: views, filters, sorting", () => {
  it("counts every view and hides removed invoices", async () => {
    const { company } = await setup();
    const res = await company.get("/api/app/invoices?view=all");
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ unsent: 5, sending: 1, sent: 2, delivered: 1, read: 1, failed: 1, all: 9 });
    expect(numbers(res.body)).not.toContain("INV-010");
    expect(numbers((await company.get("/api/app/invoices?view=delivered")).body)).toEqual(["INV-006"]);
    expect(numbers((await company.get("/api/app/invoices?view=read")).body)).toEqual(["INV-007"]);
    expect(numbers((await company.get("/api/app/invoices?view=sent")).body).sort()).toEqual(["INV-006", "INV-007"]);
    // Phones never leave unmasked.
    expect(JSON.stringify(res.body)).not.toContain("771234567");
  });

  it("filters overdue, due this week, due soon, no number and a due-date range", async () => {
    const { company } = await setup();
    const get = async (qs: string) => numbers((await company.get(`/api/app/invoices?view=unsent&${qs}`)).body).sort();
    expect(await get("overdue=1")).toEqual(["INV-001"]); // paid INV-005 is not overdue
    expect(await get("dueWeek=1")).toEqual(["INV-002", "INV-003"]);
    expect(await get("dueSoon=1")).toEqual(["INV-001", "INV-002", "INV-003"]);
    expect(await get("noNumber=1")).toEqual(["INV-003"]);
    expect(await get("overdue=1&noNumber=1")).toEqual([]);
    const from = (await db.query<{ d: string }>(`select to_char(${TODAY} + 1, 'YYYY-MM-DD') as d`)).rows[0]!.d;
    const to = (await db.query<{ d: string }>(`select to_char(${TODAY} + 30, 'YYYY-MM-DD') as d`)).rows[0]!.d;
    expect(await get(`dueFrom=${from}&dueTo=${to}`)).toEqual(["INV-003", "INV-004"]);
    expect(await get("q=alpha")).toEqual(["INV-002"]);
    expect(await get("q=%25")).toEqual([]); // a literal %, not a wildcard
  });

  it("sorts by the chosen column in either direction", async () => {
    const { company } = await setup();
    const due = await company.get("/api/app/invoices?view=unsent");
    expect(numbers(due.body)).toEqual(["INV-001", "INV-005", "INV-002", "INV-003", "INV-004"]);
    expect(due.body.sort).toBe("due");
    const bal = await company.get("/api/app/invoices?view=unsent&sort=balance&dir=desc");
    expect(numbers(bal.body)[0]).toBe("INV-001");
    expect(numbers(bal.body).at(-1)).toBe("INV-005");
    const cust = await company.get("/api/app/invoices?view=unsent&sort=customer");
    expect(numbers(cust.body)[0]).toBe("INV-002"); // "alpha mart", case-insensitive
    expect(numbers(cust.body).at(-1)).toBe("INV-001");
  });

  it("rejects unknown views, sorts and dates", async () => {
    const { company } = await setup();
    for (const qs of ["view=paid", "sort=secret", "dir=up", "dueFrom=yesterday", "overdue=maybe", "pageSize=500"]) {
      expect((await company.get(`/api/app/invoices?${qs}`)).status, qs).toBe(400);
    }
  });

  it("adds Unsent / Sent / Failed counts to the header status", async () => {
    const { company } = await setup();
    const res = await company.get("/api/app/status");
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ unsent: 5, sent: 2, failed: 1 });
  });
});

describe("one invoice", () => {
  it("returns the invoice, its history (newest first) and the Zoho Books link", async () => {
    const { id, company, ids } = await setup();
    await event(id, ids.failed, "queued:x", "queued", 2);
    await event(id, ids.failed, "WAM1", "sent", 1);
    await event(id, ids.failed, "WAM1", "failed", 0, "Number isn't on WhatsApp.");
    const res = await company.get(`/api/app/invoices/${ids.failed}`);
    expect(res.status).toBe(200);
    expect(res.body.invoice.number).toBe("INV-008");
    expect(res.body.invoice.phone).toBe("••••4567");
    expect(res.body.events.map((e: { status: string }) => e.status)).toEqual(["failed", "sent", "queued"]);
    expect(res.body.events[0].error).toBe("Number isn't on WhatsApp.");
    expect(res.body.zohoUrl).toBe("https://books.zoho.eu/app/60001#/invoices/9008");
  });

  it("has no Zoho link when Zoho isn't connected", async () => {
    const { company, ids } = await setup("NoZoho", { zoho: false });
    expect((await company.get(`/api/app/invoices/${ids.today}`)).body.zohoUrl).toBeNull();
  });

  it("never shows another company's invoice, and 404s bad ids", async () => {
    const a = await setup("A");
    const b = await setup("B");
    await event(a.id, a.ids.read, "WAM9", "read");
    expect((await b.company.get(`/api/app/invoices/${a.ids.read}`)).status).toBe(404);
    expect((await b.company.get(`/api/app/invoices/${a.ids.read}/pdf`)).status).toBe(404);
    expect((await b.company.get("/api/app/invoices/not-a-uuid")).status).toBe(404);
    expect(zpaths).toEqual([]);
  });

  it("requires a signed-in company", async () => {
    const { ids } = await setup();
    expect((await request(app).get(`/api/app/invoices/${ids.today}`)).status).toBe(401);
    expect((await request(app).get(`/api/app/invoices/${ids.today}/pdf`)).status).toBe(401);
    expect((await request(app).get("/api/app/dashboard")).status).toBe(401);
  });
});

describe("invoice PDF", () => {
  it("streams the PDF from Zoho without storing it", async () => {
    const { company, ids } = await setup();
    const res = await company.get(`/api/app/invoices/${ids.today}/pdf`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe('inline; filename="Invoice-INV-002.pdf"');
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect((res.body as Buffer).equals(PDF)).toBe(true);
    expect(zpaths).toEqual(["/books/v3/invoices/9002?organization_id=60001&accept=pdf"]);
    const dl = await company.get(`/api/app/invoices/${ids.today}/pdf?download=1`);
    expect(dl.headers["content-disposition"]).toMatch(/^attachment;/);
  });

  it("explains when Zoho can't give the PDF", async () => {
    const { company, ids } = await setup();
    zohoMode = "missing";
    const missing = await company.get(`/api/app/invoices/${ids.today}/pdf`);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatch(/no longer exists in Zoho Books/);
    zohoMode = "auth";
    const auth = await company.get(`/api/app/invoices/${ids.today}/pdf`);
    expect(auth.status).toBe(409);
    expect(auth.body.error).toMatch(/Connect Zoho Books again/);
    expect(JSON.stringify(auth.body)).not.toMatch(/1000\.at|1000\.refresh/);
  });

  it("asks to connect Zoho when it isn't", async () => {
    const { company, ids } = await setup("NoZoho", { zoho: false });
    expect((await company.get(`/api/app/invoices/${ids.today}/pdf`)).status).toBe(409);
  });
});

describe("Home dashboard", () => {
  it("shows the setup steps until Zoho, WhatsApp and the first sync are done", async () => {
    const { id, company } = await setup();
    let res = await company.get("/api/app/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.setup).toEqual({ zohoConnected: true, whatsappLinked: false, synced: false, done: false });
    wa.state = "connected";
    await db.query("update zoho_orgs set zoho_last_synced_at = now() where company_id = $1", [id]);
    res = await company.get("/api/app/dashboard");
    expect(res.body.setup.done).toBe(true);
  });

  it("compares this week with last week and lists what's waiting", async () => {
    const { id, company, ids } = await setup();
    // This week: 3 sent, 2 reached (1 delivered, 1 read), 1 failed. Last week: 1 sent, delivered.
    await event(id, ids.delivered, "W1", "sent", 1);
    await event(id, ids.delivered, "W1", "delivered", 1);
    await event(id, ids.read, "W2", "sent", 2);
    await event(id, ids.read, "W2", "delivered", 2);
    await event(id, ids.read, "W2", "read", 2);
    await event(id, ids.failed, "W3", "sent", 0);
    await event(id, ids.failed, "W3", "failed", 0, "Number isn't on WhatsApp.");
    await event(id, ids.later, "W0", "sent", 9);
    await event(id, ids.later, "W0", "delivered", 9);
    await event(id, ids.queued, "queued:q", "queued", 0);

    const { body } = await company.get("/api/app/dashboard");
    expect(body.unsent).toBe(5);
    expect(body.unsentOverdue).toBe(1);
    expect(body.unsentDueWeek).toBe(2);
    expect(body.noNumber).toBe(1);
    expect(body.sent).toEqual({ current: 3, previous: 1 });
    expect(body.deliveredRate.current).toBeCloseTo(2 / 3);
    expect(body.deliveredRate.previous).toBe(1);
    expect(body.failed).toEqual({ current: 1, previous: 0 });

    expect(body.days).toHaveLength(7);
    const total = body.days.reduce((s: number, d: { sent: number }) => s + d.sent, 0);
    expect(total).toBe(3);
    expect(body.days.at(-1).failed).toBe(1);

    // Waiting: unsent with a number, soonest due first (no-number INV-003 left out).
    expect(body.waiting.map((i: { number: string }) => i.number)).toEqual(["INV-001", "INV-005", "INV-002", "INV-004"]);
    // Activity: newest first, queued events left out.
    expect(body.activity[0]).toMatchObject({ status: "failed", number: "INV-008", error: "Number isn't on WhatsApp." });
    expect(body.activity.some((a: { status: string }) => a.status === "queued")).toBe(false);
  });

  it("has no delivery rate before anything was sent, and keeps companies apart", async () => {
    const a = await setup("A");
    const b = await setup("B");
    await event(a.id, a.ids.read, "WA1", "sent", 1);
    const { body } = await b.company.get("/api/app/dashboard");
    expect(body.sent).toEqual({ current: 0, previous: 0 });
    expect(body.deliveredRate).toEqual({ current: null, previous: null });
    expect(body.activity).toEqual([]);
  });
});
