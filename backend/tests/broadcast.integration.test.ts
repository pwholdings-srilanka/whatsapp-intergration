import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { HttpError } from "../src/lib/errors.js";
import {
  BroadcastWorker,
  cancelBroadcast,
  createBroadcast,
  getBroadcast,
  isStopMessage,
  localHour,
  nextSlot,
  pauseBroadcast,
  recoverStuckBroadcasts,
  resumeBroadcast,
  type BroadcastScope,
  type CreateBroadcastInput,
  type PacingState,
} from "../src/services/broadcast.js";
import { InlineJobs } from "../src/services/jobs.js";
import { applyReceipt } from "../src/services/send.js";
import { addPart, startUpload, sweepSendFiles } from "../src/services/sendFiles.js";
import { checkNumbers } from "../src/services/waCheck.js";
import type { WaIncomingListener, WaState } from "../src/services/waSessions.js";
import { createTestDb, testEnv, TEST_ENV_VARS } from "./helpers.js";

/** Broadcasts: one message to many numbers, paced to keep the shared WhatsApp number safe. */

// Batches of 3 with a 60-minute break; 30-90 s gaps (rand 0.5 → 60 s, no jitter).
const env = testEnv({ BROADCAST_BATCH_SIZE: "3", BROADCAST_DAILY_LIMIT: "5", BROADCAST_PAUSE_AFTER_FAILURES: "2" });
/** 10:30 in Colombo (UTC+5:30): inside sending hours. */
const T0 = Date.parse("2026-12-21T05:00:00Z");

let db: Db;
let app: ReturnType<typeof createApp>;
let jobs: InlineJobs;
let wa: FakeWa;
let clock: number;
let ip = 0;

class FakeWa {
  state: WaState = "connected";
  onWa = new Set(["+94771111111", "+94772222222", "+94773333333", "+94774444444", "+94775555555", "+94776666666"]);
  lookups: string[][] = [];
  sent: { jid: string; content: Record<string, unknown> }[] = [];
  failNext: unknown[] = [];
  onIncomingText: WaIncomingListener | null = null;
  private n = 0;
  async live() {
    return { state: this.state, qr: null, qrExpired: false };
  }
  async lookupMany(_c: string, phones: string[]) {
    if (this.state !== "connected") throw new HttpError(409, "WhatsApp isn't connected.", { reason: "wa_not_connected" });
    this.lookups.push(phones);
    return new Map(phones.map((p) => [p, this.onWa.has(p)]));
  }
  async send(_c: string, jid: string, content: Record<string, unknown>) {
    const err = this.failNext.shift();
    if (err) throw err;
    this.sent.push({ jid, content });
    return `BMSG${++this.n}`;
  }
}

function worker() {
  return new BroadcastWorker(db, env, wa as never, jobs, { now: () => clock, rand: () => 0.5, sleep: async () => {} });
}

/** Runs the company's waiting broadcast run (moving the clock to its time) until nothing is queued or `max` runs. */
async function drain(w: BroadcastWorker, companyId: string, max = 50) {
  const results: string[] = [];
  for (let i = 0; i < max; i++) {
    const run = jobs.takeBroadcast(companyId);
    if (!run) break;
    clock = Math.max(clock, run.startAfter.getTime());
    results.push(await w.tick(run.job));
  }
  return results;
}

beforeEach(async () => {
  ({ db } = await createTestDb());
  jobs = new InlineJobs(db, env);
  wa = new FakeWa();
  app = createApp({ env, db, jobs, wa: wa as never });
  clock = T0;
});

async function setup(): Promise<BroadcastScope> {
  ip++;
  const admin = request.agent(app);
  await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.11.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE });
  const created = await admin.post("/api/admin/companies").send({ name: `Broadcast ${ip}`, passcodeMode: "auto" });
  const companyId = created.body.company.id as string;
  const { rows } = await db.query<{ id: string }>(
    `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id, zoho_refresh_token_enc, zoho_connected_at, zoho_org_name)
       values ($1, 'com', '1000.C', $2, '60001', $3, now(), 'Ceylon Traders') returning id`,
    [companyId, encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"), encryptSecret(env.ENCRYPTION_KEY, "1000.refresh")],
  );
  return { companyId, orgId: rows[0]!.id };
}

