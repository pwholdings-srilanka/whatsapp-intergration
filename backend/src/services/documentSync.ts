import type { Db } from "../db/db.js";
import { normalizePhone } from "../lib/phone.js";
import { ZOHO_DOC_SCOPES } from "../lib/zoho.js";
import { ZohoApiError, ZohoAuthError, ZohoBooksClient, ZohoLimitError, ZohoNotFoundError, parseZohoTime } from "../lib/zohoBooks.js";
import { ADAPTERS, DOC_TYPES, type DocAdapter, type DocRow, type DocType } from "../zoho/modules/index.js";

/**
 * Zoho → portal sync for quotations, sales orders, purchase orders and payments, run inside the
 * company's `zoho.sync` job right after its invoices (same client, so the same per-organization
 * rate limiter and token).
 *
 *  - Only the types the company turned on in Settings → Sync, and only the chosen statuses.
 *  - Full sync on the first run and once a day per type (also finds documents deleted in Zoho);
 *    otherwise incremental by last_modified_time with a 10-minute overlap. Payments have no such
 *    filter: the newest pages are read until a page brings nothing new.
 *  - One type failing (a missing scope, an API error) doesn't stop the others; a daily-limit
 *    error stops the rest cleanly. Each type keeps its own state in zoho_orgs.doc_settings.
 *  - Never changes a document's WhatsApp send status. Phones come from the shared contacts cache.
 */

export const DOC_OVERLAP_MS = 10 * 60_000;
export const DOC_FULL_SYNC_EVERY_MS = 24 * 60 * 60_000;
/** Single-record reads (to find a payment's customer) per type and run, to spare the API limit. */
export const MAX_RECORD_READS = 50;

export interface DocCounts {
  full: boolean;
  fetched: number;
  added: number;
  updated: number;
  removed: number;
}

export interface DocTypeState {
  enabled: boolean;
  statuses: string[];
  lastSyncedAt: string | null;
  lastFullSyncedAt: string | null;
  lastError: string | null;
  needsReconnect: boolean;
  counts: DocCounts | null;
}

/** Stored settings with defaults filled in (off, the adapter's default statuses). */
export function docStates(raw: unknown): Record<DocType, DocTypeState> {
  const src = raw && typeof raw === "object" ? (raw as Record<string, Partial<DocTypeState>>) : {};
  const out = {} as Record<DocType, DocTypeState>;
  for (const t of DOC_TYPES) {
    const a = ADAPTERS[t];
    const s = src[t] ?? {};
    const allowed = new Set((a.statuses ?? []).map((o) => o.value));
    const statuses = Array.isArray(s.statuses) ? s.statuses.filter((x) => allowed.has(x)) : [...a.defaultStatuses];
    out[t] = {
      enabled: s.enabled === true,
      statuses: a.statuses ? statuses : [],
      lastSyncedAt: typeof s.lastSyncedAt === "string" ? s.lastSyncedAt : null,
      lastFullSyncedAt: typeof s.lastFullSyncedAt === "string" ? s.lastFullSyncedAt : null,
      lastError: typeof s.lastError === "string" ? s.lastError : null,
      needsReconnect: s.needsReconnect === true,
      counts: s.counts ?? null,
    };
  }
  return out;
}

/** True when the company's Zoho connection wasn't granted this type's scope. */
export function scopeMissing(scopes: string[] | null, t: DocType): boolean {
  return !scopes || !scopes.includes(ZOHO_DOC_SCOPES[t]);
}

/** Saves part of one type's state (merged into the stored object). */
export async function patchDocState(db: Db, orgId: string, t: DocType, patch: Partial<DocTypeState>) {
  await db.query(
    `update zoho_orgs
        set doc_settings = jsonb_set(doc_settings, array[$2::text], coalesce(doc_settings -> $2::text, '{}'::jsonb) || $3::jsonb)
      where id = $1`,
    [orgId, t, JSON.stringify(patch)],
  );
}

const reconnectMessage = (a: DocAdapter) =>
  `Reconnect Zoho Books to allow ${a.plural.toLowerCase()}. Invoices keep working.`;

function errorMessage(err: unknown, a: DocAdapter): { message: string; reconnect: boolean } {
  if (err instanceof ZohoLimitError) {
    return err.kind === "daily"
      ? { message: "Zoho's daily API limit for your organization is used up. Sync will try again tomorrow.", reconnect: false }
      : { message: "Zoho is limiting requests right now. Sync will try again in a few minutes.", reconnect: false };
  }
  // Invoices synced a moment ago with the same token, so a refusal here is this module's scope.
  if (err instanceof ZohoAuthError) return { message: reconnectMessage(a), reconnect: true };
  if (err instanceof ZohoApiError || err instanceof ZohoNotFoundError) {
    return { message: `Zoho couldn't return your ${a.plural.toLowerCase()}. Sync will try again later.`, reconnect: false };
  }
  return { message: "The sync stopped because of an unexpected error. Try again.", reconnect: false };
}

