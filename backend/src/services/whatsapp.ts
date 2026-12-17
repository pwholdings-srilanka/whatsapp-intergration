import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { formatDay, formatMoney } from "../lib/format.js";
import { invoiceValues, renderTemplate, SAMPLE_INVOICE } from "../lib/messageTemplate.js";
import { normalizePhone } from "../lib/phone.js";
import { samplePdf } from "../lib/samplePdf.js";
import { getWaRow } from "../repos/companySettings.js";
import { defaultTemplate } from "../repos/messageTemplates.js";
import type { WaSessions, WaState } from "./waSessions.js";

/** What the company sees on Settings → WhatsApp (polled while a QR code is shown). */
export interface WhatsAppStatus {
  state: WaState;
  /** PNG data URL, only while waiting for a scan. */
  qr: string | null;
  qrExpired: boolean;
  phone: string | null;
  profileName: string | null;
  linkedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function getWhatsApp(db: Db, wa: WaSessions, companyId: string): Promise<WhatsAppStatus> {
  const [r, live] = await Promise.all([getWaRow(db, companyId), wa.live(companyId)]);
  const linked = live.state !== "not_linked";
  return {
    state: live.state,
    qr: live.qr,
    qrExpired: live.qrExpired,
    phone: linked ? r.wa_display_number : null,
    profileName: linked ? r.wa_profile_name : null,
    linkedAt: linked ? iso(r.wa_connected_at) : null,
    // A message from a session that ended (e.g. logged out on the phone) stays until the next link.
    lastError: live.state === "connected" ? null : r.wa_last_error,
    lastErrorAt: live.state === "connected" ? null : iso(r.wa_last_error_at),
  };
}

/** Short summary for the top bar. */
export async function whatsAppSummary(db: Db, wa: WaSessions, companyId: string) {
  const s = await getWhatsApp(db, wa, companyId);
  return { state: s.state, phone: s.phone, lastError: s.lastError };
}

// ── test message (rate limited per company) ──────────────────────────────────
// In-memory window: fine for the single API process the WhatsApp link needs.
const testLog = new Map<string, number[]>();
const HOUR = 3600_000;

function takeTestSlot(companyId: string, perHour: number) {
  const now = Date.now();
  const recent = (testLog.get(companyId) ?? []).filter((t) => now - t < HOUR);
  if (recent.length >= perHour) {
    const retryAfterSeconds = Math.ceil((recent[0]! + HOUR - now) / 1000);
    throw new HttpError(429, `You can send ${perHour} test messages an hour. Try again later.`, { retryAfterSeconds });
  }
  recent.push(now);
  testLog.set(companyId, recent);
}

/**
 * Sends the default message template of the organization being viewed, filled with a sample
 * invoice, plus a sample PDF, to one number: the same message shape real invoices use.
 * `senderName` fills {company} (the organization's name, as real sends do).
 */
export async function sendTestMessage(
  db: Db,
  env: Env,
  wa: WaSessions,
  scope: { companyId: string; orgId: string },
  senderName: string,
  rawTo: string,
) {
  const { companyId } = scope;
  const r = await getWaRow(db, companyId);
  const to = normalizePhone(rawTo, r.default_country);
  if (to.status !== "ok") throw new HttpError(400, "Enter a valid mobile number, e.g. +94 77 123 4567.", { field: "to" });

  const jid = await wa.lookup(companyId, to.e164!); // also checks that WhatsApp is connected
  if (!jid) throw new HttpError(400, "This number isn't on WhatsApp.", { field: "to" });
  takeTestSlot(companyId, env.WA_TEST_MESSAGES_PER_HOUR);

  const template = await defaultTemplate(db, scope.orgId);
  const s = { ...SAMPLE_INVOICE, currency: r.currency };
  const caption = renderTemplate(template.body, invoiceValues(s, senderName));
  const pdf = samplePdf([
    "TEST INVOICE",
    `Invoice ${s.number}`,
    `Customer: ${s.customer}`,
    `Amount: ${formatMoney(s.total, s.currency)}`,
    `Due: ${formatDay(s.dueDate!)}`,
    "This is a test document sent from the invoice portal.",
  ]);
  const messageId = await wa.send(companyId, jid, {
    document: Buffer.from(pdf),
    mimetype: "application/pdf",
    fileName: `Invoice-${s.number}.pdf`,
    caption,
  });
  return { messageId, template: template.name };
}
