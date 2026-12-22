import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { HttpError } from "../src/lib/errors.js";
import { resetZohoThrottle } from "../src/lib/zohoBooks.js";
import { InlineJobs } from "../src/services/jobs.js";
import { SendWorker, applyReceipt, classifySendError, receiptStatus, recoverStuckSends, runLength } from "../src/services/send.js";
import { forgetTypedNumber, typedNumbersHeld } from "../src/services/typedNumbers.js";
import type { WaSessions, WaState } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS, useOrg } from "./helpers.js";

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let jobs: InlineJobs;
let wa: FakeWa;
let ip = 0;

// ── fakes ────────────────────────────────────────────────────────────────────

/** Stands in for the linked WhatsApp device. */
class FakeWa {
  state: WaState = "connected";
  onWhatsApp = new Set(["+94771111111", "+94772222222", "+94773333333", "+94774444444"]);
  sent: { companyId: string; jid: string; content: Record<string, unknown> }[] = [];
  onMessageStatus: ((companyId: string, id: string, status: number) => void) | null = null;
  failSend = false;
  private n = 0;
  async live() {
    return { state: this.state, qr: null, qrExpired: false };
  }
  private ensure() {
    if (this.state !== "connected") throw new HttpError(409, "WhatsApp isn't connected.", { reason: "wa_not_connected" });
  }
  async lookup(_c: string, e164: string) {
    this.ensure();
    return this.onWhatsApp.has(e164) ? `${e164.slice(1)}@s.whatsapp.net` : null;
  }
  async send(companyId: string, jid: string, content: Record<string, unknown>) {
    this.ensure();
    if (this.failSend) throw new Error("socket closed");
    this.sent.push({ companyId, jid, content });
    return `WAMSG${++this.n}`;
  }
  async stop() {}
  async resume() {}
}

type ZCall = { method: string; path: string; query: URLSearchParams };
let zcalls: ZCall[];
let zohoMode: "ok" | "missing" | "auth" | "down";
const PDF = Buffer.from("%PDF-1.4 fake invoice");

function fakeFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json({ access_token: "1000.at", expires_in: 3600 }));
  zcalls.push({ method: init.method ?? "GET", path: url.pathname, query: url.searchParams });
  if (zohoMode === "auth") return Promise.resolve(Response.json({ code: 57, message: "unauthorized" }, { status: 401 }));
  if (zohoMode === "missing") return Promise.resolve(Response.json({ code: 1002, message: "Invoice does not exist." }, { status: 404 }));
  if (zohoMode === "down") return Promise.resolve(Response.json({ code: 1, message: "oops" }, { status: 503 }));
  if (init.method === "PUT") return Promise.resolve(Response.json({ code: 0, message: "Invoice information has been updated." }));
  if (url.searchParams.get("accept") === "pdf") {
    return Promise.resolve(new Response(PDF, { headers: { "content-type": "application/pdf" } }));
  }
  return Promise.resolve(Response.json({ code: 1002 }, { status: 404 }));
}

