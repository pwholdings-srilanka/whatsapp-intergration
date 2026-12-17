/**
 * A WhatsApp number typed in the send window for ONE send (Send to another number).
 *
 * It is kept only in this process's memory: never in the database, never in the job queue (pg-boss
 * saves job data in the database, so the job only carries a flag), never in Zoho Books and never in
 * logs. It is forgotten as soon as the send is sent, fails, or is undone, and at the latest a few
 * hours after its planned time. If the API restarts before the send goes out, the number is gone and
 * the send fails with a plain reason: it is never sent to the saved number instead.
 *
 * Works because exactly one API instance runs (see DEPLOY.md): the WhatsApp link lives there too.
 */

const KEEP_AFTER_PLANNED_MS = 3 * 60 * 60 * 1000;

const held = new Map<string, { phone: string; until: number }>();
const key = (companyId: string, batchId: string, rowId: string) => `${companyId}:${batchId}:${rowId}`;

function sweep(now: number) {
  for (const [k, v] of held) if (v.until < now) held.delete(k);
}

/** Holds `phone` (E.164) for the send of `rowId` in `batchId`, planned for `plannedAt`. */
export function holdTypedNumber(companyId: string, batchId: string, rowId: string, phone: string, plannedAt: Date, now = Date.now()) {
  sweep(now);
  held.set(key(companyId, batchId, rowId), { phone, until: plannedAt.getTime() + KEEP_AFTER_PLANNED_MS });
}

/** The held number, or null when it was never held, has expired, or was lost in a restart. */
export function typedNumber(companyId: string, batchId: string, rowId: string, now = Date.now()): string | null {
  const v = held.get(key(companyId, batchId, rowId));
  if (!v) return null;
  if (v.until < now) {
    held.delete(key(companyId, batchId, rowId));
    return null;
  }
  return v.phone;
}

export function forgetTypedNumber(companyId: string, batchId: string, rowId: string) {
  held.delete(key(companyId, batchId, rowId));
}

/** For tests. */
export const typedNumbersHeld = () => held.size;
