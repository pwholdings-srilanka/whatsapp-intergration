import { proto, type AuthenticationState } from "baileys";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { formatDay, formatMoney } from "../src/lib/format.js";
import { invoiceValues, renderTemplate, unknownPlaceholders } from "../src/lib/messageTemplate.js";
import { maskPhone, normalizePhone } from "../src/lib/phone.js";
import { dbAuthState } from "../src/repos/waAuth.js";
import { jidFromE164, phoneFromJid, WaSessions, type WaSocket, type WaSocketFactory } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS, addOrg } from "./helpers.js";

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;
let wa: WaSessions;
let sockets: FakeSocket[];

const PHONE_JID = "94771234567:7@s.whatsapp.net";
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

/** Stands in for a WhatsApp socket: the test plays WhatsApp's part by emitting events. */
class FakeSocket implements WaSocket {
  handlers: Record<string, ((u: never) => void)[]> = {};
  user: WaSocket["user"];
  sent: { jid: string; content: Record<string, unknown> }[] = [];
  onWa: Record<string, boolean> = {};
  loggedOut = false;
  ended = false;
  constructor(public auth: AuthenticationState) {}
  ev = {
    on: (event: string, fn: (u: never) => void) => {
      (this.handlers[event] ??= []).push(fn);
    },
  } as WaSocket["ev"];
  emit(event: "connection.update" | "creds.update", u: unknown = {}) {
    for (const fn of this.handlers[event] ?? []) fn(u as never);
  }
  close(statusCode: number) {
    this.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode } }, date: new Date() } });
  }
  /** The phone scans the QR code: credentials are set, then WhatsApp asks for a restart (515). */
  scan() {
    this.auth.creds.me = { id: PHONE_JID, name: "Acme Traders" };
    this.emit("creds.update");
    this.close(515);
  }
  open() {
    this.user = { id: PHONE_JID, name: "Acme Traders" };
    this.emit("connection.update", { connection: "open" });
  }
  async sendMessage(jid: string, content: object) {
    this.sent.push({ jid, content: content as Record<string, unknown> });
    return { key: { id: `MSG${this.sent.length}`, remoteJid: jid, fromMe: true } } as never;
  }
  async onWhatsApp(...phones: string[]) {
    return phones.map((p) => ({ jid: `${p}@s.whatsapp.net`, exists: this.onWa[p] ?? true }));
  }
  async logout() {
    this.loggedOut = true;
    this.close(401);
  }
  end() {
    this.ended = true;
  }
}

const factory: WaSocketFactory = ({ auth }) => {
  const s = new FakeSocket(auth);
  sockets.push(s);
  return s;
};
const last = () => sockets[sockets.length - 1]!;

