import type { Db } from "../db/db.js";
import { normalizePhone } from "../lib/phone.js";
import { parseZohoTime, type ZohoBooksClient, type ZohoContactPhone } from "../lib/zohoBooks.js";

/**
 * Zoho customers and vendors → zoho_contacts, for broadcasts. Part of the organization's sync,
 * only when the organization turned contacts on (Broadcast page). Zoho lists contacts newest
 * change first, so an incremental run stops at the first contact older than `since`; a full run
 * reads them all and marks the ones Zoho no longer returns as removed.
 */

export type ContactType = "customer" | "vendor";
export const CONTACT_TYPES: readonly ContactType[] = ["customer", "vendor"];

export interface ContactCounts {
  full: boolean;
  fetched: number;
  saved: number;
  removed: number;
}

export interface ContactSyncInput {
  db: Db;
  orgId: string;
  companyId: string;
  country: string;
  client: Pick<ZohoBooksClient, "listContacts">;
  runStart: Date;
  /** null = a full sync. */
  since: Date | null;
}

export async function syncContacts(input: ContactSyncInput): Promise<ContactCounts> {
  const { db, orgId, since } = input;
  const counts: ContactCounts = { full: since === null, fetched: 0, saved: 0, removed: 0 };
  for (const type of CONTACT_TYPES) {
    for (let page = 1; ; page++) {
      const r = await input.client.listContacts(page, type);
      counts.fetched += r.contacts.length;
      const changed = since
        ? r.contacts.filter((c) => (parseZohoTime(c.last_modified_time)?.getTime() ?? Infinity) >= since.getTime())
        : r.contacts;
      if (changed.length) counts.saved += await saveContacts(input, type, changed);
      if (!r.hasMore || changed.length < r.contacts.length) break;
    }
  }
  if (since === null) {
    const { rows } = await db.query(
      `update zoho_contacts set removed_at = now()
        where org_id = $1 and removed_at is null and synced_at < $2
        returning id`,
      [orgId, input.runStart],
    );
    counts.removed = rows.length;
  }
  return counts;
}

async function saveContacts(input: ContactSyncInput, type: ContactType, contacts: ZohoContactPhone[]): Promise<number> {
  const recs = contacts.map((c) => {
    const p = normalizePhone(c.phone, input.country);
    const name = (c.contact_name ?? c.company_name ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || `Contact ${c.contact_id}`;
    return {
      id: c.contact_id.slice(0, 40),
      name,
      company: c.company_name?.trim().slice(0, 200) || null,
      raw: c.phone,
      e164: p.e164,
      status: p.status,
      active: c.status !== "inactive",
      modified: parseZohoTime(c.last_modified_time)?.toISOString() ?? null,
    };
  });
  const { rows } = await input.db.query(
    `insert into zoho_contacts (org_id, company_id, zoho_contact_id, contact_type, name, company_name, phone_raw, phone_e164,
                                phone_status, active, zoho_last_modified, synced_at, removed_at)
     select $1, $2, r.id, $3, r.name, r.company, r.raw, r.e164, r.status, r.active, r.modified, now(), null
       from jsonb_to_recordset($4::jsonb) as r(id text, name text, company text, raw text, e164 text, status text, active boolean, modified timestamptz)
     on conflict (org_id, zoho_contact_id) do update
        set contact_type = excluded.contact_type, name = excluded.name, company_name = excluded.company_name,
            phone_raw = excluded.phone_raw, phone_e164 = excluded.phone_e164, phone_status = excluded.phone_status,
            active = excluded.active, zoho_last_modified = excluded.zoho_last_modified, synced_at = now(), removed_at = null
     returning id`,
    [input.orgId, input.companyId, type, JSON.stringify(recs)],
  );
  return rows.length;
}
