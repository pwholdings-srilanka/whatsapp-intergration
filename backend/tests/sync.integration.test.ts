import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { normalizePhone } from "../src/lib/phone.js";
import { forgetAccessToken } from "../src/lib/zoho.js";
import { parseZohoTime, pickPhone, resetZohoThrottle, zohoTimeParam } from "../src/lib/zohoBooks.js";
import { syncCron } from "../src/services/jobs.js";
import { enqueueScheduledSyncs, getSyncStatus, requestSync, runSync, zohoStatusesFor, type JobQueue, type SyncDeps } from "../src/services/sync.js";
import { createTestDb, testEnv, TEST_ENV_VARS, useOrg, orgOf, addOrg } from "./helpers.js";

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let ip = 0;

// ── a fake Zoho Books ────────────────────────────────────────────────────────

const zt = (d: Date) => d.toISOString().slice(0, 19) + "+0000";
const ago = (min: number) => new Date(Date.now() - min * 60_000);

type ZInvoice = {
  invoice_id: string;
  invoice_number: string;
  customer_id: string;
  customer_name: string;
  status: string;
  date: string;
  due_date: string;
  total: number;
  balance: number;
  currency_code: string;
  last_modified_time: string;
};
type ZContact = {
  contact_id: string;
  mobile?: string;
  phone?: string;
  last_modified_time: string;
  contact_persons?: { is_primary_contact: boolean; mobile?: string }[];
};

let zoho: { invoices: ZInvoice[]; contacts: Record<string, ZContact>; reject: { status: number; code: number }[]; token: Record<string, unknown> };
let calls: URL[];
const sleeps: number[] = [];

function inv(id: string, customer: string, status: string, over: Partial<ZInvoice> = {}): ZInvoice {
  return {
    invoice_id: id,
    invoice_number: `INV-${id}`,
    customer_id: customer,
    customer_name: `Customer ${customer}`,
    status,
    date: "2026-12-01",
    due_date: "2026-12-31",
    total: 1000,
    balance: 1000,
    currency_code: "LKR",
    last_modified_time: zt(ago(120)),
    ...over,
  };
}

function fakeFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/oauth/v2/token") return Promise.resolve(Response.json(zoho.token));
  calls.push(url);
  const rej = zoho.reject.shift();
  if (rej) return Promise.resolve(Response.json({ code: rej.code, message: "limit" }, { status: rej.status }));

  const page = Number(url.searchParams.get("page") ?? 1);
  const per = Number(url.searchParams.get("per_page") ?? 200);
  const paged = <T>(list: T[]) => ({ items: list.slice((page - 1) * per, page * per), more: page * per < list.length });

  if (url.pathname === "/books/v3/invoices") {
    let list = zoho.invoices;
    const status = url.searchParams.get("status");
    if (status) list = list.filter((i) => i.status === status);
    const since = url.searchParams.get("last_modified_time");
    if (since) list = list.filter((i) => parseZohoTime(i.last_modified_time)! > parseZohoTime(since)!);
    const p = paged(list);
    return Promise.resolve(Response.json({ code: 0, invoices: p.items, page_context: { page, has_more_page: p.more } }));
  }
  if (url.pathname === "/books/v3/contacts") {
    const list = Object.values(zoho.contacts)
      .sort((a, b) => parseZohoTime(b.last_modified_time)!.getTime() - parseZohoTime(a.last_modified_time)!.getTime())
      .map((c) => ({ contact_id: c.contact_id, mobile: c.contact_persons?.find((p) => p.is_primary_contact)?.mobile ?? c.mobile, phone: c.phone, last_modified_time: c.last_modified_time }));
    const p = paged(list);
    return Promise.resolve(Response.json({ code: 0, contacts: p.items, page_context: { page, has_more_page: p.more } }));
  }
  const m = /^\/books\/v3\/contacts\/(\d+)$/.exec(url.pathname);
  if (m && zoho.contacts[m[1]!]) return Promise.resolve(Response.json({ code: 0, contact: zoho.contacts[m[1]!] }));
  return Promise.resolve(Response.json({ code: 1002, message: "not found" }, { status: 404 }));
}

const deps: SyncDeps = {
  client: {
    minIntervalMs: 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  },
};