async function waitFor<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > until) throw new Error(`waitFor timed out; last value: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  sockets = [];
  wa = new WaSessions(db, env, quiet, factory, async () => undefined);
  app = createApp({ env, db, wa });
});
afterEach(async () => {
  await wa.shutdown();
  vi.unstubAllGlobals();
});

/** Admin + two companies, each signed in with its own agent. */
async function setup() {
  const admin = request.agent(app);
  await admin.post("/api/auth/admin/login").set("X-Forwarded-For", "10.8.0.1").send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE });
  const make = async (name: string, ip: string) => {
    const c = await admin.post("/api/admin/companies").send({ name, passcodeMode: "auto" });
    const agent = request.agent(app);
    expect((await agent.post("/api/auth/login").set("X-Forwarded-For", ip).send({ passcode: c.body.passcode })).status).toBe(200);
    const id = c.body.company.id as string;
    // An organization added by the admin; connected later where a test needs Zoho.
    const orgId = await addOrg(db, env, id, { clientId: "1000.ABC", zohoOrgId: "60012345", connected: false });
    agent.set("X-Org-Id", orgId);
    return { id, orgId, agent };
  };
  return { admin, a: await make("Acme", "10.8.0.2"), b: await make("Beta", "10.8.0.3") };
}

const status = async (agent: request.Agent) => (await agent.get("/api/app/settings/whatsapp")).body.whatsapp;

/** Scan → restart → open: the company is linked and connected. */
async function link(agent: request.Agent) {
  const before = sockets.length;
  await agent.post("/api/app/settings/whatsapp/connect").send({});
  const first = await waitFor(() => sockets.length, (n) => n > before).then(last);
  first.emit("connection.update", { qr: "2@fake-qr-reference,abc,def" });
  await waitFor(() => status(agent), (s) => s.state === "qr");
  first.scan();
  const second = await waitFor(() => sockets.length, (n) => n > before + 1).then(last);
  second.open();
  await waitFor(() => status(agent), (s) => s.state === "connected");
  return second;
}

describe("phone numbers, formatting and message templates", () => {
  it.each([
    ["0771234567", "+94771234567"],
    ["771234567", "+94771234567"],
    ["+94 77 123 4567", "+94771234567"],
    ["0094771234567", "+94771234567"],
    ["(077) 123-4567", "+94771234567"],
  ])("normalizes %s → %s", (raw, e164) => {
    expect(normalizePhone(raw, "LK")).toEqual({ e164, status: "ok" });
  });

  it("rejects landlines and junk, flags blanks, masks for logs, converts to WhatsApp addresses", () => {
    expect(normalizePhone("0112345678", "LK").status).toBe("invalid");
    expect(normalizePhone("hello", "LK").status).toBe("invalid");
    expect(normalizePhone("  ", "LK")).toEqual({ e164: null, status: "missing" });
    expect(normalizePhone("9876543210", "IN").e164).toBe("+919876543210");
    expect(maskPhone("+94771234567")).toBe("••••4567");
    expect(jidFromE164("+94771234567")).toBe("94771234567@s.whatsapp.net");
    expect(phoneFromJid(PHONE_JID)).toBe("+94771234567");
    expect(phoneFromJid("not-a-jid")).toBeNull();
  });

  it("fills placeholders and reports unknown ones", () => {
    expect(formatMoney(1116250, "LKR")).toBe("LKR 1,116,250");
    expect(formatDay("2027-01-15")).toBe("15 Jan 2027");
    const values = invoiceValues(
      { customer: "Nimal", number: "INV-1", total: 1000, balance: 400, dueDate: "2027-01-15", invoiceDate: null, currency: "LKR" },
      "Acme",
    );
    expect(renderTemplate("Hi {customer_name}, {invoice_number}: {balance} by {due_date}. {company_name} {other}", values)).toBe(
      "Hi Nimal, INV-1: LKR 400 by 15 Jan 2027. Acme {other}",
    );
    expect(unknownPlaceholders("{amount} {amout} {Customer}")).toEqual(["amout", "Customer"]);
  });
});

describe("WhatsApp session store", () => {
  it("round-trips encrypted keys, revives app-state keys and deletes on null", async () => {
    const { a } = await setup();
    const { state, saveCreds } = await dbAuthState(db, env.ENCRYPTION_KEY, a.id);
    const keyPair = { public: new Uint8Array([1, 2, 3]), private: new Uint8Array([4, 5, 6]) };
    await state.keys.set({
      "pre-key": { "1": keyPair },
      "app-state-sync-key": { AAAA: proto.Message.AppStateSyncKeyData.fromObject({ keyData: new Uint8Array([9, 9]), timestamp: 5 }) },
    });
    const got = await state.keys.get("pre-key", ["1", "2"]);
    expect(Buffer.from(got["1"]!.private)).toEqual(Buffer.from([4, 5, 6]));
    expect(got["2"]).toBeUndefined();
    const sync = await state.keys.get("app-state-sync-key", ["AAAA"]);
    expect(sync.AAAA).toBeInstanceOf(proto.Message.AppStateSyncKeyData);

    state.creds.me = { id: PHONE_JID };
    await saveCreds();
    const { rows } = await db.query<{ value_enc: string }>("select value_enc from wa_auth_keys where company_id = $1", [a.id]);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.value_enc).not.toMatch(/noiseKey|private|keyData|s\.whatsapp/);

    await state.keys.set({ "pre-key": { "1": null } });
    expect((await state.keys.get("pre-key", ["1"]))["1"]).toBeUndefined();

    const reloaded = await dbAuthState(db, env.ENCRYPTION_KEY, a.id);
    expect(reloaded.state.creds.me?.id).toBe(PHONE_JID);
    expect(Buffer.from(reloaded.state.creds.noiseKey.private)).toEqual(Buffer.from(state.creds.noiseKey.private));
  });
});

describe("WhatsApp QR link", () => {
  it("starts not linked, shows a QR code, then connects after the scan", async () => {
    const { a, admin } = await setup();
    expect(await status(a.agent)).toMatchObject({ state: "not_linked", qr: null, phone: null });

    const started = await a.agent.post("/api/app/settings/whatsapp/connect").send({});
    expect(started.status).toBe(200);
    expect(["starting", "qr"]).toContain(started.body.whatsapp.state);

    await waitFor(() => sockets.length, (n) => n === 1);
    sockets[0]!.emit("connection.update", { qr: "2@fake-qr-reference,abc,def" });
    // The state turns to "qr" a moment before the image is drawn, so wait for the image too.
    const qr = await waitFor(() => status(a.agent), (s) => s.state === "qr" && typeof s.qr === "string");
    expect(qr.qr).toMatch(/^data:image\/png;base64,/);

    // Asking again while the QR is shown doesn't start a second connection.
    await a.agent.post("/api/app/settings/whatsapp/connect").send({});
    expect(sockets).toHaveLength(1);

    // Nothing is stored before the scan.
    expect((await db.query("select 1 from wa_auth_keys where company_id = $1", [a.id])).rows).toHaveLength(0);

    sockets[0]!.scan();
    await waitFor(() => sockets.length, (n) => n === 2);
    expect(sockets[1]!.auth.creds.me?.id).toBe(PHONE_JID); // reopened with the stored credentials
    sockets[1]!.open();
    const on = await waitFor(() => status(a.agent), (s) => s.state === "connected");
    expect(on).toMatchObject({ phone: "+94771234567", profileName: "Acme Traders", qr: null, lastError: null });
    expect(on.linkedAt).toBeTruthy();

    expect((await a.agent.get("/api/app/status")).body.whatsapp).toMatchObject({ state: "connected", phone: "+94771234567" });
    expect((await admin.get(`/api/admin/companies/${a.id}`)).body.company.waDisplayNumber).toBe("+94771234567");
  });

  it("marks an unscanned QR code as expired and stores nothing", async () => {
    const { a } = await setup();
    await a.agent.post("/api/app/settings/whatsapp/connect").send({});
    await waitFor(() => sockets.length, (n) => n === 1);
    sockets[0]!.emit("connection.update", { qr: "2@ref" });
    await waitFor(() => status(a.agent), (s) => s.state === "qr");
    sockets[0]!.close(408);
    expect(await waitFor(() => status(a.agent), (s) => s.state === "not_linked")).toMatchObject({ qrExpired: true, lastError: null });
    expect((await db.query("select 1 from wa_auth_keys where company_id = $1", [a.id])).rows).toHaveLength(0);
  });

  it("handles a logout from the phone: session deleted, the company is told to scan again", async () => {
    const { a } = await setup();
    const sock = await link(a.agent);
    sock.close(401);
    const s = await waitFor(() => status(a.agent), (v) => v.state === "not_linked");
    expect(s.lastError).toMatch(/logged out from the phone/);
    expect(s.phone).toBeNull();
    expect((await db.query("select 1 from wa_auth_keys where company_id = $1", [a.id])).rows).toHaveLength(0);
  });

  it("retries after a network drop, and stops when another connection takes over", async () => {
    const { a } = await setup();
    const sock = await link(a.agent);
    sock.close(428);
    expect((await waitFor(() => status(a.agent), (v) => v.state === "reconnecting")).phone).toBe("+94771234567");

    // Reconnect now instead of waiting for the back-off timer.
    await wa.stop(a.id);
    expect((await status(a.agent)).state).toBe("offline");
    const before = sockets.length;
    await a.agent.post("/api/app/settings/whatsapp/connect").send({});
    const again = await waitFor(() => sockets.length, (n) => n > before).then(last);
    again.open();
    await waitFor(() => status(a.agent), (v) => v.state === "connected");

    again.close(440);
    const off = await waitFor(() => status(a.agent), (v) => v.state === "offline");
    expect(off.lastError).toMatch(/taken over by another connection/);
  });

  it("logs out: unlinks the phone and deletes the session", async () => {
    const { a } = await setup();
    const sock = await link(a.agent);
    const res = await a.agent.post("/api/app/settings/whatsapp/logout").send({});
    expect(res.status).toBe(200);
    expect(res.body.whatsapp).toMatchObject({ state: "not_linked", phone: null, lastError: null });
    expect(sock.loggedOut).toBe(true);
    expect((await db.query("select 1 from wa_auth_keys where company_id = $1", [a.id])).rows).toHaveLength(0);
  });

  it("reconnects stored sessions when the API restarts, without a QR code", async () => {
    const { a } = await setup();
    await link(a.agent);
    await wa.shutdown();

    const restarted = new WaSessions(db, env, quiet, factory, async () => undefined);
    const before = sockets.length;
    expect(await restarted.restoreAll()).toBe(1);
    expect(sockets.length).toBe(before + 1);
    expect(last().auth.creds.me?.id).toBe(PHONE_JID);
    await restarted.shutdown();
  });

  it("passes on text people send (for STOP), and looks up many numbers at once", async () => {
    const { a } = await setup();
    const sock = await link(a.agent);
    const got: [string, string, string][] = [];
    wa.onIncomingText = (companyId, from, text) => got.push([companyId, from, text]);
    const upsert = (messages: unknown[], type = "notify") => {
      for (const fn of sock.handlers["messages.upsert"] ?? []) fn({ messages, type } as never);
    };
    upsert([
      { key: { remoteJid: "94772222222@s.whatsapp.net", fromMe: false, id: "A" }, message: { conversation: "STOP" } },
      { key: { remoteJid: "123456789@lid", remoteJidAlt: "94773333333@s.whatsapp.net", fromMe: false, id: "B" }, message: { extendedTextMessage: { text: "stop" } } },
      { key: { remoteJid: "94774444444@s.whatsapp.net", fromMe: true, id: "C" }, message: { conversation: "STOP" } }, // our own
      { key: { remoteJid: "123456789@lid", fromMe: false, id: "D" }, message: { conversation: "STOP" } }, // number unknown
      { key: { remoteJid: "94775555555@s.whatsapp.net", fromMe: false, id: "E" }, message: { imageMessage: {} } }, // no text
    ]);
    upsert([{ key: { remoteJid: "94776666666@s.whatsapp.net", fromMe: false, id: "F" }, message: { conversation: "STOP" } }], "append"); // history
    expect(got).toEqual([
      [a.id, "+94772222222", "STOP"],
      [a.id, "+94773333333", "stop"],
    ]);

    sock.onWa = { "94771111111": true, "94772222222": false };
    expect(await wa.lookupMany(a.id, ["+94771111111", "+94772222222"])).toEqual(
      new Map([
        ["+94771111111", true],
        ["+94772222222", false],
      ]),
    );
  });

  it("with WHATSAPP_ENABLED=false, opens no link and leaves the stored session alone", async () => {
    const { a } = await setup();
    await link(a.agent);
    await wa.shutdown();

    const off = new WaSessions(db, testEnv({ WHATSAPP_ENABLED: "false" }), quiet, factory, async () => undefined);
    const before = sockets.length;
    expect(await off.restoreAll()).toBe(0);
    await off.resume(a.id);
    await expect(off.connect(a.id)).rejects.toMatchObject({ status: 409, extra: { reason: "wa_disabled" } });
    await expect(off.logout(a.id)).rejects.toMatchObject({ status: 409 });
    expect(sockets.length).toBe(before);
    expect((await off.live(a.id)).state).toBe("offline");
    expect((await db.query("select 1 from wa_auth_keys where company_id = $1", [a.id])).rows.length).toBeGreaterThan(0);
  });

  it("pauses a disabled company's link and resumes it when enabled", async () => {
    const { a, admin } = await setup();
    const sock = await link(a.agent);
    await admin.post(`/api/admin/companies/${a.id}/status`).send({ status: "disabled" });
    expect(sock.ended).toBe(true);
    expect(sock.loggedOut).toBe(false); // the phone stays linked
    expect((await wa.live(a.id)).state).toBe("offline");

    const before = sockets.length;
    await admin.post(`/api/admin/companies/${a.id}/status`).send({ status: "active" });
    expect(sockets.length).toBe(before + 1);
  });
});

describe("test message", () => {
  it("sends the default template with a sample PDF to a WhatsApp number", async () => {
    const { a } = await setup();
    const sock = await link(a.agent);
    const res = await a.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "077 123 4567" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ messageId: "MSG1", template: "New invoice" });
    const { jid, content } = sock.sent[0]!;
    expect(jid).toBe("94771234567@s.whatsapp.net");
    expect(content.mimetype).toBe("application/pdf");
    expect(content.fileName).toBe("Invoice-INV-000123.pdf");
    expect((content.document as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    expect(content.caption).toContain("Nimal Perera");
    expect(content.caption).toContain("*LKR 1,116,250*");
    expect(content.caption).toContain("Acme");
  });

  it("refuses when not connected, for numbers not on WhatsApp, and past the hourly limit", async () => {
    const { a } = await setup();
    const off = await a.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "0771234567" });
    expect(off.status).toBe(409);

    const sock = await link(a.agent);
    expect((await a.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "0112345678" })).body.field).toBe("to");
    sock.onWa["94770000000"] = false;
    const notOnWa = await a.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "0770000000" });
    expect(notOnWa.status).toBe(400);
    expect(notOnWa.body.error).toMatch(/isn't on WhatsApp/);

    for (let i = 0; i < env.WA_TEST_MESSAGES_PER_HOUR; i++) {
      expect((await a.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "0771234567" })).status).toBe(200);
    }
    const limited = await a.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "0771234567" });
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBeTruthy();
  });
});

describe("message templates", () => {
  it("creates two starter templates with one default", async () => {
    const { a } = await setup();
    const res = await a.agent.get("/api/app/templates");
    expect(res.body.templates.map((t: { name: string }) => t.name)).toEqual(["New invoice", "Payment reminder"]);
    expect(res.body.templates.filter((t: { isDefault: boolean }) => t.isDefault)).toHaveLength(1);
    expect((await a.agent.get("/api/app/templates")).body.templates).toHaveLength(2);
  });

  it("validates fields, rejects unknown placeholders, duplicate names and extra fields", async () => {
    const { a } = await setup();
    await a.agent.get("/api/app/templates");
    const typo = await a.agent.post("/api/app/templates").send({ name: "Typo", body: "Hi {customer_nam}" });
    expect(typo.status).toBe(400);
    expect(typo.body.error).toMatch(/Unknown field \{customer_nam\}/);
    const empty = await a.agent.post("/api/app/templates").send({ name: " ", body: "Hi" });
    expect(empty.body.field).toBe("name");
    const dup = await a.agent.post("/api/app/templates").send({ name: "new INVOICE", body: "Hi" });
    expect(dup.status).toBe(409);
    const extra = await a.agent.post("/api/app/templates").send({ name: "X", body: "Hi", companyId: "x" });
    expect(extra.status).toBe(400);
  });

  it("moves the default, keeps at least one, and picks a new default when the default is deleted", async () => {
    const { a } = await setup();
    const list = (await a.agent.get("/api/app/templates")).body.templates as { id: string; name: string }[];
    const reminder = list.find((t) => t.name === "Payment reminder")!;
    const made = await a.agent.put(`/api/app/templates/${reminder.id}`).send({ name: "Reminder", body: "Pay {balance}", isDefault: true });
    expect(made.status).toBe(200);
    expect(made.body.templates.find((t: { isDefault: boolean }) => t.isDefault).name).toBe("Reminder");

    const del = await a.agent.delete(`/api/app/templates/${reminder.id}`).send({});
    expect(del.status).toBe(200);
    expect(del.body.templates).toHaveLength(1);
    expect(del.body.templates[0]).toMatchObject({ name: "New invoice", isDefault: true });

    const lastOne = await a.agent.delete(`/api/app/templates/${del.body.templates[0].id}`).send({});
    expect(lastOne.status).toBe(409);
  });

  it("keeps each company's templates separate", async () => {
    const { a, b } = await setup();
    const aId = (await a.agent.get("/api/app/templates")).body.templates[0].id;
    expect((await b.agent.put(`/api/app/templates/${aId}`).send({ name: "Hacked", body: "x" })).status).toBe(404);
    expect((await b.agent.delete(`/api/app/templates/${aId}`).send({})).status).toBe(404);
    expect((await b.agent.get("/api/app/templates")).body.templates.map((t: { id: string }) => t.id)).not.toContain(aId);
    expect((await a.agent.get("/api/app/templates")).body.templates[0].name).toBe("New invoice");
  });
});

describe("tenant isolation for WhatsApp", () => {
  it("one company's link is invisible and unusable to another", async () => {
    const { a, b } = await setup();
    await link(a.agent);
    expect(await status(b.agent)).toMatchObject({ state: "not_linked", phone: null });
    expect((await b.agent.post("/api/app/settings/whatsapp/test-message").send({ to: "0771234567" })).status).toBe(409);
    await b.agent.post("/api/app/settings/whatsapp/logout").send({});
    expect((await status(a.agent)).state).toBe("connected");
  });

  it("needs a company session", async () => {
    const { admin } = await setup();
    expect((await request(app).get("/api/app/settings/whatsapp")).status).toBe(401);
    expect((await admin.post("/api/app/settings/whatsapp/connect").send({})).status).toBe(401);
  });
});

describe("Zoho Books invoice template", () => {
  async function connectZoho(companyId: string) {
    await db.query("update zoho_orgs set zoho_refresh_token_enc = $2, zoho_connected_at = now() where company_id = $1", [
      companyId,
      encryptSecret(env.ENCRYPTION_KEY, "1000.refresh"),
    ]);
  }

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/oauth/v2/token")) return Response.json({ access_token: "1000.access", expires_in: 3600 });
        if (url.includes("/books/v3/invoices/templates")) {
          expect(url).toContain("organization_id=60012345");
          return Response.json({
            code: 0,
            message: "success",
            templates: [
              { template_id: "982000000000143", template_name: "Service - Classic", template_type: "classic" },
              { template_id: "982000000000150", template_name: "Spreadsheet", template_type: "spreadsheet" },
            ],
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );
  });

  it("lists the organization's templates and saves the default", async () => {
    const { a } = await setup();
    expect((await a.agent.get("/api/app/settings/zoho/templates")).status).toBe(409); // not connected yet
    await connectZoho(a.id);

    const list = await a.agent.get("/api/app/settings/zoho/templates");
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ selectedId: null, templates: [{ id: "982000000000143", name: "Service - Classic", type: "classic" }, {}] });

    const saved = await a.agent.put("/api/app/settings/zoho/template").send({ templateId: "982000000000150" });
    expect(saved.body).toMatchObject({ selectedId: "982000000000150", selectedName: "Spreadsheet" });

    expect((await a.agent.put("/api/app/settings/zoho/template").send({ templateId: "1" })).status).toBe(400);
    expect((await a.agent.put("/api/app/settings/zoho/template").send({ templateId: "abc" })).body.field).toBe("templateId");

    const cleared = await a.agent.put("/api/app/settings/zoho/template").send({ templateId: null });
    expect(cleared.body).toMatchObject({ selectedId: null, selectedName: null });
  });

  it("forgets the choice when Zoho is disconnected", async () => {
    const { a } = await setup();
    await connectZoho(a.id);
    await a.agent.put("/api/app/settings/zoho/template").send({ templateId: "982000000000143" });
    await a.agent.post("/api/app/settings/zoho/disconnect").send({});
    const { rows } = await db.query<{ zoho_template_id: string | null }>("select zoho_template_id from zoho_orgs where company_id = $1", [a.id]);
    expect(rows[0]!.zoho_template_id).toBeNull();
  });
});
