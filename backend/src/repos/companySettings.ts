import type { Db } from "../db/db.js";
import { notFound } from "../lib/errors.js";

/**
 * Company-scoped access to company_settings. Every function takes the company id
 * from the caller's session as its first argument (never from the request).
 */

export type WaRow = {
  wa_display_number: string | null;
  wa_profile_name: string | null;
  wa_connected_at: Date | null;
  wa_last_error: string | null;
  wa_last_error_at: Date | null;
  default_country: string;
  currency: string;
};

export async function getWaRow(db: Db, companyId: string): Promise<WaRow> {
  const { rows } = await db.query<WaRow>(
    `select wa_display_number, wa_profile_name, wa_connected_at, wa_last_error, wa_last_error_at, default_country, currency
       from company_settings where company_id = $1`,
    [companyId],
  );
  if (!rows[0]) throw notFound("Company not found.");
  return rows[0];
}

/** Columns a caller may update; the SQL is built only from these fixed names. */
const WA_WRITABLE = ["wa_display_number", "wa_profile_name", "wa_connected_at", "wa_last_error", "wa_last_error_at"] as const;
export type WaPatch = Partial<Record<(typeof WA_WRITABLE)[number], string | Date | null>>;

export async function updateWa(db: Db, companyId: string, patch: WaPatch): Promise<void> {
  const keys = (Object.keys(patch) as (keyof WaPatch)[]).filter((k) => (WA_WRITABLE as readonly string[]).includes(k));
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  await db.query(`update company_settings set ${sets} where company_id = $1`, [companyId, ...keys.map((k) => patch[k] ?? null)]);
}

/** The phone is linked and online. "Linked since" keeps the first time it was linked. */
export async function markWaConnected(db: Db, companyId: string, phone: string | null, profileName: string | null) {
  await db.query(
    `update company_settings
        set wa_display_number = $2, wa_profile_name = $3, wa_connected_at = coalesce(wa_connected_at, now()),
            wa_last_error = null, wa_last_error_at = null
      where company_id = $1`,
    [companyId, phone, profileName?.slice(0, 200) ?? null],
  );
}

// ── sync preferences ─────────────────────────────────────────────────────────
// Auto-sync and the statuses belong to the organization; the default country to the company
// (it reads every organization's phone numbers).
export type SyncRow = {
  sync_auto: boolean;
  sync_statuses: string[];
  default_country: string;
  zoho_last_synced_at: Date | null;
  last_sync_error: string | null;
};

export async function getSyncRow(db: Db, orgId: string): Promise<SyncRow> {
  const { rows } = await db.query<SyncRow>(
    `select o.sync_auto, o.sync_statuses, s.default_country, o.zoho_last_synced_at, o.last_sync_error
       from zoho_orgs o join company_settings s on s.company_id = o.company_id where o.id = $1`,
    [orgId],
  );
  if (!rows[0]) throw notFound("Organization not found.");
  return rows[0];
}

/**
 * Gives the company's other organizations this organization's automatic-sync choice and invoice
 * statuses. One whose statuses change gets a full sync next time. Returns how many were updated.
 */
export async function copySyncChoices(db: Db, companyId: string, fromOrgId: string): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `update zoho_orgs o
        set zoho_full_synced_at = case when o.sync_statuses is distinct from src.sync_statuses then null else o.zoho_full_synced_at end,
            sync_auto = src.sync_auto, sync_statuses = src.sync_statuses
       from zoho_orgs src
      where src.id = $2 and src.company_id = $1 and o.company_id = $1 and o.id <> src.id
      returning o.id`,
    [companyId, fromOrgId],
  );
  return rows.length;
}

export async function updateSyncRow(db: Db, orgId: string, p: { auto: boolean; statuses: string[]; defaultCountry: string }) {
  // Other statuses: this organization's next sync is a full one. Another country: every
  // organization of the company re-reads and re-normalizes its numbers.
  await db.tx(async (t) => {
    await t.query(
      `update zoho_orgs
          set zoho_full_synced_at = case when sync_statuses is distinct from $3::text[] then null else zoho_full_synced_at end,
              sync_auto = $2, sync_statuses = $3
        where id = $1`,
      [orgId, p.auto, p.statuses],
    );
    const { rows } = await t.query<{ company_id: string }>(
      `update company_settings s set default_country = $2
         from zoho_orgs o
        where o.id = $1 and s.company_id = o.company_id and s.default_country <> $2
        returning s.company_id`,
      [orgId, p.defaultCountry],
    );
    if (rows[0]) await t.query("update zoho_orgs set zoho_full_synced_at = null where company_id = $1", [rows[0].company_id]);
  });
}
