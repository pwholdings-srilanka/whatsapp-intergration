import type { Db } from "../db/db.js";
import type { WaSessions } from "./waSessions.js";

/**
 * Which numbers use WhatsApp, for broadcasts. Answers are kept in wa_number_checks for
 * CHECK_MAX_AGE_DAYS, so a number is not asked about again and again (each question to WhatsApp is
 * traffic from the company's number). New numbers are asked in small groups, a moment apart.
 */

export const CHECK_MAX_AGE_DAYS = 30;
/** Numbers per question to WhatsApp. */
export const CHECK_CHUNK = 20;
/** Pause between two questions, in ms (plus up to the same again at random). */
export const CHECK_PAUSE_MS = 1500;

export interface CheckDeps {
  sleep?: (ms: number) => Promise<void>;
  rand?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The saved answers that are still fresh. */
export async function cachedChecks(db: Db, companyId: string, phones: string[]): Promise<Map<string, boolean>> {
  if (!phones.length) return new Map();
  const { rows } = await db.query<{ phone_e164: string; on_whatsapp: boolean }>(
    `select phone_e164, on_whatsapp from wa_number_checks
      where company_id = $1 and phone_e164 = any($2::text[]) and checked_at > now() - make_interval(days => $3)`,
    [companyId, phones, CHECK_MAX_AGE_DAYS],
  );
  return new Map(rows.map((r) => [r.phone_e164, r.on_whatsapp]));
}

/**
 * Whether each number (E.164) uses WhatsApp: saved answers first, then WhatsApp for the rest.
 * Needs WhatsApp connected for numbers not checked recently (throws HttpError wa_not_connected).
 */
export async function checkNumbers(
  db: Db,
  wa: Pick<WaSessions, "lookupMany">,
  companyId: string,
  phones: string[],
  deps: CheckDeps = {},
): Promise<Map<string, boolean>> {
  const sleep = deps.sleep ?? realSleep;
  const rand = deps.rand ?? Math.random;
  const unique = [...new Set(phones)];
  const out = await cachedChecks(db, companyId, unique);
  const todo = unique.filter((p) => !out.has(p));

  for (let i = 0; i < todo.length; i += CHECK_CHUNK) {
    if (i > 0) await sleep(CHECK_PAUSE_MS + Math.floor(rand() * CHECK_PAUSE_MS));
    const chunk = todo.slice(i, i + CHECK_CHUNK);
    const found = await wa.lookupMany(companyId, chunk);
    await db.query(
      `insert into wa_number_checks (company_id, phone_e164, on_whatsapp, checked_at)
       select $1, c.phone, c.ok, now() from jsonb_to_recordset($2::jsonb) as c(phone text, ok boolean)
       on conflict (company_id, phone_e164) do update set on_whatsapp = excluded.on_whatsapp, checked_at = excluded.checked_at`,
      [companyId, JSON.stringify(chunk.map((p) => ({ phone: p, ok: found.get(p) === true })))],
    );
    for (const p of chunk) out.set(p, found.get(p) === true);
  }
  return out;
}