interface Ctx {
  db: Db;
  orgId: string;
  country: string;
  client: ZohoBooksClient;
  runStart: Date;
  log?: { warn: (o: object, m: string) => void };
}

/**
 * Syncs every enabled document type. Returns the counts per type that ran. Errors are saved on
 * the type, never thrown (a daily-limit error stops the remaining types).
 */
export async function syncDocuments(
  ctx: Ctx & { scopes: string[] | null; settings: unknown },
): Promise<Partial<Record<DocType, DocCounts>>> {
  const states = docStates(ctx.settings);
  const done: Partial<Record<DocType, DocCounts>> = {};
  const enabled = DOC_TYPES.filter((t) => states[t].enabled);
  if (!enabled.length) return done;

  // Vendors' numbers aren't refreshed by the invoice sync (it reads customers only).
  if (enabled.some((t) => ADAPTERS[t].partyType === "vendor" && !scopeMissing(ctx.scopes, t))) {
    const lastVendorSync = enabled
      .filter((t) => ADAPTERS[t].partyType === "vendor")
      .map((t) => states[t].lastSyncedAt)
      .filter((x): x is string => !!x)
      .sort()[0];
    try {
      if (lastVendorSync) await refreshVendors(ctx, new Date(new Date(lastVendorSync).getTime() - DOC_OVERLAP_MS));
    } catch (err) {
      if (err instanceof ZohoLimitError && err.kind === "daily") {
        for (const t of enabled) await patchDocState(ctx.db, ctx.orgId, t, { lastError: errorMessage(err, ADAPTERS[t]).message });
        return done;
      }
      // A failed vendor refresh only delays a changed number; the documents still sync.
    }
  }

  for (const t of enabled) {
    const a = ADAPTERS[t];
    if (scopeMissing(ctx.scopes, t)) {
      await patchDocState(ctx.db, ctx.orgId, t, { needsReconnect: true, lastError: reconnectMessage(a) });
      continue;
    }
    try {
      done[t] = await syncType(ctx, a, states[t]);
    } catch (err) {
      const { message, reconnect } = errorMessage(err, a);
      await patchDocState(ctx.db, ctx.orgId, t, { lastError: message, needsReconnect: reconnect });
      ctx.log?.warn({ orgId: ctx.orgId, docType: t, error: (err as Error).name }, "document sync failed");
      if (err instanceof ZohoLimitError && err.kind === "daily") {
        for (const rest of enabled.slice(enabled.indexOf(t) + 1)) {
          await patchDocState(ctx.db, ctx.orgId, rest, { lastError: message });
        }
        break;
      }
    }
  }
  // Numbers changed in Zoho (refreshed into the cache by this or the invoice sync) reach the documents.
  await applyCachedPhones(ctx);
  return done;
}

async function syncType(ctx: Ctx, a: DocAdapter, st: DocTypeState): Promise<DocCounts> {
  const last = st.lastSyncedAt ? new Date(st.lastSyncedAt) : null;
  const lastFull = st.lastFullSyncedAt ? new Date(st.lastFullSyncedAt) : null;
  const full = !last || !lastFull || ctx.runStart.getTime() - lastFull.getTime() >= DOC_FULL_SYNC_EVERY_MS;
  const wanted = a.statuses ? new Set(st.statuses) : null;
  const counts: DocCounts = { full, fetched: 0, added: 0, updated: 0, removed: 0 };
  const budget = { records: MAX_RECORD_READS };

  const pages = async (f: { status?: string; modifiedSince?: Date }, stopWhenNothingNew = false) => {
    for (let page = 1; ; page++) {
      const r = await ctx.client.listModule(a.path, a.listKey, page, f);
      const fresh = await applyPage(ctx, a, r.items, wanted, counts, budget);
      if (!r.hasMore || (stopWhenNothingNew && fresh === 0)) break;
    }
  };

  if (full) {
    if (wanted) for (const status of wanted) await pages({ status });
    else await pages({});
    // Still in a synced status, but Zoho no longer returned it: deleted in Zoho.
    const { rows } = await ctx.db.query(
      `update documents set removed_at = now()
        where org_id = $1 and doc_type = $2 and removed_at is null and synced_at < $3
          and ($4::text[] is null or zoho_status = any($4::text[]))
        returning id`,
      [ctx.orgId, a.type, ctx.runStart, wanted ? [...wanted] : null],
    );
    counts.removed += rows.length;
  } else if (a.modifiedFilter) {
    await pages({ modifiedSince: new Date(last!.getTime() - DOC_OVERLAP_MS) });
  } else {
    await pages({}, true);
  }

  const at = ctx.runStart.toISOString();
  await patchDocState(ctx.db, ctx.orgId, a.type, {
    lastSyncedAt: at,
    ...(full ? { lastFullSyncedAt: at } : {}),
    lastError: null,
    needsReconnect: false,
    counts,
  });
  return counts;
}