/** Creating and resuming on the test clock. */
const create = (scope: BroadcastScope, input: CreateBroadcastInput) => createBroadcast(db, wa as never, jobs, scope, input, () => clock);
const resume = (scope: BroadcastScope, id: string) => resumeBroadcast(db, jobs, scope, id, () => clock);

const people = (...phones: string[]) => phones.map((phone, i) => ({ phone, name: i === 0 ? "Nimal" : null }));

async function recipients(broadcastId: string) {
  const { rows } = await db.query<{ phone_e164: string; status: string; skip_reason: string | null; error: string | null }>(
    "select phone_e164, status, skip_reason, error from broadcast_recipients where broadcast_id = $1 order by position",
    [broadcastId],
  );
  return rows;
}

// ── pacing rules ─────────────────────────────────────────────────────────────

describe("pacing", () => {
  const base: PacingState = {
    now: T0,
    sentLast24h: 0,
    oldestSentIn24h: null,
    resumeAt: null,
    nextSendAt: null,
    lastOtherSentAt: null,
    invoicesWaiting: false,
  };

  it("sends now when nothing holds it back", () => {
    expect(nextSlot(env, base)).toBeNull();
    expect(localHour(T0, "Asia/Colombo")).toBe(10);
  });

  it("waits for the gap, the batch break, invoices and the daily limit (the latest wins)", () => {
    expect(nextSlot(env, { ...base, nextSendAt: T0 + 45_000 })).toEqual({ at: T0 + 45_000, reason: "gap" });
    expect(nextSlot(env, { ...base, lastOtherSentAt: T0 - 5_000 })).toEqual({ at: T0 + 5_000, reason: "gap" }); // after an invoice (10 s)
    expect(nextSlot(env, { ...base, nextSendAt: T0 + 45_000, resumeAt: T0 + 3600_000 })).toEqual({ at: T0 + 3600_000, reason: "batch_break" });
    expect(nextSlot(env, { ...base, invoicesWaiting: true })).toEqual({ at: T0 + 60_000, reason: "invoices" });
    const oldest = T0 - 20 * 3600_000;
    expect(nextSlot(env, { ...base, sentLast24h: 5, oldestSentIn24h: oldest })).toEqual({ at: oldest + 24 * 3600_000, reason: "daily_limit" });
    expect(nextSlot(env, { ...base, sentLast24h: 4, oldestSentIn24h: oldest })).toBeNull();
  });

  it("only sends between 8:00 and 20:00 local time", () => {
    const evening = Date.parse("2026-12-21T15:00:00Z"); // 20:30 in Colombo
    const slot = nextSlot(env, { ...base, now: evening }, () => 0);
    expect(slot).toEqual({ at: Date.parse("2026-12-22T02:30:00Z"), reason: "quiet_hours" }); // 8:00 next morning
    // A break that ends after hours moves to the morning too.
    expect(nextSlot(env, { ...base, resumeAt: Date.parse("2026-12-21T14:45:00Z") }, () => 0)?.reason).toBe("quiet_hours");
  });

  it("recognises STOP replies", () => {
    expect(["STOP", "stop", " Stop. ", "unsubscribe!"].every(isStopMessage)).toBe(true);
    expect(["please stop calling", "stopped", "ok"].some(isStopMessage)).toBe(false);
  });
});

// ── creating ─────────────────────────────────────────────────────────────────

