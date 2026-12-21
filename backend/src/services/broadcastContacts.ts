import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import type { BroadcastRecipientInput, BroadcastScope } from "./broadcast.js";
import { MAX_RECIPIENTS } from "./broadcast.js";
import type { ContactType } from "./contactSync.js";
import type { JobQueue } from "./queue.js";
import { getSyncStatus, requestSync, type SyncStatus } from "./sync.js";
import { CHECK_MAX_AGE_DAYS } from "./waCheck.js";

/**
 * Zoho customers and vendors on the Broadcast page: turning contacts on (they then come with every
 * sync), the list with each number's WhatsApp status, and turning a selection into recipients.
 */

export type ContactTypeFilter = ContactType | "all";
/** yes / no = checked on WhatsApp (in the last 30 days); unknown = not checked yet. */
export type WaFilter = "any" | "yes" | "no" | "unknown";

export interface ContactsStatus {
  enabled: boolean;
  syncedAt: string | null;
  sync: SyncStatus;
  counts: { customers: number; vendors: number; withNumber: number };
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function contactsStatus(db: Db, scope: BroadcastScope): Promise<ContactsStatus> {
  const [{ rows }, { rows: n }, sync] = await Promise.all([
    db.query<{ contacts_enabled: boolean; contacts_synced_at: Date | null }>(
      "select contacts_enabled, contacts_synced_at from zoho_orgs where id = $1 and company_id = $2",
      [scope.orgId, scope.companyId],
    ),
    db.query<{ customers: number; vendors: number; with_number: number }>(
      `select count(*) filter (where contact_type = 'customer')::int as customers,
              count(*) filter (where contact_type = 'vendor')::int as vendors,
              count(*) filter (where phone_status = 'ok')::int as with_number
         from zoho_contacts where org_id = $1 and removed_at is null and active`,
      [scope.orgId],
    ),
    getSyncStatus(db, scope.orgId),
  ]);
  return {
    enabled: Boolean(rows[0]?.contacts_enabled),
    syncedAt: iso(rows[0]?.contacts_synced_at ?? null),
    sync,
    counts: { customers: n[0]?.customers ?? 0, vendors: n[0]?.vendors ?? 0, withNumber: n[0]?.with_number ?? 0 },
  };
}

/** Turns contacts on for the organization and starts a sync that loads them. */
export async function loadContacts(db: Db, jobs: Pick<JobQueue, "enqueueSync">, scope: BroadcastScope): Promise<ContactsStatus> {
  await db.query("update zoho_orgs set contacts_enabled = true where id = $1 and company_id = $2", [scope.orgId, scope.companyId]);
  await requestSync(db, jobs, scope.orgId);
  return contactsStatus(db, scope);
}

export interface ContactQuery {
  type: ContactTypeFilter;
  q?: string;
  wa: WaFilter;
}

export interface ContactView {
  id: string;
  type: ContactType;
  name: string;
  companyName: string | null;
  phone: string | null;
  phoneStatus: "ok" | "missing" | "invalid";
  /** null = not checked yet. */
  onWhatsApp: boolean | null;
  optedOut: boolean;
}

/** Where clause + params for the list and for "select all": active contacts of the organization. */
function contactWhere(scope: BroadcastScope, f: ContactQuery): { sql: string; params: unknown[] } {
  const params: unknown[] = [scope.orgId, scope.companyId, CHECK_MAX_AGE_DAYS];
  let sql = "c.org_id = $1 and c.removed_at is null and c.active";
  if (f.type !== "all") {
    params.push(f.type);
    sql += ` and c.contact_type = $${params.length}`;
  }
  const q = f.q?.trim();
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const p = `$${params.length}`;
    sql += ` and (c.name ilike ${p} or c.company_name ilike ${p} or c.phone_e164 ilike ${p} or c.phone_raw ilike ${p})`;
  }
  if (f.wa === "yes") sql += " and w.on_whatsapp is true";
  else if (f.wa === "no") sql += " and w.on_whatsapp is false";
  else if (f.wa === "unknown") sql += " and c.phone_status = 'ok' and w.on_whatsapp is null";
  return { sql, params };
}

const FROM = `
  from zoho_contacts c
  left join wa_number_checks w
    on w.company_id = $2 and w.phone_e164 = c.phone_e164 and w.checked_at > now() - make_interval(days => $3)
  left join wa_opt_outs o on o.company_id = $2 and o.phone_e164 = c.phone_e164`;

export async function listContacts(
  db: Db,
  scope: BroadcastScope,
  f: ContactQuery & { page: number; pageSize: number },
): Promise<{ items: ContactView[]; total: number; page: number; pageSize: number }> {
  const { sql, params } = contactWhere(scope, f);
  const { rows: t } = await db.query<{ n: number }>(`select count(*)::int as n ${FROM} where ${sql}`, params);
  const { rows } = await db.query<{
    id: string;
    contact_type: ContactType;
    name: string;
    company_name: string | null;
    phone_e164: string | null;
    phone_raw: string | null;
    phone_status: ContactView["phoneStatus"];
    on_whatsapp: boolean | null;
    opted_out: boolean;
  }>(
    `select c.id, c.contact_type, c.name, c.company_name, c.phone_e164, c.phone_raw, c.phone_status, w.on_whatsapp,
            (o.phone_e164 is not null) as opted_out
       ${FROM} where ${sql}
      order by lower(c.name), c.id
      limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`,
    params,
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      type: r.contact_type,
      name: r.name,
      companyName: r.company_name,
      phone: r.phone_e164 ?? r.phone_raw,
      phoneStatus: r.phone_status,
      onWhatsApp: r.phone_status === "ok" ? r.on_whatsapp : null,
      optedOut: r.opted_out,
    })),
    total: t[0]?.n ?? 0,
    page: f.page,
    pageSize: f.pageSize,
  };
}

/**
 * The chosen contacts as broadcast recipients: the ids given, or everything matching the filter.
 * Contacts without a usable mobile number are left out (counted in `noNumber`).
 */
export async function contactRecipients(
  db: Db,
  scope: BroadcastScope,
  pick: { contactIds: string[] } | { all: ContactQuery },
): Promise<{ recipients: BroadcastRecipientInput[]; noNumber: number }> {
  let where: { sql: string; params: unknown[] };
  if ("all" in pick) {
    where = contactWhere(scope, pick.all);
  } else {
    if (!pick.contactIds.length) throw new HttpError(400, "Choose at least one contact.", { field: "contactIds" });
    where = contactWhere(scope, { type: "all", wa: "any" });
    where.params.push(pick.contactIds);
    where.sql += ` and c.id = any($${where.params.length}::uuid[])`;
  }
  const { rows } = await db.query<{ zoho_contact_id: string; name: string; phone_e164: string | null; phone_status: string }>(
    `select c.zoho_contact_id, c.name, c.phone_e164, c.phone_status ${FROM} where ${where.sql}
      order by lower(c.name), c.id limit ${MAX_RECIPIENTS + 1}`,
    where.params,
  );
  if (rows.length > MAX_RECIPIENTS) {
    throw new HttpError(400, `A broadcast can go to at most ${MAX_RECIPIENTS} numbers. Narrow the selection.`, { field: "recipients" });
  }
  const usable = rows.filter((r) => r.phone_status === "ok" && r.phone_e164);
  if (!usable.length) throw new HttpError(400, "None of the chosen contacts has a mobile number in Zoho Books.", { field: "recipients" });
  return {
    recipients: usable.map((r) => ({ phone: r.phone_e164!, name: r.name, zohoContactId: r.zoho_contact_id })),
    noNumber: rows.length - usable.length,
  };
}
