import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { ADAPTERS, DOC_TYPES, type DocType } from "../zoho/modules/index.js";
import { docStates, scopeMissing } from "./documentSync.js";
import type { JobQueue } from "./queue.js";
import { requestSync } from "./sync.js";

/** Settings → Sync: what each type is, whether it's on, and how its sync went. */
export async function getDocumentSettings(db: Db, orgId: string) {
  const { rows } = await db.query<{ doc_settings: unknown; zoho_scopes: string[] | null; connected: boolean }>(
    `select doc_settings, zoho_scopes, (zoho_refresh_token_enc is not null and zoho_connected_at is not null) as connected
       from zoho_orgs where id = $1`,
    [orgId],
  );
  const r = rows[0];
  if (!r) throw new HttpError(404, "Organization not found.");
  const { rows: counts } = await db.query<{ doc_type: DocType; n: number }>(
    "select doc_type, count(*)::int as n from documents where org_id = $1 and removed_at is null group by doc_type",
    [orgId],
  );
  const n = new Map(counts.map((c) => [c.doc_type, c.n]));
  const states = docStates(r.doc_settings);
  return {
    zohoConnected: r.connected,
    types: DOC_TYPES.map((t) => {
      const a = ADAPTERS[t];
      const s = states[t];
      return {
        type: t,
        label: a.label,
        plural: a.plural,
        partyType: a.partyType,
        statusOptions: a.statuses ?? [],
        enabled: s.enabled,
        statuses: s.statuses,
        lastSyncedAt: s.lastSyncedAt,
        lastError: s.lastError,
        needsReconnect: r.connected && (s.needsReconnect || scopeMissing(r.zoho_scopes, t)),
        count: n.get(t) ?? 0,
      };
    }),
  };
}

export type DocumentSettingsInput = Partial<Record<DocType, { enabled: boolean; statuses?: string[] }>>;

/**
 * Saves the types' switches and statuses. A type turned on, or with other statuses, gets a full
 * sync next time; when something was turned on, a sync starts now (if Zoho is connected).
 */
export async function updateDocumentSettings(db: Db, jobs: Pick<JobQueue, "enqueueSync">, orgId: string, input: DocumentSettingsInput) {
  await saveDocumentSettings(db, jobs, orgId, input);
  return getDocumentSettings(db, orgId);
}

/** The switches and statuses of one organization, as input for another. */
export function documentSettingsInput(raw: unknown): DocumentSettingsInput {
  const states = docStates(raw);
  return Object.fromEntries(DOC_TYPES.map((t) => [t, { enabled: states[t].enabled, statuses: states[t].statuses }]));
}

async function saveDocumentSettings(db: Db, jobs: Pick<JobQueue, "enqueueSync">, orgId: string, input: DocumentSettingsInput) {
  const { rows } = await db.query<{ doc_settings: unknown; connected: boolean }>(
    `select doc_settings, (zoho_refresh_token_enc is not null and zoho_connected_at is not null) as connected
       from zoho_orgs where id = $1`,
    [orgId],
  );
  if (!rows[0]) throw new HttpError(404, "Organization not found.");
  const before = docStates(rows[0].doc_settings);
  let turnedOn = false;
  const patch: Partial<Record<DocType, Record<string, unknown>>> = {};
  for (const t of DOC_TYPES) {
    const want = input[t];
    if (!want) continue;
    const a = ADAPTERS[t];
    const allowed = new Set((a.statuses ?? []).map((o) => o.value));
    const statuses = a.statuses ? [...new Set((want.statuses ?? before[t].statuses).filter((s) => allowed.has(s)))] : [];
    if (want.enabled && a.statuses && !statuses.length) {
      throw new HttpError(400, `Choose at least one status for ${a.plural.toLowerCase()}.`, { field: `${t}.statuses` });
    }
    const changed = want.enabled && (!before[t].enabled || statuses.join() !== before[t].statuses.join());
    if (want.enabled && !before[t].enabled) turnedOn = true;
    patch[t] = {
      enabled: want.enabled,
      statuses,
      ...(changed ? { lastFullSyncedAt: null } : {}),
      ...(!want.enabled ? { lastError: null } : {}),
    };
  }
  // One statement: each type's object is merged, so a sync writing its own fields meanwhile isn't lost.
  await db.query(
    `update zoho_orgs
        set doc_settings = doc_settings || coalesce(
              (select jsonb_object_agg(k, coalesce(doc_settings -> k, '{}'::jsonb) || v) from jsonb_each($2::jsonb) as e(k, v)),
              '{}'::jsonb)
      where id = $1`,
    [orgId, JSON.stringify(patch)],
  );
  if (turnedOn && rows[0].connected) {
    await requestSync(db, jobs, orgId).catch(() => {}); // the settings are saved either way
  }
}

/**
 * Gives other organizations of the company the same document switches and statuses as this one
 * (each keeps its own sync progress). Defaults to every other organization of the company.
 * Returns how many were updated.
 */
export async function copyDocumentSettings(
  db: Db,
  jobs: Pick<JobQueue, "enqueueSync">,
  companyId: string,
  fromOrgId: string,
  toOrgIds?: string[],
) {
  const { rows } = await db.query<{ doc_settings: unknown }>("select doc_settings from zoho_orgs where id = $1 and company_id = $2", [
    fromOrgId,
    companyId,
  ]);
  if (!rows[0]) throw new HttpError(404, "Organization not found.");
  const input = documentSettingsInput(rows[0].doc_settings);
  const { rows: targets } = await db.query<{ id: string }>(
    `select id from zoho_orgs where company_id = $1 and id <> $2 ${toOrgIds ? "and id = any($3::uuid[])" : ""}`,
    toOrgIds ? [companyId, fromOrgId, toOrgIds] : [companyId, fromOrgId],
  );
  await Promise.all(targets.map((t) => saveDocumentSettings(db, jobs, t.id, input)));
  return targets.length;
}