describe("creating a broadcast", () => {
  it("cleans the numbers, skips opted-out ones and queues one run", async () => {
    const scope = await setup();
    await db.query("insert into wa_opt_outs (company_id, phone_e164) values ($1, '+94773333333')", [scope.companyId]);
    const res = await create(scope, {
      source: "excel",
      name: "December offer",
      body: "Hello {name}, offers from {company_name}.",
      recipients: [
        { phone: "077 111 1111" },
        { phone: "+94771111111" }, // the same number again
        { phone: "0094772222222" },
        { phone: "0112345678" }, // landline
        { phone: "abc" },
        { phone: "0773333333" },
      ],
    });
    expect(res).toMatchObject({ recipients: 2, optedOut: 1, duplicates: 1, invalidCount: 2, invalid: ["0112345678", "abc"] });
    expect((await recipients(res.broadcastId)).map((r) => [r.phone_e164, r.status, r.skip_reason])).toEqual([
      ["+94771111111", "pending", null],
      ["+94772222222", "pending", null],
      ["+94773333333", "skipped", "opted_out"],
    ]);
    expect(jobs.broadcasts.map((b) => b.job)).toEqual([{ companyId: scope.companyId }]);

    // A second broadcast doesn't add a second waiting run.
    await create(scope, { source: "zoho", name: "Two", body: "Hi", recipients: people("+94774444444") });
    expect(jobs.broadcasts).toHaveLength(1);
  });

  it("refuses unknown fields, no usable numbers, and an unlinked WhatsApp", async () => {
    const scope = await setup();
    const base = { source: "excel" as const, name: "X", body: "Hi", recipients: people("+94771111111") };
    await expect(create(scope, { ...base, body: "Hi {amount}" })).rejects.toMatchObject({ status: 400 });
    await expect(create(scope, { ...base, recipients: [{ phone: "123" }] })).rejects.toMatchObject({ status: 400 });
    await expect(create(scope, { ...base, name: " " })).rejects.toMatchObject({ status: 400 });
    wa.state = "not_linked";
    await expect(create(scope, base)).rejects.toMatchObject({ status: 409, extra: { reason: "wa_not_linked" } });
    expect((await db.query("select 1 from broadcasts")).rows).toHaveLength(0);
  });
});

// ── sending ──────────────────────────────────────────────────────────────────