const ROW_COLS = `zoho_id text, number text, reference text, contact_id text, contact_name text, name_known boolean,
                  total numeric, currency text, date date, due date, status text, mode text, modified timestamptz`;
const asJson = (rows: DocRow[]) =>
  JSON.stringify(
    rows.map((r) => ({
      zoho_id: r.zohoId,
      number: r.number,
      reference: r.reference,
      contact_id: r.contactId,
      contact_name: r.contactName,
      name_known: r.nameKnown,
      total: r.total,
      currency: r.currency,
      date: r.date,
      due: r.dueOrExpiry,
      status: r.status,
      mode: r.paymentMode,
      modified: parseZohoTime(r.lastModified)?.toISOString() ?? null,
    })),
  );

/** Applies one page. Returns how many of its documents weren't in the portal yet. */
async function applyPage(
  ctx: Ctx,
  a: DocAdapter,
  items: Record<string, unknown>[],
  wanted: Set<string> | null,
  counts: DocCounts,
  budget: { records: number },
): Promise<number> {
  const rows = items.map((i) => a.toRow(i)).filter((r): r is DocRow => !!r);
  if (!rows.length) return 0;
  counts.fetched += rows.length;

  const { rows: known } = await ctx.db.query<{ zoho_id: string; zoho_contact_id: string | null }>(
    "select zoho_id, zoho_contact_id from documents where org_id = $1 and doc_type = $2 and zoho_id = any($3)",
    [ctx.orgId, a.type, rows.map((r) => r.zohoId)],
  );
  const existing = new Map(known.map((k) => [k.zoho_id, k.zoho_contact_id]));
  const fresh = rows.filter((r) => !existing.has(r.zohoId)).length;

  const gone = rows.filter((r) => a.goneStatuses.includes(r.status));
  const live = rows.filter((r) => !a.goneStatuses.includes(r.status));
  const keep = live.filter((r) => !wanted || wanted.has(r.status));
  // Changed to a status the company doesn't sync: update it only if it's already here.
  const other = live.filter((r) => wanted && !wanted.has(r.status));

  if (gone.length) {
    const { rows: hidden } = await ctx.db.query(
      `update documents set zoho_status = r.status, removed_at = coalesce(removed_at, now()), synced_at = now()
         from jsonb_to_recordset($3::jsonb) as r(zoho_id text, status text)
        where org_id = $1 and doc_type = $2 and documents.zoho_id = r.zoho_id and removed_at is null
        returning id`,
      [ctx.orgId, a.type, JSON.stringify(gone.map((g) => ({ zoho_id: g.zohoId, status: g.status })))],
    );
    counts.removed += hidden.length;
  }

  if (keep.length) {
    // A list item without its contact (customer payments): read the record, within the budget.
    if (a.contactFromRecord) {
      for (const r of keep) {
        if (r.contactId || existing.get(r.zohoId) || budget.records <= 0) continue;
        budget.records--;
        const full = a.toRow({ ...(await ctx.client.getRecord(a.path, a.recordKey, r.zohoId)), [idField(a)]: r.zohoId });
        if (full?.contactId) {
          r.contactId = full.contactId;
          if (full.nameKnown) Object.assign(r, { contactName: full.contactName, nameKnown: true });
          r.currency ??= full.currency;
          r.reference ??= full.reference;
          r.paymentMode ??= full.paymentMode;
        }
      }
    }
    await ensureContacts(ctx, [...new Set(keep.map((r) => r.contactId).filter((x): x is string => !!x))]);

    const { rows: up } = await ctx.db.query<{ inserted: boolean }>(
      `insert into documents (org_id, doc_type, zoho_id, doc_number, reference_number, party_type, zoho_contact_id,
                              contact_name, total, currency, doc_date, due_or_expiry_date, zoho_status, payment_mode,
                              zoho_last_modified, synced_at, removed_at)
       select $1, $2, r.zoho_id, r.number, r.reference, $3, r.contact_id, r.contact_name, r.total,
              coalesce(r.currency, (select s.currency from company_settings s join zoho_orgs o on o.company_id = s.company_id where o.id = $1)), r.date, r.due,
              nullif(r.status, ''), r.mode, r.modified, now(), null
         from jsonb_to_recordset($4::jsonb) as r(${ROW_COLS})
       on conflict (org_id, doc_type, zoho_id) do update
          set doc_number = excluded.doc_number,
              reference_number = coalesce(excluded.reference_number, documents.reference_number),
              zoho_contact_id = coalesce(excluded.zoho_contact_id, documents.zoho_contact_id),
              contact_name = case when excluded.zoho_contact_id is not null or documents.zoho_contact_id is null
                                  then excluded.contact_name else documents.contact_name end,
              total = excluded.total, currency = excluded.currency, doc_date = excluded.doc_date,
              due_or_expiry_date = excluded.due_or_expiry_date, zoho_status = excluded.zoho_status,
              payment_mode = coalesce(excluded.payment_mode, documents.payment_mode),
              zoho_last_modified = excluded.zoho_last_modified, synced_at = now(), removed_at = null
       returning (xmax = 0) as inserted`,
      [ctx.orgId, a.type, a.partyType, asJson(keep)],
    );
    for (const r of up) {
      if (r.inserted) counts.added++;
      else counts.updated++;
    }
  }

  if (other.length) {
    const { rows: changed } = await ctx.db.query(
      `update documents d
          set doc_number = r.number, total = r.total, doc_date = r.date, due_or_expiry_date = r.due,
              zoho_status = r.status, zoho_last_modified = r.modified, synced_at = now(), removed_at = null
         from jsonb_to_recordset($3::jsonb) as r(${ROW_COLS})
        where d.org_id = $1 and d.doc_type = $2 and d.zoho_id = r.zoho_id
        returning d.id`,
      [ctx.orgId, a.type, asJson(other)],
    );
    counts.updated += changed.length;
  }
  return fresh;
}