const invoiceCalls = () => calls.filter((u) => u.pathname === "/books/v3/invoices");
const contactFetches = () => calls.filter((u) => /^\/books\/v3\/contacts\/\d+$/.test(u.pathname));

beforeEach(async () => {
  ({ db } = await createTestDb());
  app = createApp({ env, db, jobs: { enqueueSync: async () => "job-1" } });
  calls = [];
  sleeps.length = 0;
  resetZohoThrottle();
  zoho = {
    invoices: [
      inv("1001", "501", "sent"),
      inv("1002", "502", "overdue"),
      inv("1003", "503", "paid"), // not synced by default
      inv("1004", "504", "partially_paid"),
      inv("1005", "505", "draft"), // not synced by default
    ],
    contacts: {
      "501": { contact_id: "501", mobile: "0771111111", last_modified_time: zt(ago(300)), contact_persons: [{ is_primary_contact: true, mobile: "077 222 2222" }] },
      "502": { contact_id: "502", phone: "+94 71 333 3333", last_modified_time: zt(ago(300)) },
      "503": { contact_id: "503", mobile: "0774444444", last_modified_time: zt(ago(300)) },
      "504": { contact_id: "504", phone: "0112345678", last_modified_time: zt(ago(300)) }, // landline
    },
    reject: [],
    token: { access_token: "1000.access", expires_in: 3600 },
  };
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

/** A company signed in through the API, with Zoho connected (stored directly). */
async function setup(opts: { connect?: boolean } = {}) {
  const admin = request.agent(app);
  ip++;
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.8.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `Acme ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.8.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  if (opts.connect !== false) {
    await db.query(
      `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at)
       values ($1, 'com', '1000.CLIENT', $2, '60001', $3, now())`,
      [id, encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"), encryptSecret(env.ENCRYPTION_KEY, "1000.refresh")],
    );
  } else {
    // Added by the admin without API details yet.
    await addOrg(db, env, id, { connected: false, columns: { zoho_dc: null, zoho_client_id: null, zoho_client_secret_enc: null, zoho_org_id: null } });
  }
  await useOrg(db, company, id);
  return { id, company, admin };
}

type InvRow = {
  zoho_invoice_id: string;
  customer_phone: string | null;
  customer_phone_raw: string | null;
  phone_status: string;
  zoho_status: string;
  send_status: string;
  balance: string;
  removed_at: Date | null;
};
async function invoices(id: string): Promise<Record<string, InvRow>> {
  const { rows } = await db.query<InvRow>(
    `select zoho_invoice_id, customer_phone, customer_phone_raw, phone_status, zoho_status, send_status, balance, removed_at
       from invoices where company_id = $1 order by zoho_invoice_id`,
    [id],
  );
  return Object.fromEntries(rows.map((r) => [r.zoho_invoice_id, r]));
}

// ── unit ─────────────────────────────────────────────────────────────────────

describe("phone numbers and helpers", () => {
  it.each([
    ["0771234567", "+94771234567"],
    ["771234567", "+94771234567"],
    ["+94 77 123 4567", "+94771234567"],
    ["0094771234567", "+94771234567"],
    ["0094 77-123-4567", "+94771234567"],
    ["(077) 123 4567", "+94771234567"],
  ])("normalizes Sri Lankan mobile %s", (raw, e164) => {
    expect(normalizePhone(raw, "LK")).toEqual({ e164, status: "ok" });
  });

  it("rejects landlines and junk, flags blanks", () => {
    expect(normalizePhone("0112345678", "LK").status).toBe("invalid"); // Colombo landline
    expect(normalizePhone("+94 11 234 5678", "LK").status).toBe("invalid");
    expect(normalizePhone("12345", "LK").status).toBe("invalid");
    expect(normalizePhone("call me", "LK").status).toBe("invalid");
    expect(normalizePhone(null, "LK")).toEqual({ e164: null, status: "missing" });
  });

  it("picks the primary contact person's mobile, then mobile, then phone", () => {
    expect(pickPhone({ mobile: "0771" }, { mobile: "0772", phone: "0773" })).toBe("0771");
    expect(pickPhone(null, { mobile: " ", phone: "0773" })).toBe("0773");
    expect(pickPhone(null, {})).toBeNull();
  });

  it("reads and writes Zoho times, maps statuses, builds cron", () => {
    expect(parseZohoTime("2026-12-15T10:02:51+0530")?.toISOString()).toBe("2026-12-15T04:32:51.000Z");
    expect(zohoTimeParam(new Date("2026-12-15T04:32:51.789Z"))).toBe("2026-12-15T04:32:51+0000");
    expect(zohoStatusesFor(["unpaid"]).sort()).toEqual(["overdue", "partially_paid", "sent", "unpaid", "viewed"]);
    expect(syncCron(30)).toBe("*/30 * * * *");
    expect(syncCron(120)).toBe("0 */2 * * *");
    expect(syncCron(0)).toBeNull();
  });
});

// ── the sync job ─────────────────────────────────────────────────────────────

describe("zoho.sync", () => {
  it("first sync is full: chosen statuses only, phones from contacts, flags missing/invalid", async () => {
    const { id } = await setup();
    zoho.invoices.push(inv("1006", "999", "sent")); // customer without any number
    zoho.contacts["999"] = { contact_id: "999", last_modified_time: zt(ago(300)) };

    const counts = await runSync(db, env, await orgOf(db, id), deps);
    expect(counts).toMatchObject({ full: true, added: 4, updated: 0, phoneMissing: 1, phoneInvalid: 1 });

    const rows = await invoices(id);
    expect(Object.keys(rows)).toEqual(["1001", "1002", "1004", "1006"]); // no paid, no draft
    expect(rows["1001"]).toMatchObject({ customer_phone: "+94772222222", phone_status: "ok" }); // primary contact person
    expect(rows["1002"]).toMatchObject({ customer_phone: "+94713333333", phone_status: "ok" });
    expect(rows["1004"]).toMatchObject({ customer_phone: null, phone_status: "invalid", customer_phone_raw: "0112345678" });
    expect(rows["1006"]).toMatchObject({ phone_status: "missing" });

    // One request per synced status, no date filter.
    expect(invoiceCalls().map((u) => u.searchParams.get("status")).sort()).toEqual(["overdue", "partially_paid", "sent", "unpaid", "viewed"]);
    expect(invoiceCalls().every((u) => !u.searchParams.has("last_modified_time") && u.searchParams.get("organization_id") === "60001")).toBe(true);

    const s = await getSyncStatus(db, await orgOf(db, id));
    expect(s).toMatchObject({ state: "done", lastError: null, needsReconnect: false });
    expect(s.lastSyncedAt).not.toBeNull();
  });

  it("upsert keeps the WhatsApp send status of invoices already sent", async () => {
    const { id } = await setup();
    await runSync(db, env, await orgOf(db, id), deps);
    await db.query("update invoices set send_status = 'read', sent_at = now() where company_id = $1 and zoho_invoice_id = '1001'", [id]);

    zoho.invoices[0]!.balance = 250;
    zoho.invoices[0]!.status = "partially_paid";
    zoho.invoices[0]!.last_modified_time = zt(new Date());
    await db.query("update zoho_orgs set zoho_full_synced_at = null where company_id = $1", [id]); // force full
    const counts = await runSync(db, env, await orgOf(db, id), deps);
    expect(counts).toMatchObject({ added: 0, updated: 3 });

    const r = (await invoices(id))["1001"]!;
    expect(r).toMatchObject({ send_status: "read", zoho_status: "partially_paid" });
    expect(Number(r.balance)).toBe(250);
  });

  it("incremental sync asks only for invoices changed since the last sync minus 10 minutes", async () => {
    const { id } = await setup();
    await runSync(db, env, await orgOf(db, id), deps);
    const lastSynced = ago(60);
    await db.query("update zoho_orgs set zoho_last_synced_at = $2 where company_id = $1", [id, lastSynced]);
    calls = [];

    // Changed in Zoho after the last sync: one paid, one voided, one new; contact 502 got a new number.
    Object.assign(zoho.invoices[0]!, { status: "paid", balance: 0, last_modified_time: zt(ago(5)) });
    Object.assign(zoho.invoices[1]!, { status: "void", last_modified_time: zt(ago(5)) });
    zoho.invoices.push(inv("1007", "503", "overdue", { last_modified_time: zt(ago(5)) }));
    zoho.contacts["502"] = { contact_id: "502", phone: "0765555555", last_modified_time: zt(ago(5)) };

    const counts = await runSync(db, env, await orgOf(db, id), deps);
    expect(counts).toMatchObject({ full: false, fetched: 3, added: 1, updated: 1, removed: 1 });

    const since = invoiceCalls()[0]!.searchParams.get("last_modified_time")!;
    expect(invoiceCalls()).toHaveLength(1);
    expect(invoiceCalls()[0]!.searchParams.has("status")).toBe(false);
    expect(parseZohoTime(since)!.getTime()).toBe(Math.floor((lastSynced.getTime() - 10 * 60_000) / 1000) * 1000);

    const rows = await invoices(id);
    expect(rows["1001"]).toMatchObject({ zoho_status: "paid", removed_at: null });
    expect(rows["1002"]!.zoho_status).toBe("void");
    expect(rows["1002"]!.removed_at).not.toBeNull();
    expect(rows["1002"]!.customer_phone).toBe("+94765555555"); // changed contact applied to its invoices
    expect(rows["1007"]).toMatchObject({ customer_phone: "+94774444444", phone_status: "ok" });

    // Cached contacts are not fetched again; only the new customer 503 was.
    expect(contactFetches().map((u) => u.pathname)).toEqual(["/books/v3/contacts/503"]);
  });

  it("a full sync hides invoices deleted in Zoho, and brings them back if they return", async () => {
    const { id } = await setup();
    await runSync(db, env, await orgOf(db, id), deps);
    const removed = zoho.invoices.splice(1, 1); // 1002 deleted in Zoho
    await db.query("update zoho_orgs set zoho_full_synced_at = now() - interval '25 hours' where company_id = $1", [id]);

    expect(await runSync(db, env, await orgOf(db, id), deps)).toMatchObject({ full: true, removed: 1 });
    expect((await invoices(id))["1002"]!.removed_at).not.toBeNull();

    zoho.invoices.push(removed[0]!);
    await db.query("update zoho_orgs set zoho_full_synced_at = null where company_id = $1", [id]);
    await runSync(db, env, await orgOf(db, id), deps);
    expect((await invoices(id))["1002"]!.removed_at).toBeNull();
  });

  it("backs off on HTTP 429 (per-minute limit) and carries on", async () => {
    const { id } = await setup();
    zoho.reject.push({ status: 429, code: 44 });
    const counts = await runSync(db, env, await orgOf(db, id), { client: { ...deps.client, rateLimitWaitMs: 60_000 } });
    expect(counts).toMatchObject({ added: 3 });
    expect(sleeps).toContain(60_000);
    expect((await getSyncStatus(db, await orgOf(db, id))).state).toBe("done");
  });

  it("stops cleanly on the daily limit and keeps the last sync time", async () => {
    const { id } = await setup();
    zoho.reject.push({ status: 429, code: 45 });
    await runSync(db, env, await orgOf(db, id), deps);
    const s = await getSyncStatus(db, await orgOf(db, id));
    expect(s).toMatchObject({ state: "error", lastSyncedAt: null, needsReconnect: false });
    expect(s.lastError).toMatch(/daily API limit/);
    expect((await invoices(id))).toEqual({});
  });

  it("gives up after repeated per-minute limits", async () => {
    const { id } = await setup();
    zoho.reject.push({ status: 429, code: 44 }, { status: 429, code: 44 }, { status: 429, code: 44 });
    await runSync(db, env, await orgOf(db, id), { client: { ...deps.client, rateLimitRetries: 2 } });
    expect((await getSyncStatus(db, await orgOf(db, id))).lastError).toMatch(/limiting requests/);
  });

  it("a revoked refresh token marks Zoho as needing reconnection", async () => {
    const { id, company } = await setup();
    forgetAccessToken(await orgOf(db, id));
    zoho.token = { error: "invalid_code" };
    await runSync(db, env, await orgOf(db, id), deps);
    expect(await getSyncStatus(db, await orgOf(db, id))).toMatchObject({ state: "error", needsReconnect: true });

    const st = await company.get("/api/app/status");
    expect(st.body.zoho).toMatchObject({ connected: true, needsReconnect: true });
    expect(st.body.sync.lastError).toMatch(/Connect Zoho Books again/);
    // The scheduler skips it until the company reconnects.
    const sent: string[] = [];
    expect(await enqueueScheduledSyncs(db, { enqueueSync: async (c) => (sent.push(c), "j") })).toBe(0);
  });

  it("an access token rejected with 401 is refreshed once", async () => {
    const { id } = await setup();
    zoho.reject.push({ status: 401, code: 57 });
    expect(await runSync(db, env, await orgOf(db, id), deps)).toMatchObject({ added: 3 });
  });

  it("never runs two syncs for one company at once", async () => {
    const { id } = await setup();
    const [a, b] = await Promise.all([runSync(db, env, await orgOf(db, id), deps), runSync(db, env, await orgOf(db, id), deps)]);
    expect([a, b].filter((x) => x === null)).toHaveLength(1);
  });
});

// ── triggers ─────────────────────────────────────────────────────────────────

describe("Sync now and the schedule", () => {
  it("POST /api/app/sync queues once; a second click while queued doesn't queue again", async () => {
    const enqueued: string[] = [];
    const jobs: JobQueue = { enqueueSync: async (c) => (enqueued.push(c), `job-${enqueued.length}`) };
    app = createApp({ env, db, jobs });
    const { id, company } = await setup();

    const first = await company.post("/api/app/sync").send({});
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ alreadyRunning: false, sync: { state: "queued", jobId: "job-1" } });

    const second = await company.post("/api/app/sync").send({});
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ alreadyRunning: true, sync: { state: "queued", jobId: "job-1" } });
    expect(enqueued).toEqual([await orgOf(db, id)]);

    // The worker runs it; then it can be queued again.
    await runSync(db, env, await orgOf(db, id), deps);
    const st = await company.get("/api/app/sync/status");
    expect(st.body.sync).toMatchObject({ state: "done", counts: { added: 3 } });
    expect((await company.post("/api/app/sync").send({})).status).toBe(202);
  });

  it("refuses when Zoho isn't connected; a stale run doesn't block forever", async () => {
    const { id, company } = await setup({ connect: false });
    expect((await company.post("/api/app/sync").send({})).status).toBe(409);

    await db.query(
      `update zoho_orgs set zoho_dc = 'com', zoho_client_id = 'x', zoho_client_secret_enc = 'x', zoho_org_id = '1',
              zoho_refresh_token_enc = 'x', zoho_connected_at = now(), sync_state = 'running',
              sync_started_at = now() - interval '45 minutes'
        where company_id = $1`,
      [id],
    );
    const jobs: JobQueue = { enqueueSync: async () => "job-9" };
    expect(await requestSync(db, jobs, await orgOf(db, id))).toMatchObject({ alreadyRunning: false, state: "queued" });
  });

  it("the schedule queues active, connected, auto-sync companies only", async () => {
    const a = await setup();
    const b = await setup();
    const c = await setup();
    await setup({ connect: false });
    await db.query("update zoho_orgs set sync_auto = false where company_id = $1", [b.id]);
    await db.query("update companies set status = 'disabled' where id = $1", [c.id]);

    const sent: string[] = [];
    expect(await enqueueScheduledSyncs(db, { enqueueSync: async (x) => (sent.push(x), "j") })).toBe(1);
    expect(sent).toEqual([await orgOf(db, a.id)]);
  });

  it("changing the synced statuses or country makes the next sync a full one", async () => {
    const { id, company } = await setup();
    await runSync(db, env, await orgOf(db, id), deps);
    calls = [];
    const put = await company.put("/api/app/settings/sync").send({ auto: true, statuses: ["sent", "overdue", "partially_paid", "unpaid", "paid"], defaultCountry: "LK" });
    expect(put.status).toBe(200);
    expect(await runSync(db, env, await orgOf(db, id), deps)).toMatchObject({ full: true, added: 1 }); // the paid one
    expect(Object.keys(await invoices(id))).toContain("1003");
  });

  it("other companies' invoices are never touched", async () => {
    const a = await setup();
    const b = await setup();
    await runSync(db, env, await orgOf(db, a.id), deps);
    expect(await invoices(b.id)).toEqual({});
    expect((await b.company.get("/api/app/sync/status")).body.sync.state).toBe("never");
  });
});