describe("sending a broadcast", () => {
  it("sends one at a time with gaps, skips numbers not on WhatsApp, and breaks after a batch", async () => {
    const scope = await setup();
    wa.onWa.delete("+94772222222");
    const { broadcastId } = await create(scope, {
      source: "zoho",
      name: "Offer",
      body: "Hello {name}, from {company_name}",
      recipients: people("+94771111111", "+94772222222", "+94773333333", "+94774444444", "+94775555555"),
    });
    const w = worker();
    const results = await drain(w, scope.companyId);
    expect(results.filter((r) => r === "sent")).toHaveLength(4);
    expect(results).toContain("skipped");
    expect(results.at(-1)).toBe("done");

    expect(wa.sent.map((s) => [s.jid, s.content.text])).toEqual([
      ["94771111111@s.whatsapp.net", "Hello Nimal, from Ceylon Traders"],
      ["94773333333@s.whatsapp.net", "Hello Customer, from Ceylon Traders"],
      ["94774444444@s.whatsapp.net", "Hello Customer, from Ceylon Traders"],
      ["94775555555@s.whatsapp.net", "Hello Customer, from Ceylon Traders"],
    ]);
    const { rows: sent } = await db.query<{ phone_e164: string; sent_at: Date }>(
      "select phone_e164, sent_at from broadcast_recipients where broadcast_id = $1 and sent_at is not null order by sent_at",
      [broadcastId],
    );
    const gaps = sent.slice(1).map((r, i) => (new Date(r.sent_at).getTime() - new Date(sent[i]!.sent_at).getTime()) / 1000);
    // 60 s apart within a batch of 3; the 4th waits for the 60-minute break.
    expect(gaps).toEqual([60, 60, 3600]);
    expect((await recipients(broadcastId)).find((r) => r.phone_e164 === "+94772222222")).toMatchObject({ status: "skipped", skip_reason: "not_on_whatsapp" });
    expect(await getBroadcast(db, scope, broadcastId)).toMatchObject({ status: "done", counts: { total: 5, sent: 4, skipped: 1, pending: 0 } });
    // Numbers are asked about once, then remembered.
    expect(await checkNumbers(db, wa as never, scope.companyId, ["+94772222222", "+94771111111"])).toEqual(
      new Map([["+94772222222", false], ["+94771111111", true]]),
    );
    expect(wa.lookups.flat().filter((p) => p === "+94772222222")).toHaveLength(1);
  });

  it("stops at the daily limit and goes on 24 hours after the first message", async () => {
    const scope = await setup();
    const many = ["+94771111111", "+94772222222", "+94773333333", "+94774444444", "+94775555555", "+94776666666"];
    await create(scope, { source: "excel", name: "Many", body: "Hi", recipients: people(...many) });
    const w = worker();
    let sent = 0;
    for (let i = 0; i < 20 && sent < 5; i++) {
      const run = jobs.takeBroadcast(scope.companyId)!;
      clock = Math.max(clock, run.startAfter.getTime());
      if ((await w.tick(run.job)) === "sent") sent++;
    }
    const first = Date.parse(String((await db.query<{ t: Date }>("select min(sent_at) as t from broadcast_recipients")).rows[0]!.t));
    const run = jobs.takeBroadcast(scope.companyId)!;
    clock = run.startAfter.getTime();
    expect(await w.tick(run.job)).toBe("waiting");
    const { rows } = await db.query<{ wait_reason: string; next_at: Date }>("select wait_reason, next_at from broadcasts");
    expect(rows[0]!.wait_reason).toBe("daily_limit");
    expect(new Date(rows[0]!.next_at).getTime()).toBe(first + 24 * 3600_000);
  });

  it("lets invoices go first and waits while WhatsApp is offline", async () => {
    const scope = await setup();
    await create(scope, { source: "excel", name: "B", body: "Hi", recipients: people("+94771111111") });
    await db.query(
      `insert into invoices (org_id, zoho_invoice_id, invoice_number, customer_name, total, balance, currency, zoho_status, send_status, send_at)
       values ($1, '9001', 'INV-1', 'X', 1, 1, 'LKR', 'sent', 'queued', $2)`,
      [scope.orgId, new Date(clock + 30_000)],
    );
    const w = worker();
    expect(await w.tick(jobs.takeBroadcast(scope.companyId)!.job)).toBe("waiting");
    expect((await db.query<{ wait_reason: string }>("select wait_reason from broadcasts")).rows[0]!.wait_reason).toBe("invoices");

    await db.query("update invoices set send_status = 'sent', sent_at = $1", [new Date(clock - 3600_000)]);
    wa.state = "offline";
    expect(await w.tick(jobs.takeBroadcast(scope.companyId)!.job)).toBe("waiting");
    expect((await db.query<{ wait_reason: string }>("select wait_reason from broadcasts")).rows[0]!.wait_reason).toBe("wa_offline");
    expect(wa.sent).toHaveLength(0);

    wa.state = "connected";
    expect(await drain(w, scope.companyId)).toEqual(["sent", "done"]);
  });

  it("sends the files with the message as the first file's caption", async () => {
    const scope = await setup();
    const pdf = Buffer.from("%PDF-1.4 price list");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const f1 = await startUpload(db, scope, { name: "Prices.pdf", size: pdf.length });
    await addPart(db, env, scope, f1.id, { index: 0, data: pdf.toString("base64") });
    const f2 = await startUpload(db, scope, { name: "offer.png", size: png.length });
    await addPart(db, env, scope, f2.id, { index: 0, data: png.toString("base64") });

    const { broadcastId } = await create(scope, {
      source: "excel",
      name: "Files",
      body: "New prices for {name}",
      recipients: people("+94771111111", "+94772222222"),
      fileIds: [f1.id, f2.id],
    });
    // The files stay while the broadcast is going, even past the usual clean-up time.
    await db.query("update send_files set created_at = created_at - interval '8 days'");
    expect(await sweepSendFiles(db)).toBe(0);

    await drain(worker(), scope.companyId);
    expect(wa.sent.map((s) => [s.jid, s.content.fileName ?? "image", s.content.caption ?? null])).toEqual([
      ["94771111111@s.whatsapp.net", "Prices.pdf", "New prices for Nimal"],
      ["94771111111@s.whatsapp.net", "image", null],
      ["94772222222@s.whatsapp.net", "Prices.pdf", "New prices for Customer"],
      ["94772222222@s.whatsapp.net", "image", null],
    ]);
    expect((await getBroadcast(db, scope, broadcastId)).status).toBe("done");
    expect((await db.query("select 1 from send_files")).rows).toHaveLength(0); // released when done
  });

  it("pauses after failures in a row, and when WhatsApp limits the number", async () => {
    const scope = await setup();
    const { broadcastId } = await create(scope, {
      source: "excel",
      name: "F",
      body: "Hi",
      recipients: people("+94771111111", "+94772222222", "+94773333333"),
    });
    wa.failNext = [new Error("boom"), new Error("boom")];
    const w = worker();
    expect(await drain(w, scope.companyId)).toEqual(["failed", "paused"]);
    expect(await getBroadcast(db, scope, broadcastId)).toMatchObject({
      status: "paused",
      pauseReason: "2 messages in a row failed. Check WhatsApp on the phone, then resume.",
      counts: { failed: 2, pending: 1 },
    });

    await resume(scope, broadcastId);
    wa.failNext = [Object.assign(new Error("rate-overlimit"), { data: 429 })];
    expect(await drain(w, scope.companyId)).toEqual(["waiting", "paused"]); // first waits out the break set by the failures
    expect(await getBroadcast(db, scope, broadcastId)).toMatchObject({ status: "paused", counts: { pending: 1 } });
    expect((await getBroadcast(db, scope, broadcastId)).pauseReason).toMatch(/limiting messages/);
  });

  it("saves STOP replies and skips the number from then on", async () => {
    const scope = await setup();
    const { broadcastId } = await create(scope, {
      source: "excel",
      name: "S",
      body: "Hi",
      recipients: people("+94771111111", "+94772222222"),
    });
    const w = worker();
    wa.onIncomingText!(scope.companyId, "+94772222222", "STOP");
    wa.onIncomingText!(scope.companyId, "+94771111111", "thanks");
    await new Promise((r) => setTimeout(r, 50));
    expect((await db.query("select phone_e164 from wa_opt_outs")).rows).toEqual([{ phone_e164: "+94772222222" }]);
    await drain(w, scope.companyId);
    expect((await recipients(broadcastId)).map((r) => [r.status, r.skip_reason])).toEqual([
      ["sent", null],
      ["skipped", "opted_out"],
    ]);
  });

  it("tracks delivery receipts, and pause / resume / cancel", async () => {
    const scope = await setup();
    const { broadcastId } = await create(scope, {
      source: "excel",
      name: "R",
      body: "Hi",
      recipients: people("+94771111111", "+94772222222", "+94773333333"),
    });
    const w = worker();
    expect(await w.tick(jobs.takeBroadcast(scope.companyId)!.job)).toBe("sent");
    expect(await applyReceipt(db, scope.companyId, "BMSG1", "delivered")).toBe(true);
    expect(await applyReceipt(db, scope.companyId, "BMSG1", "read")).toBe(true);
    expect(await applyReceipt(db, scope.companyId, "BMSG1", "delivered")).toBe(true); // never backwards
    expect((await recipients(broadcastId))[0]!.status).toBe("read");

    await pauseBroadcast(db, scope, broadcastId);
    expect(await drain(w, scope.companyId)).toEqual(["idle"]);
    await expect(pauseBroadcast(db, scope, broadcastId)).rejects.toMatchObject({ status: 409 });
    await resume(scope, broadcastId);
    expect(jobs.broadcasts).toHaveLength(1);
    await cancelBroadcast(db, scope, broadcastId);
    expect(await getBroadcast(db, scope, broadcastId)).toMatchObject({ status: "cancelled", counts: { read: 1, skipped: 2 } });
    expect(await drain(w, scope.companyId)).toEqual(["idle"]);

    // Another organization can't see or change it.
    const other = await setup();
    await expect(getBroadcast(db, other, broadcastId)).rejects.toMatchObject({ status: 404 });
    await expect(cancelBroadcast(db, other, broadcastId)).rejects.toMatchObject({ status: 404 });
  });

  it("marks a message stuck in sending as failed and re-queues companies with a broadcast going", async () => {
    const scope = await setup();
    const { broadcastId } = await create(scope, {
      source: "excel",
      name: "Stuck",
      body: "Hi",
      recipients: people("+94771111111", "+94772222222"),
    });
    jobs.takeBroadcast(scope.companyId); // the job was lost
    await db.query("alter table broadcast_recipients disable trigger broadcast_recipients_updated_at");
    await db.query(
      "update broadcast_recipients set status = 'sending', updated_at = now() - interval '1 hour' where broadcast_id = $1 and position = 1",
      [broadcastId],
    );
    expect(await recoverStuckBroadcasts(db, jobs)).toBe(1);
    expect((await recipients(broadcastId))[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/interrupted/) });
    expect(jobs.broadcasts.map((b) => b.job.companyId)).toEqual([scope.companyId]);
  });
});