/** The record's id field, so toRow() accepts a record that lacks it. */
function idField(a: DocAdapter): string {
  return a.type === "customerpayment" || a.type === "vendorpayment" ? "payment_id" : `${a.type}_id`;
}

/** Puts contacts that aren't cached yet into the contacts cache (one Zoho call each). */
async function ensureContacts(ctx: Ctx, ids: string[]) {
  if (!ids.length) return;
  const { rows } = await ctx.db.query<{ zoho_customer_id: string }>(
    "select zoho_customer_id from contacts_cache where org_id = $1 and zoho_customer_id = any($2)",
    [ctx.orgId, ids],
  );
  const have = new Set(rows.map((r) => r.zoho_customer_id));
  for (const id of ids.filter((i) => !have.has(i))) {
    let c: Awaited<ReturnType<ZohoBooksClient["getContact"]>>;
    try {
      c = await ctx.client.getContact(id);
    } catch (err) {
      if (err instanceof ZohoNotFoundError) continue; // the contact is gone; the document shows "no number"
      throw err;
    }
    await saveContact(ctx, c.contact_id, c.phone, c.last_modified_time);
  }
}

async function saveContact(ctx: Ctx, id: string, raw: string | null, modified: string | null) {
  const p = normalizePhone(raw, ctx.country);
  await ctx.db.query(
    `insert into contacts_cache (org_id, zoho_customer_id, phone_raw, phone_e164, zoho_last_modified, fetched_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (org_id, zoho_customer_id) do update
        set phone_raw = excluded.phone_raw, phone_e164 = excluded.phone_e164,
            zoho_last_modified = excluded.zoho_last_modified, fetched_at = now()`,
    [ctx.orgId, id, raw, p.e164, parseZohoTime(modified)?.toISOString() ?? null],
  );
}

/** Vendors changed since `since` that are already cached: refresh their numbers. */
async function refreshVendors(ctx: Ctx, since: Date) {
  for (let page = 1; ; page++) {
    const r = await ctx.client.listContacts(page, "vendor");
    const changed = r.contacts.filter((c) => (parseZohoTime(c.last_modified_time)?.getTime() ?? Infinity) >= since.getTime());
    if (changed.length) {
      const { rows } = await ctx.db.query<{ zoho_customer_id: string }>(
        "select zoho_customer_id from contacts_cache where org_id = $1 and zoho_customer_id = any($2)",
        [ctx.orgId, changed.map((c) => c.contact_id)],
      );
      const cached = new Set(rows.map((x) => x.zoho_customer_id));
      for (const c of changed) if (cached.has(c.contact_id)) await saveContact(ctx, c.contact_id, c.phone, c.last_modified_time);
    }
    if (!r.hasMore || changed.length < r.contacts.length) break;
  }
}

/** Copies cached numbers onto the company's documents where they differ. */
async function applyCachedPhones(ctx: Ctx) {
  await ctx.db.query(
    `update documents d
        set contact_phone_raw = c.phone_raw, contact_phone = c.phone_e164,
            phone_status = case when c.phone_e164 is not null then 'ok'
                                when coalesce(btrim(c.phone_raw), '') = '' then 'missing' else 'invalid' end
       from contacts_cache c
      where d.org_id = $1 and c.org_id = $1 and c.zoho_customer_id = d.zoho_contact_id
        and (d.contact_phone_raw is distinct from c.phone_raw or d.contact_phone is distinct from c.phone_e164)`,
    [ctx.orgId],
  );
}