const sleeps: number[] = [];
function worker(over: Partial<{ rand: () => number; env: typeof env }> = {}) {
  return new SendWorker(db, over.env ?? env, wa as unknown as WaSessions, jobs, {
    zoho: { minIntervalMs: 0, sleep: async () => {} },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    rand: over.rand ?? (() => 0.5),
  });
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  jobs = new InlineJobs(db, env);
  wa = new FakeWa();
  app = createApp({ env, db, jobs, wa: wa as unknown as WaSessions });
  zcalls = [];
  zohoMode = "ok";
  sleeps.length = 0;
  resetZohoThrottle();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

/** A signed-in company with Zoho connected and a set of synced invoices. */
async function setup(name = "Acme") {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.7.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `${name} ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.7.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  await db.query(
    `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at)
       values ($1, 'com', '1000.C', $2, '60001', $3, now())`,
    [id, encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"), encryptSecret(env.ENCRYPTION_KEY, "1000.refresh")],
  );
  await useOrg(db, company, id);
  const inv = async (n: string, phone: string | null, status = "ok", send = "unsent", extra = "") => {
    const { rows } = await db.query<{ id: string }>(
      `insert into invoices (org_id, zoho_invoice_id, invoice_number, customer_name, customer_phone, phone_status,
                             total, balance, currency, invoice_date, due_date, zoho_status, send_status ${extra ? ", removed_at" : ""})
       values ((select id from zoho_orgs where company_id = $1 order by created_at, id limit 1), $2, $3, $4, $5, $6, 1116250, 1116250, 'LKR', '2026-12-01', '2026-12-31', 'sent', $7 ${extra ? ", now()" : ""})
       returning id`,
      [id, `9${n}`, `INV-${n}`, `Customer ${n}`, phone, status, send],
    );
    return rows[0]!.id;
  };
  const ids = {
    a: await inv("001", "+94771111111"),
    b: await inv("002", "+94772222222"),
    c: await inv("003", "+94773333333", "ok", "failed"),
    d: await inv("004", null, "missing"),
    e: await inv("005", null, "invalid"),
    f: await inv("006", "+94774444444", "ok", "read"),
    g: await inv("007", "+94771111111", "ok", "unsent", "removed"),
  };
  return { id, company, admin, ids };
}

const BODY = "Hi {customer_name}, invoice {invoice_number} for {amount} is due on {due_date}. – {company_name}";

async function inv(id: string) {
  const { rows } = await db.query<{ send_status: string; last_error: string | null; last_wa_message_id: string | null; send_at: Date | null; send_batch_id: string | null }>(
    "select send_status, last_error, last_wa_message_id, send_at, send_batch_id from invoices where id = $1",
    [id],
  );
  return rows[0]!;
}
async function events(invoiceId: string) {
  const { rows } = await db.query<{ status: string; error_code: string | null }>(
    "select status, error_code from message_events where invoice_id = $1 order by id",
    [invoiceId],
  );
  return rows.map((r) => (r.error_code ? `${r.status}:${r.error_code}` : r.status));
}

// ── queueing ─────────────────────────────────────────────────────────────────

describe("POST /api/app/invoices/send", () => {
  it("queues only eligible invoices, spaced out after the Undo window, and explains the rest", async () => {
    const { company, ids } = await setup();
    const before = Date.now();
    const res = await company
      .post("/api/app/invoices/send")
      .send({ invoiceIds: Object.values(ids).concat(["00000000-0000-4000-8000-000000000000"]), body: BODY });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ queued: 3, undoSeconds: 8, remainingToday: 197 });
    const reasons = Object.fromEntries(res.body.skipped.map((s: { id: string; reason: string }) => [s.id, s.reason]));
    expect(reasons).toEqual({
      [ids.d]: "no_number",
      [ids.e]: "invalid_number",
      [ids.f]: "already_sent",
      [ids.g]: "removed",
      "00000000-0000-4000-8000-000000000000": "not_found",
    });

    // One job per invoice, the first after 8 s, then 10-20 s apart (rand 0.5 → 15 s here is random; check range).
    expect(jobs.sends).toHaveLength(3);
    const times = jobs.sends.map((s) => s.startAfter.getTime()).sort();
    expect(times[0]! - before).toBeGreaterThanOrEqual(7_000);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(10_000);
      expect(times[i]! - times[i - 1]!).toBeLessThanOrEqual(20_000);
    }
    expect(jobs.sends[0]!.job).toMatchObject({ body: BODY, attempt: 1, zohoTemplateId: null });
    expect((await inv(ids.a)).send_status).toBe("queued");
    expect((await inv(ids.c)).send_status).toBe("queued"); // failed → can be sent again
    expect(await events(ids.a)).toEqual(["queued"]);
  });

  it("never queues the same invoice twice, even with simultaneous clicks", async () => {
    const { company, ids } = await setup();
    const body = { invoiceIds: [ids.a, ids.b], body: BODY };
    const [r1, r2] = await Promise.all([company.post("/api/app/invoices/send").send(body), company.post("/api/app/invoices/send").send(body)]);
    expect(r1.body.queued + r2.body.queued).toBe(2);
    expect(jobs.sends).toHaveLength(2);
    const second = r1.body.queued ? r2.body : r1.body;
    expect(second.skipped.map((s: { reason: string }) => s.reason)).toEqual(["already_queued", "already_queued"]);
  });

  it("resend: true sends invoices already sent; the daily limit caps how many are queued", async () => {
    const { id, company, ids } = await setup();
    const r = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.f], resend: true, body: BODY });
    expect(r.body.queued).toBe(1);

    const small = createApp({ env: testEnv({ WA_DAILY_SEND_LIMIT: "2" }), db, jobs, wa: wa as unknown as WaSessions });
    const agent = request.agent(small);
    await useOrg(db, agent, id);
    const cookie = company.jar.getCookies({ domain: "127.0.0.1", path: "/", secure: false, script: false });
    agent.jar.setCookies(cookie);
    const r2 = await agent.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b, ids.c], body: BODY });
    expect(r2.body.queued).toBe(1); // 1 already queued + 1 = limit of 2
    expect(r2.body.skipped.map((s: { reason: string }) => s.reason)).toEqual(["daily_limit", "daily_limit"]);
    expect(r2.body.remainingToday).toBe(0);
  });

  it("checks WhatsApp, Zoho and the message before queueing; can save the edited text to the template", async () => {
    const { id, company, ids } = await setup();
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: "Hi {amout}" })).status).toBe(400);

    const templates = (await company.get("/api/app/templates")).body.templates as { id: string; body: string }[];
    const r = await company
      .post("/api/app/invoices/send")
      .send({ invoiceIds: [ids.a], body: "Edited {invoice_number}", templateId: templates[0]!.id, saveToTemplate: true, zohoTemplateId: "4000001" });
    expect(r.status).toBe(202);
    expect(jobs.sends[0]!.job.zohoTemplateId).toBe("4000001");
    expect((await company.get("/api/app/templates")).body.templates[0].body).toBe("Edited {invoice_number}");

    wa.state = "not_linked";
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.b], body: BODY })).body.reason).toBe("wa_not_linked");
    wa.state = "offline"; // linked but offline: still queued, the job waits/retries
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.b], body: BODY })).status).toBe(202);

    await db.query("update zoho_orgs set zoho_refresh_token_enc = null where company_id = $1", [id]);
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.c], body: BODY })).body.reason).toBe("zoho_not_connected");
  });

  it("uses the company's default Zoho PDF template unless the send says otherwise", async () => {
    const { id, company, ids } = await setup();
    await db.query("update zoho_orgs set zoho_template_id = '777', zoho_template_name = 'Classic' where company_id = $1", [id]);
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.b], body: BODY, zohoTemplateId: null });
    expect(jobs.sends.map((s) => s.job.zohoTemplateId)).toEqual(["777", null]);
    expect((await company.get("/api/app/invoices/send/options")).body).toMatchObject({
      undoSeconds: 8,
      minGapSeconds: 10,
      maxGapSeconds: 20,
      dailyLimit: 200,
      remainingToday: 198,
      whatsapp: "connected",
      zohoTemplate: { id: "777", name: "Classic" },
    });
  });
});

describe("batch breaks (WA_SEND_BATCH_SIZE in a row, then WA_SEND_BREAK_MINUTES)", () => {
  const MIN = 60_000;

  it("counts the sends in a row back to the last pause of a break", () => {
    const now = 1_000 * MIN;
    expect(runLength([], now, 50 * MIN)).toBe(0);
    expect(runLength([now - MIN, now - 2 * MIN, now - 3 * MIN], now, 50 * MIN)).toBe(3);
    expect(runLength([now - MIN, now - 2 * MIN, now - 90 * MIN, now - 91 * MIN], now, 50 * MIN)).toBe(2); // a break before these two
    expect(runLength([now - 60 * MIN, now - 61 * MIN], now, 50 * MIN)).toBe(0); // the break is happening now
  });

  it("plans a break after every batch, counting what was sent just before", async () => {
    const { id, company, ids } = await setup();
    const small = createApp({ env: testEnv({ WA_SEND_BATCH_SIZE: "2", WA_SEND_BREAK_MINUTES: "60" }), db, jobs, wa: wa as unknown as WaSessions });
    const agent = request.agent(small);
    await useOrg(db, agent, id);
    agent.jar.setCookies(company.jar.getCookies({ domain: "127.0.0.1", path: "/", secure: false, script: false }));
    // One invoice went out a minute ago: the batch of 2 has room for one more.
    await db.query("update invoices set sent_at = now() - interval '1 minute' where id = $1", [ids.f]);
    const res = await agent.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b, ids.c], body: BODY });
    expect(res.status).toBe(202);
    const times = jobs.sends.map((s) => s.startAfter.getTime()).sort((x, y) => x - y);
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(50 * MIN); // the 1st ends the batch; the 2nd waits for the break
    expect(times[1]! - times[0]!).toBeLessThanOrEqual(70 * MIN + 20_000);
    expect(times[2]! - times[1]!).toBeLessThanOrEqual(20_000); // the 3rd is in the new batch
  });

  it("a send that comes due during a break waits for its end, keeping its attempt", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    // Two sends just went out (e.g. from another window): with batches of 2, a break is due.
    await db.query("update invoices set sent_at = now() - interval '2 minutes' where id = $1", [ids.f]);
    await db.query("update invoices set sent_at = now() - interval '1 minute' where id = $1", [ids.b]);
    const w = worker({ env: testEnv({ WA_SEND_BATCH_SIZE: "2", WA_SEND_BREAK_MINUTES: "60" }) });
    const job = jobs.sends[0]!.job;
    expect(await w.process(job)).toBe("deferred");
    expect(wa.sent).toHaveLength(0);
    expect(jobs.sends).toHaveLength(2);
    const next = jobs.sends[1]!;
    expect(next.job).toMatchObject({ attempt: 1 });
    const wait = next.startAfter.getTime() - Date.now();
    expect(wait).toBeGreaterThan(45 * MIN);
    expect(wait).toBeLessThan(70 * MIN);
    const row = await inv(ids.a);
    expect(row.send_status).toBe("queued");
    expect(row.send_at!.getTime()).toBe(next.startAfter.getTime());

    // After the break it goes.
    await db.query("update invoices set sent_at = sent_at - interval '2 hours' where id = any($1::uuid[])", [[ids.f, ids.b]]);
    expect(await w.process(next.job)).toBe("sent");
    expect(wa.sent).toHaveLength(1);
  });

  it("WA_SEND_BATCH_SIZE=0 turns breaks off", async () => {
    const { company, ids } = await setup();
    await db.query("update invoices set sent_at = now() - interval '1 minute' where id = any($1::uuid[])", [[ids.f, ids.b]]);
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    expect(await worker({ env: testEnv({ WA_SEND_BATCH_SIZE: "0" }) }).process(jobs.sends[0]!.job)).toBe("sent");
  });
});

describe("Undo", () => {
  it("puts unstarted invoices back as they were and cancels their jobs", async () => {
    const { company, ids } = await setup();
    const r = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.c], body: BODY });
    const pending = [...jobs.sends];
    const undo = await company.post("/api/app/invoices/send/undo").send({ batchId: r.body.batchId });
    expect(undo.body).toEqual({ restored: 2, alreadySent: 0 });
    expect((await inv(ids.a)).send_status).toBe("unsent");
    expect((await inv(ids.c)).send_status).toBe("failed");
    expect(jobs.sends).toHaveLength(0);
    expect(await events(ids.a)).toEqual([]);

    // A job that was already running when Undo came does nothing.
    expect(await worker().process(pending[0]!.job)).toBe("skipped");
    expect(wa.sent).toHaveLength(0);
  });

  it("another company can't undo or send this company's invoices", async () => {
    const a = await setup("A");
    const b = await setup("B");
    const r = await a.company.post("/api/app/invoices/send").send({ invoiceIds: [a.ids.a], body: BODY });
    expect((await b.company.post("/api/app/invoices/send/undo").send({ batchId: r.body.batchId })).body).toEqual({ restored: 0, alreadySent: 0 });
    expect((await inv(a.ids.a)).send_status).toBe("queued");
    const s = await b.company.post("/api/app/invoices/send").send({ invoiceIds: [a.ids.b], body: BODY });
    expect(s.body.skipped).toEqual([{ id: a.ids.b, number: null, reason: "not_found" }]);
  });
});

// ── the send job ─────────────────────────────────────────────────────────────

describe("wa.send job", () => {
  it("downloads the PDF from Zoho, sends it with the filled-in message, and records it", async () => {
    const { id, company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, zohoTemplateId: "4000001" });
    expect(await worker().process(jobs.sends[0]!.job)).toBe("sent");

    expect(zcalls.map((c) => `${c.method} ${c.path}${c.query.get("accept") ? "?accept=" + c.query.get("accept") : ""}`)).toEqual([
      "PUT /books/v3/invoices/9001/templates/4000001",
      "GET /books/v3/invoices/9001?accept=pdf",
    ]);
    expect(wa.sent).toHaveLength(1);
    expect(wa.sent[0]).toMatchObject({ companyId: id, jid: "94771111111@s.whatsapp.net" });
    expect(wa.sent[0]!.content).toMatchObject({ mimetype: "application/pdf", fileName: "Invoice-INV-001.pdf" });
    expect(Buffer.compare(wa.sent[0]!.content.document as Buffer, PDF)).toBe(0);
    expect(wa.sent[0]!.content.caption).toMatch(/^Hi Customer 001, invoice INV-001 for LKR 1,116,250(\.00)? is due on .*2026\. – Acme/);

    expect(await inv(ids.a)).toMatchObject({ send_status: "sent", last_wa_message_id: "WAMSG1", last_error: null, send_batch_id: null });
    expect(await events(ids.a)).toEqual(["queued", "sent"]);
  });

  it("keeps one company's sends at least the minimum gap apart", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b], body: BODY });
    const w = worker({ rand: () => 0 });
    await Promise.all(jobs.sends.map((s) => w.process(s.job))); // both due at once (e.g. after a restart)
    expect(wa.sent).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(9_000);
  });

  it("a number that isn't on WhatsApp fails at once, with the reason", async () => {
    const { company, ids } = await setup();
    wa.onWhatsApp.delete("+94771111111");
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    expect(await worker().process(jobs.sends[0]!.job)).toBe("failed");
    expect(await inv(ids.a)).toMatchObject({ send_status: "failed", last_error: "This number isn't on WhatsApp." });
    expect(await events(ids.a)).toEqual(["queued", "failed:not_on_whatsapp"]);
    expect(jobs.sends).toHaveLength(1); // no retry queued
  });

  it("WhatsApp offline: retried with back-off, then failed after 3 tries", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    wa.state = "offline";
    const w = worker();
    expect(await w.process(jobs.sends[0]!.job)).toBe("retry");
    const r1 = await inv(ids.a);
    expect(r1.send_status).toBe("queued");
    expect(r1.last_error).toMatch(/isn't connected.*Trying again/);
    expect(jobs.sends[1]!.job.attempt).toBe(2);
    expect(jobs.sends[1]!.startAfter.getTime() - Date.now()).toBeGreaterThan(50_000);

    expect(await w.process(jobs.sends[1]!.job)).toBe("retry");
    expect(jobs.sends[2]!.startAfter.getTime() - Date.now()).toBeGreaterThan(110_000); // doubles
    expect(await w.process(jobs.sends[2]!.job)).toBe("failed");
    expect((await inv(ids.a)).send_status).toBe("failed");
    expect(jobs.sends).toHaveLength(3);
  });

  it("maps Zoho problems: deleted invoice fails, revoked access fails and flags Zoho, Zoho down retries", async () => {
    const { id, company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b, ids.c], body: BODY });
    const w = worker();
    zohoMode = "missing";
    expect(await w.process(jobs.sends[0]!.job)).toBe("failed");
    zohoMode = "down";
    expect(await w.process(jobs.sends[1]!.job)).toBe("retry");
    zohoMode = "auth";
    expect(await w.process(jobs.sends[2]!.job)).toBe("failed");

    const errs = await Promise.all(Object.values(ids).slice(0, 3).map(async (x) => (await inv(x)).last_error));
    expect(errs.sort()).toEqual(
      [
        "Couldn't download the invoice PDF from Zoho Books. Trying again.",
        "This invoice no longer exists in Zoho Books.",
        "Zoho Books rejected the connection. Connect Zoho Books again.",
      ].sort(),
    );
    const { rows } = await db.query<{ zoho_needs_reconnect: boolean }>("select zoho_needs_reconnect from zoho_orgs where company_id = $1", [id]);
    expect(rows[0]!.zoho_needs_reconnect).toBe(true);
    expect(wa.sent).toHaveLength(0);
  });

  it("an unexpected WhatsApp send error is retried", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    wa.failSend = true;
    expect(await worker().process(jobs.sends[0]!.job)).toBe("retry");
    expect(classifySendError(new Error("x"))).toMatchObject({ retry: true, code: "wa_send" });
  });
});

// ── receipts ─────────────────────────────────────────────────────────────────

describe("send to another number (one send only, never saved)", () => {
  it("sends one invoice to the typed number, even when the saved number is missing, and keeps the number nowhere", async () => {
    const { company, ids } = await setup();
    const held = typedNumbersHeld();
    const r = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.d], body: BODY, phone: "077 222 2222" });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ queued: 1, to: "••••2222" });
    // The job only carries a flag: job data is saved in the database.
    expect(jobs.sends[0]!.job).toMatchObject({ typedNumber: true });
    expect(JSON.stringify(jobs.sends)).not.toMatch(/2222222/);
    expect(typedNumbersHeld()).toBe(held + 1);

    expect(await worker().process(jobs.sends[0]!.job)).toBe("sent");
    expect(wa.sent.map((m) => m.jid)).toEqual(["94772222222@s.whatsapp.net"]);
    // Not saved on the invoice, and forgotten once sent.
    const { rows } = await db.query("select customer_phone, phone_status from invoices where id = $1", [ids.d]);
    expect(rows[0]).toEqual({ customer_phone: null, phone_status: "missing" });
    expect(typedNumbersHeld()).toBe(held);
    expect(await inv(ids.d)).toMatchObject({ send_status: "sent" });
  });

  it("uses the typed number instead of the saved one", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, phone: "+94 77 333 3333" });
    expect(await worker().process(jobs.sends[0]!.job)).toBe("sent");
    expect(wa.sent.map((m) => m.jid)).toEqual(["94773333333@s.whatsapp.net"]);
    const { rows } = await db.query("select customer_phone from invoices where id = $1", [ids.a]);
    expect(rows[0]).toEqual({ customer_phone: "+94771111111" });
  });

  it("is only for one invoice, and the number must be a valid mobile number", async () => {
    const { company, ids } = await setup();
    const many = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b], body: BODY, phone: "0772222222" });
    expect(many.status).toBe(400);
    expect(many.body).toMatchObject({ field: "phone" });
    const bad = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, phone: "0112345678" }); // fixed line
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ field: "phone" });
    expect(jobs.sends).toHaveLength(0);
    expect(await inv(ids.a)).toMatchObject({ send_status: "unsent" });
  });

  it("never falls back to the saved number when the typed one was lost (restart), and Undo forgets it", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, phone: "0772222222" });
    const job = jobs.sends[0]!.job;
    forgetTypedNumber(job.companyId, job.batchId, ids.a); // what a restart does
    expect(await worker().process(job)).toBe("failed");
    expect(wa.sent).toHaveLength(0);
    expect(await inv(ids.a)).toMatchObject({ send_status: "failed", last_error: expect.stringMatching(/type the number again/) });
    expect(await events(ids.a)).toEqual(["queued", "failed:typed_number_lost"]);

    const held = typedNumbersHeld();
    const r = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.b], body: BODY, phone: "0773333333" });
    expect(typedNumbersHeld()).toBe(held + 1);
    await company.post("/api/app/invoices/send/undo").send({ batchId: r.body.batchId });
    expect(typedNumbersHeld()).toBe(held);
  });
});

describe("lost or interrupted sends", () => {
  /** The test database, with queries matching `fail` throwing like a full connection pool. */
  function flakyDb(fail: (sql: string) => boolean): Db {
    return {
      ...db,
      query: ((sql: string, params?: unknown[]) => {
        if (fail(sql)) return Promise.reject(new Error("(EMAXCONNSESSION) max clients reached in session mode"));
        return db.query(sql, params);
      }) as Db["query"],
    };
  }
  const flakyWorker = (d: Db) => new SendWorker(d, env, wa as unknown as WaSessions, jobs, { zoho: { minIntervalMs: 0, sleep: async () => {} }, sleep: async () => {}, rand: () => 0.5 });

  it("a database error before sending tries again in a minute instead of losing the send", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    let first = true;
    const w = flakyWorker(flakyDb((sql) => (sql.includes("send_status = 'queued' and send_batch_id") && first ? !(first = false) : false)));
    expect(await w.process(jobs.sends[0]!.job)).toBe("retry");
    expect(wa.sent).toHaveLength(0);
    expect(jobs.sends).toHaveLength(2);
    expect(jobs.sends[1]!.job.attempt).toBe(2);
    expect((await inv(ids.a)).send_status).toBe("queued");
    // the retry goes through
    expect(await worker().process(jobs.sends[1]!.job)).toBe("sent");
    expect(wa.sent).toHaveLength(1);
  });

  it("never sends twice when saving 'sent' fails after the message went out", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    const w = flakyWorker(flakyDb((sql) => sql.includes("set send_status = 'sent'")));
    expect(await w.process(jobs.sends[0]!.job)).toBe("sent");
    expect(wa.sent).toHaveLength(1);
    expect(jobs.sends).toHaveLength(1); // no retry
    expect((await inv(ids.a)).send_status).toBe("sending");
  });

  it("marks sends whose job was lost as failed, so they can be retried", async () => {
    const { company, ids } = await setup();
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b, ids.f], body: BODY, resend: true });
    // a: planned 2 hours ago, never ran. b: stuck "sending" for 40 minutes. f: planned in the future.
    await db.query("update invoices set send_at = now() - interval '2 hours' where id = $1", [ids.a]);
    await db.query("alter table invoices disable trigger invoices_updated_at");
    await db.query("update invoices set send_status = 'sending', updated_at = now() - interval '40 minutes' where id = $1", [ids.b]);
    await db.query("alter table invoices enable trigger invoices_updated_at");

    expect(await recoverStuckSends(db)).toBe(2);
    expect(await inv(ids.a)).toMatchObject({ send_status: "failed", send_batch_id: null, last_error: "Sending was interrupted before it started. Select Retry to send it." });
    expect((await inv(ids.b)).last_error).toMatch(/may have reached the customer/);
    expect((await inv(ids.f)).send_status).toBe("queued");
    expect(await events(ids.a)).toContain("failed:interrupted");
    expect(await recoverStuckSends(db)).toBe(0);

    // Retry works like any failed invoice, and the old job (if it ever ran) does nothing.
    const again = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    expect(again.body.queued).toBe(1);
    expect(await worker().process(jobs.sends[0]!.job)).toBe("skipped");
  });
});

describe("delivery receipts", () => {
  async function sentInvoice() {
    const s = await setup();
    await s.company.post("/api/app/invoices/send").send({ invoiceIds: [s.ids.a], body: BODY });
    const w = worker();
    await w.process(jobs.sends[0]!.job);
    return { ...s, w };
  }

  it("moves sent → delivered → read and never backwards; repeated receipts are ignored", async () => {
    const { id, ids, w } = await sentInvoice();
    expect(receiptStatus(3)).toBe("delivered");
    expect(receiptStatus(5)).toBe("read");
    expect(receiptStatus(1)).toBeNull();

    wa.onMessageStatus!(id, "WAMSG1", 3);
    await vi.waitFor(async () => expect((await inv(ids.a)).send_status).toBe("delivered"));
    await w.onReceipt(id, "WAMSG1", "read");
    await w.onReceipt(id, "WAMSG1", "delivered"); // late, out of order
    await w.onReceipt(id, "WAMSG1", "read"); // duplicate
    await w.onReceipt(id, "WAMSG1", "failed"); // can't override read
    expect((await inv(ids.a)).send_status).toBe("read");
    expect(await events(ids.a)).toEqual(["queued", "sent", "delivered", "read", "failed"]);
  });

  it("failed wins over sent/delivered and records why", async () => {
    const { id, ids } = await sentInvoice();
    expect(await applyReceipt(db, id, "WAMSG1", "failed")).toBe(true);
    expect(await inv(ids.a)).toMatchObject({ send_status: "failed", last_error: "WhatsApp couldn't deliver the message." });
  });

  it("a receipt carrying another company's id never touches this company's invoice", async () => {
    const { ids } = await sentInvoice();
    const other = await setup("Other");
    expect(await applyReceipt(db, other.id, "WAMSG1", "read")).toBe(false);
    expect((await inv(ids.a)).send_status).toBe("sent");
  });
});

// ── reading ──────────────────────────────────────────────────────────────────

describe("GET /api/app/invoices and /changes", () => {
  it("lists by view with counts and masked phones, and returns changes since a time", async () => {
    const { company, ids } = await setup();
    const list = await company.get("/api/app/invoices?view=unsent");
    expect(list.status).toBe(200);
    expect(list.body.counts).toEqual({ unsent: 4, sending: 0, sent: 1, delivered: 0, read: 1, failed: 1, all: 6 });
    expect(list.body.invoices.map((i: { number: string }) => i.number)).toEqual(["INV-001", "INV-002", "INV-004", "INV-005"]);
    expect(list.body.invoices[0]).toMatchObject({ phone: "••••1111", phoneStatus: "ok", total: 1116250, currency: "LKR", dueDate: "2026-12-31" });
    expect(JSON.stringify(list.body)).not.toContain("+94771111111");
    expect((await company.get("/api/app/invoices?view=all&q=inv-00")).body.total).toBe(6);
    expect((await company.get("/api/app/invoices?view=all&q=customer 003")).body.invoices[0].id).toBe(ids.c);

    const t0 = (await company.get(`/api/app/invoices/changes?since=${new Date(Date.now() + 60_000).toISOString()}`)).body;
    expect(t0.invoices).toEqual([]);
    const first = (await company.get("/api/app/invoices/changes?since=2000-01-01T00:00:00Z")).body;
    expect(first.invoices).toHaveLength(7); // everything, including the removed one
    // serverTime is 5 s back (a write still in progress isn't missed), so recent rows may repeat.
    expect(Date.now() - Date.parse(first.serverTime)).toBeGreaterThanOrEqual(4_000);
    await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY });
    const ch = (await company.get(`/api/app/invoices/changes?since=${first.serverTime}`)).body;
    expect(ch.invoices.find((i: { id: string }) => i.id === ids.a)?.sendStatus).toBe("queued");
    expect(Date.parse(ch.serverTime)).not.toBeNaN();
    expect((await company.get("/api/app/invoices/changes?since=yesterday")).status).toBe(400);
  });

  it("another company sees none of these invoices", async () => {
    await setup("A");
    const b = await setup("B");
    const all = (await b.company.get("/api/app/invoices?view=all")).body;
    expect(all.total).toBe(6); // only B's own six
    const { rows } = await db.query<{ n: number }>("select count(distinct company_id)::int as n from invoices");
    expect(rows[0]!.n).toBe(2);
  });
});

// ── extra files sent with a message ───────────────────────────────────────────

describe("extra files (PDF or image from the user's computer)", () => {
  const PART = 3 * 1024 * 1024;
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
  const EXTRA_PDF = Buffer.concat([Buffer.from("%PDF-1.7 price list "), Buffer.alloc(PART + 1000, 1)]); // two parts

  /** Uploads like the browser: start, then 3 MB parts as base64. */
  async function upload(agent: request.Agent, name: string, bytes: Buffer) {
    const start = await agent.post("/api/app/send-files").send({ name, size: bytes.length });
    expect(start.status).toBe(201);
    let file = start.body.file;
    for (let i = 0; i * PART < bytes.length; i++) {
      const part = await agent.post(`/api/app/send-files/${file.id}/parts`).send({ index: i, data: bytes.subarray(i * PART, (i + 1) * PART).toString("base64") });
      expect(part.status).toBe(200);
      file = part.body.file;
    }
    return file as { id: string; name: string; kind: string; size: number; ready: boolean };
  }
  const fileCount = async () => (await db.query<{ n: number }>("select count(*)::int as n from send_files")).rows[0]!.n;

  it("uploads in parts, stores them encrypted, sends them after the PDF to everyone in the send, then deletes them", async () => {
    const { company, ids } = await setup();
    const pdf = await upload(company, "C:\\Users\\me\\Price list.PDF", EXTRA_PDF);
    expect(pdf).toMatchObject({ name: "Price list.pdf", kind: "pdf", size: EXTRA_PDF.length, ready: true });
    const img = await upload(company, "flyer.jpg", JPEG);
    const stored = await db.query<{ data: Buffer }>("select data from send_file_parts order by file_id, idx");
    expect(stored.rows).toHaveLength(3);
    expect(stored.rows.some((r) => Buffer.from(r.data).includes(Buffer.from("%PDF-1.7 price list")))).toBe(false);

    const res = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a, ids.b], body: BODY, fileIds: [pdf.id, img.id] });
    expect(res.status).toBe(202);
    expect(jobs.sends.map((s) => s.job.files)).toEqual([2, 2]);
    // Already used: can't be removed or sent again.
    expect((await company.delete(`/api/app/send-files/${pdf.id}`).send({})).status).toBe(404);
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.c], body: BODY, fileIds: [pdf.id] })).status).toBe(409);

    const w = worker();
    expect(await w.process(jobs.sends[0]!.job)).toBe("sent");
    expect(await fileCount()).toBe(2); // the second invoice still needs them
    expect(await w.process(jobs.sends[1]!.job)).toBe("sent");
    expect(await fileCount()).toBe(0);

    expect(wa.sent).toHaveLength(6);
    const toA = wa.sent.filter((s) => s.jid.startsWith("94771111111"));
    expect(toA.map((s) => s.content.mimetype)).toEqual(["application/pdf", "application/pdf", "image/jpeg"]);
    expect(toA[0]!.content.fileName).toBe("Invoice-INV-001.pdf");
    expect(toA[1]!.content).toMatchObject({ fileName: "Price list.pdf" });
    expect(Buffer.compare(toA[1]!.content.document as Buffer, EXTRA_PDF)).toBe(0);
    expect(Buffer.compare(toA[2]!.content.image as Buffer, JPEG)).toBe(0);
    expect(toA[2]!.content.caption).toBeUndefined();
    expect(await inv(ids.a)).toMatchObject({ send_status: "sent", last_wa_message_id: "WAMSG1" }); // receipts follow the document
  });

  it("refuses files that aren't really PDF, JPEG or PNG, too big, too many, or another organization's", async () => {
    const { company, ids, id } = await setup();
    expect((await company.post("/api/app/send-files").send({ name: "virus.exe", size: 10 })).status).toBe(400);
    expect((await company.post("/api/app/send-files").send({ name: "big.pdf", size: 10 * 1024 * 1024 + 1 })).status).toBe(400);
    // Renamed to .pdf, but the bytes aren't a PDF: refused and removed.
    const start = await company.post("/api/app/send-files").send({ name: "fake.pdf", size: 4 });
    const bad = await company.post(`/api/app/send-files/${start.body.file.id}/parts`).send({ index: 0, data: Buffer.from([0x4d, 0x5a, 0x90, 0x00]).toString("base64") });
    expect(bad.status).toBe(400);
    expect(await fileCount()).toBe(0);
    // A PNG saved as .jpg is sent as what it is.
    const png = await upload(company, "photo.jpg", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
    expect(png).toMatchObject({ kind: "png", name: "photo.png" });

    // Parts must come in order and add up to the size.
    const s2 = await company.post("/api/app/send-files").send({ name: "a.pdf", size: 10 });
    expect((await company.post(`/api/app/send-files/${s2.body.file.id}/parts`).send({ index: 1, data: "AAAA" })).status).toBe(409);
    expect((await company.post(`/api/app/send-files/${s2.body.file.id}/parts`).send({ index: 0, data: Buffer.from("%PDF-1.4 too long").toString("base64") })).status).toBe(400);
    // Not finished: can't be sent.
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, fileIds: [s2.body.file.id] })).status).toBe(409);

    const f = [await upload(company, "1.jpg", JPEG), await upload(company, "2.jpg", JPEG), await upload(company, "3.jpg", JPEG), png];
    expect((await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, fileIds: f.map((x) => x.id) })).status).toBe(400);

    // Another organization of the same company can't use it.
    const { rows } = await db.query<{ id: string }>(
      "insert into zoho_orgs (company_id, zoho_org_id) values ($1, '60002') returning id",
      [id],
    );
    company.set("X-Org-Id", rows[0]!.id);
    expect((await company.delete(`/api/app/send-files/${png.id}`).send({})).status).toBe(404);
  });

  it("Undo deletes the files; an upload never used is removed by its owner or swept after a day", async () => {
    const { company, ids } = await setup();
    const img = await upload(company, "flyer.jpg", JPEG);
    const res = await company.post("/api/app/invoices/send").send({ invoiceIds: [ids.a], body: BODY, fileIds: [img.id] });
    await company.post("/api/app/invoices/send/undo").send({ batchId: res.body.batchId });
    expect(await fileCount()).toBe(0);

    const left = await upload(company, "left.jpg", JPEG);
    expect((await company.delete(`/api/app/send-files/${left.id}`).send({})).status).toBe(200);
    const old = await upload(company, "old.jpg", JPEG);
    await upload(company, "new.jpg", JPEG);
    await db.query("update send_files set created_at = now() - interval '25 hours' where id = $1", [old.id]);
    const { sweepSendFiles } = await import("../src/services/sendFiles.js");
    expect(await sweepSendFiles(db)).toBe(1);
    expect(await fileCount()).toBe(1);
  });

  it("another company can't see, use or remove the files", async () => {
    const a = await setup("Acme");
    const b = await setup("Beta");
    const img = await upload(a.company, "flyer.jpg", JPEG);
    expect((await b.company.post(`/api/app/send-files/${img.id}/parts`).send({ index: 0, data: "AAAA" })).status).toBe(404);
    expect((await b.company.delete(`/api/app/send-files/${img.id}`).send({})).status).toBe(404);
    expect((await b.company.post("/api/app/invoices/send").send({ invoiceIds: [b.ids.a], body: BODY, fileIds: [img.id] })).status).toBe(404);
  });
});
