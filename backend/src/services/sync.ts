import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { normalizePhone } from "../lib/phone.js";
import { forgetAccessToken } from "../lib/zoho.js";
import {
  ZohoApiError,
  ZohoAuthError,
  ZohoBooksClient,
  ZohoLimitError,
  parseZohoTime,
  type ZohoBooksOptions,
  type ZohoContactPhone,
  type ZohoInvoice,
} from "../lib/zohoBooks.js";
import type { JobQueue } from "./queue.js";
import { syncContacts, type ContactCounts } from "./contactSync.js";
import { syncDocuments, type DocCounts } from "./documentSync.js";
import type { DocType } from "../zoho/modules/index.js";
import { orgZohoAccess } from "./zoho.js";

/**
 * Zoho → portal invoice sync, run as a background job (`zoho.sync`, one Zoho organization per job;
 * a company can have several organizations, each synced on its own).
 *
 *  - First sync, and once a day after that: a full sync of the company's chosen statuses. It also
 *    finds invoices deleted in Zoho (they're no longer returned) and hides them.
 *  - Otherwise incremental: only invoices changed since the last sync minus a 10-minute overlap,
 *    in any status, so payments and voids are picked up.
 *  - Customer phone numbers come from a cache, refetched only for contacts changed in Zoho.
 *  - Never touches the WhatsApp send status of an invoice.
 *  - Safe to retry: every write is an upsert keyed on (org_id, zoho_invoice_id).
 */

export const SYNC_QUEUE = "zoho.sync";
export const SYNC_ALL_QUEUE = "zoho.sync-all";
/** A run still marked queued/running after this long is treated as dead. */
export const STALE_MINUTES = 30;
export const OVERLAP_MS = 10 * 60_000;
export const FULL_SYNC_EVERY_MS = 24 * 60 * 60_000;

export type { JobQueue } from "./queue.js";

export interface SyncCounts {
  full: boolean;
  fetched: number;
  added: number;
  updated: number;
  removed: number;
  phoneMissing: number;
  phoneInvalid: number;
  requests: number;
  /** Other documents synced in the same run (only the enabled types that ran). */
  documents?: Partial<Record<DocType, DocCounts>>;
  /** Customers and vendors for broadcasts (only when the organization turned them on). */
  contacts?: ContactCounts;
}

export interface SyncDeps {
  /** Builds the Zoho client; tests pass a mocked fetch and sleep. */
  client?: Partial<Pick<ZohoBooksOptions, "fetch" | "sleep" | "minIntervalMs" | "rateLimitWaitMs" | "rateLimitRetries">>;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

// ── statuses ─────────────────────────────────────────────────────────────────

/** Zoho invoice statuses each Settings choice covers ("unpaid" is every open invoice). */
const STATUS_MAP: Record<string, string[]> = {
  sent: ["sent", "viewed"],
  overdue: ["overdue"],
  partially_paid: ["partially_paid"],
  unpaid: ["sent", "viewed", "overdue", "partially_paid", "unpaid"],
  paid: ["paid"],
  draft: ["draft"],
};
export function zohoStatusesFor(choices: string[]): string[] {
  return [...new Set(choices.flatMap((c) => STATUS_MAP[c] ?? []))];
}

// ── the sync state machine on zoho_orgs ──────────────────────────────

const stale = `sync_started_at < now() - interval '${STALE_MINUTES} minutes'`;

/** "Sync now": one sync per organization at a time (the database claim is the real guard). */
export async function requestSync(db: Db, jobs: Pick<JobQueue, "enqueueSync">, orgId: string) {
  const { rows: z } = await db.query<{ ok: boolean }>(
    `select (zoho_refresh_token_enc is not null and zoho_connected_at is not null) as ok
       from zoho_orgs where id = $1`,
    [orgId],
  );
  if (!z[0]?.ok) throw new HttpError(409, "Connect Zoho Books first.", { reason: "zoho_not_connected" });

  const { rows } = await db.query(
    `update zoho_orgs set sync_state = 'queued', sync_started_at = now(), sync_job_id = null
      where id = $1 and (sync_state = 'idle' or ${stale})
      returning id`,
    [orgId],
  );
  if (!rows[0]) return { ...(await getSyncStatus(db, orgId)), alreadyRunning: true };

  let jobId: string | null;
  try {
    jobId = await jobs.enqueueSync(orgId);
  } catch (err) {
    await db.query("update zoho_orgs set sync_state = 'idle' where id = $1", [orgId]);
    throw err;
  }
  if (jobId) await db.query("update zoho_orgs set sync_job_id = $2 where id = $1", [orgId, jobId]);
  return { ...(await getSyncStatus(db, orgId)), alreadyRunning: false };
}

export type SyncState = "never" | "queued" | "running" | "done" | "error";

export interface SyncStatus {
  state: SyncState;
  jobId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  counts: SyncCounts | null;
  auto: boolean;
  needsReconnect: boolean;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function getSyncStatus(db: Db, orgId: string): Promise<SyncStatus> {
  const { rows } = await db.query<{
    sync_state: "idle" | "queued" | "running";
    is_stale: boolean;
    sync_job_id: string | null;
    sync_started_at: Date | null;
    sync_finished_at: Date | null;
    sync_counts: SyncCounts | null;
    zoho_last_synced_at: Date | null;
    last_sync_error: string | null;
    sync_auto: boolean;
    zoho_needs_reconnect: boolean;
  }>(
    `select sync_state, coalesce(${stale}, false) as is_stale, sync_job_id, sync_started_at, sync_finished_at,
            sync_counts, zoho_last_synced_at, last_sync_error, sync_auto, zoho_needs_reconnect
       from zoho_orgs where id = $1`,
    [orgId],
  );
  const r = rows[0];
  if (!r) throw new HttpError(404, "Company not found.");
  let state: SyncState;
  if (r.sync_state !== "idle" && !r.is_stale) state = r.sync_state;
  else if (r.last_sync_error) state = "error";
  else if (r.zoho_last_synced_at) state = "done";
  else state = "never";
  return {
    state,
    jobId: r.sync_job_id,
    startedAt: iso(r.sync_started_at),
    finishedAt: iso(r.sync_finished_at),
    lastSyncedAt: iso(r.zoho_last_synced_at),
    lastError: r.last_sync_error,
    counts: r.sync_counts,
    auto: r.sync_auto,
    needsReconnect: r.zoho_needs_reconnect,
  };
}

/** Cron: queue a sync for every organization of an active company with Zoho connected and auto-sync on. */
export async function enqueueScheduledSyncs(db: Db, jobs: Pick<JobQueue, "enqueueSync">): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `select s.id from zoho_orgs s join companies c on c.id = s.company_id
      where c.status = 'active' and s.sync_auto and not s.zoho_needs_reconnect
        and s.zoho_refresh_token_enc is not null and s.zoho_connected_at is not null`,
  );
  let n = 0;
  for (const { id } of rows) {
    try {
      const r = await requestSync(db, jobs, id);
      if (!r.alreadyRunning) n++;
    } catch {
      // One company's problem must not stop the others.
    }
  }
  return n;
}

// ── the job ──────────────────────────────────────────────────────────────────

/** Messages shown to the company (never Zoho's raw text, which can echo request details). */
function errorMessage(err: unknown): { message: string; reconnect: boolean } {
  if (err instanceof ZohoLimitError) {
    return err.kind === "daily"
      ? { message: "Zoho's daily API limit for your organization is used up. Sync will try again tomorrow.", reconnect: false }
      : { message: "Zoho is limiting requests right now. Sync will try again in a few minutes.", reconnect: false };
  }
  if (err instanceof ZohoAuthError) return { message: "Zoho Books rejected the connection. Connect Zoho Books again.", reconnect: true };
  if (err instanceof HttpError) {
    const reason = err.extra.reason;
    // Zoho answers a revoked or expired refresh token with "invalid_code".
    if (reason === "invalid_grant" || reason === "invalid_code" || reason === "no_access") {
      return { message: "Zoho Books rejected the connection. Connect Zoho Books again.", reconnect: true };
    }
    if (reason === "zoho_not_connected") return { message: "Zoho Books isn't connected.", reconnect: false };
    if (reason === "rate_limited") return { message: "Zoho is limiting requests right now. Sync will try again in a few minutes.", reconnect: false };
    return { message: "Couldn't reach Zoho. Sync will try again later.", reconnect: false };
  }
  if (err instanceof ZohoApiError) return { message: "Zoho couldn't return your invoices. Sync will try again later.", reconnect: false };
  return { message: "The sync stopped because of an unexpected error. Try again.", reconnect: false };
}

/**
 * Runs one organization's sync. Returns null when another run for it is already in progress
 * (a duplicate job): nothing is done. Errors are saved on the organization, not thrown.
 */
export async function runSync(db: Db, env: Env, orgId: string, deps: SyncDeps = {}): Promise<SyncCounts | null> {
  const { rows: claim } = await db.query<{
    sync_statuses: string[];
    company_id: string;
    default_country: string;
    zoho_last_synced_at: Date | null;
    zoho_full_synced_at: Date | null;
    zoho_scopes: string[] | null;
    doc_settings: unknown;
    contacts_enabled: boolean;
    contacts_synced_at: Date | null;
    contacts_full_synced_at: Date | null;
    run_start: Date;
  }>(
    `update zoho_orgs set sync_state = 'running', sync_started_at = now()
      where id = $1 and (sync_state <> 'running' or ${stale})
      returning sync_statuses, company_id,
                (select cs.default_country from company_settings cs where cs.company_id = zoho_orgs.company_id) as default_country,
                zoho_last_synced_at, zoho_full_synced_at, zoho_scopes, doc_settings,
                contacts_enabled, contacts_synced_at, contacts_full_synced_at,
                now() as run_start`,
    [orgId],
  );
  const s = claim[0];
  if (!s) return null;

  const runStart = new Date(s.run_start);
  const full =
    !s.zoho_last_synced_at || !s.zoho_full_synced_at || runStart.getTime() - new Date(s.zoho_full_synced_at).getTime() >= FULL_SYNC_EVERY_MS;
  const since = s.zoho_last_synced_at ? new Date(new Date(s.zoho_last_synced_at).getTime() - OVERLAP_MS) : null;
  const counts: SyncCounts = { full, fetched: 0, added: 0, updated: 0, removed: 0, phoneMissing: 0, phoneInvalid: 0, requests: 0 };
  let client: ZohoBooksClient | null = null;

  try {
    const access = await orgZohoAccess(db, env, orgId);
    let token: string | null = access.token;
    client = new ZohoBooksClient({
      dc: access.dc,
      orgId: access.orgId,
      token: async (fresh) => {
        if (fresh || !token) {
          forgetAccessToken(orgId);
          token = (await orgZohoAccess(db, env, orgId)).token;
        }
        return token;
      },
      ...deps.client,
    });

    const ctx: Ctx = { db, orgId, country: s.default_country, client, counts, wanted: new Set(zohoStatusesFor(s.sync_statuses)) };
    await refreshChangedContacts(ctx, full ? null : since);

    if (full) {
      // Zoho's status filter takes one status per request.
      for (const status of zohoStatusesFor(s.sync_statuses)) {
        for (let page = 1; ; page++) {
          const r = await client.listInvoices(page, { status });
          await applyInvoices(ctx, r.invoices);
          if (!r.hasMore) break;
        }
      }
      // Still in a synced status here, but Zoho no longer returned it: deleted in Zoho.
      const { rows } = await db.query(
        `update invoices set removed_at = now()
          where org_id = $1 and removed_at is null and synced_at < $2 and zoho_status = any($3)
          returning id`,
        [orgId, runStart, [...ctx.wanted]],
      );
      counts.removed += rows.length;
    } else {
      for (let page = 1; ; page++) {
        const r = await client.listInvoices(page, { modifiedSince: since! });
        await applyInvoices(ctx, r.invoices);
        if (!r.hasMore) break;
      }
    }

    // Quotations, orders and payments: each type handles its own errors and never fails the invoices.
    try {
      const docs = await syncDocuments({
        db,
        orgId,
        country: s.default_country,
        client,
        runStart,
        log: deps.log,
        scopes: s.zoho_scopes,
        settings: s.doc_settings,
      });
      if (Object.keys(docs).length) counts.documents = docs;
    } catch (err) {
      deps.log?.warn({ orgId, error: (err as Error).name }, "document sync stopped");
    }

    // Customers and vendors for broadcasts: never fail the invoices either.
    if (s.contacts_enabled) {
      try {
        const fullContacts =
          !s.contacts_synced_at ||
          !s.contacts_full_synced_at ||
          runStart.getTime() - new Date(s.contacts_full_synced_at).getTime() >= FULL_SYNC_EVERY_MS;
        const contactsSince = fullContacts ? null : new Date(new Date(s.contacts_synced_at!).getTime() - OVERLAP_MS);
        counts.contacts = await syncContacts({ db, orgId, companyId: s.company_id, country: s.default_country, client, runStart, since: contactsSince });
        await db.query(
          `update zoho_orgs set contacts_synced_at = $2, contacts_full_synced_at = case when $3 then $2 else contacts_full_synced_at end
            where id = $1`,
          [orgId, runStart, fullContacts],
        );
      } catch (err) {
        deps.log?.warn({ orgId, error: (err as Error).name }, "contact sync stopped");
      }
    }

    counts.requests = client.requests;
    await db.query(
      `update zoho_orgs
          set sync_state = 'idle', sync_finished_at = now(), sync_counts = $2, last_sync_error = null,
              zoho_last_synced_at = $3, zoho_full_synced_at = case when $4 then $3 else zoho_full_synced_at end,
              zoho_needs_reconnect = false
        where id = $1`,
      [orgId, JSON.stringify(counts), runStart, full],
    );
    deps.log?.info({ orgId, ...counts }, "zoho sync finished");
    return counts;
  } catch (err) {
    const { message, reconnect } = errorMessage(err);
    counts.requests = client?.requests ?? 0;
    await db.query(
      `update zoho_orgs
          set sync_state = 'idle', sync_finished_at = now(), sync_counts = $2, last_sync_error = $3,
              zoho_needs_reconnect = zoho_needs_reconnect or $4
        where id = $1`,
      [orgId, JSON.stringify(counts), message, reconnect],
    );
    // The cause (an error code, a timeout, "Couldn't reach Zoho (ECONNRESET)"): never a token or a URL.
    const extra = err instanceof HttpError ? err.extra : {};
    deps.log?.warn(
      { orgId, error: (err as Error).name, detail: (err as Error).message?.slice(0, 120), reason: extra.reason, cause: extra.cause, message },
      "zoho sync failed",
    );
    return counts;
  }
}

interface Ctx {
  db: Db;
  orgId: string;
  country: string;
  client: ZohoBooksClient;
  counts: SyncCounts;
  wanted: Set<string>;
}

/** Contacts changed since `since` (all customers when null) → cache, and their invoices' phones. */
async function refreshChangedContacts(ctx: Ctx, since: Date | null) {
  const { rows } = await ctx.db.query<{ n: number }>("select count(*)::int as n from contacts_cache where org_id = $1", [
    ctx.orgId,
  ]);
  // An empty cache is filled on demand while invoices come in (only customers with invoices).
  if (!rows[0]?.n) return;

  for (let page = 1; ; page++) {
    const r = await ctx.client.listCustomers(page);
    const changed = since ? r.contacts.filter((c) => (parseZohoTime(c.last_modified_time)?.getTime() ?? Infinity) >= since.getTime()) : r.contacts;
    if (changed.length) {
      // Only customers already cached matter here; the rest are fetched when an invoice needs them.
      await saveContacts(ctx, changed, true);
    }
    if (!r.hasMore || changed.length < r.contacts.length) break;
  }
}

/** Upserts contacts into the cache. With `onlyCached`, contacts not cached yet are skipped. */
async function saveContacts(ctx: Ctx, contacts: ZohoContactPhone[], onlyCached: boolean) {
  const recs = contacts.map((c) => {
    const p = normalizePhone(c.phone, ctx.country);
    return { id: c.contact_id, raw: c.phone, e164: p.e164, modified: parseZohoTime(c.last_modified_time)?.toISOString() ?? null };
  });
  const json = JSON.stringify(recs);
  const touched = onlyCached
    ? await ctx.db.query<{ zoho_customer_id: string }>(
        `update contacts_cache c set phone_raw = r.raw, phone_e164 = r.e164, zoho_last_modified = r.modified, fetched_at = now()
           from jsonb_to_recordset($2::jsonb) as r(id text, raw text, e164 text, modified timestamptz)
          where c.org_id = $1 and c.zoho_customer_id = r.id
          returning c.zoho_customer_id`,
        [ctx.orgId, json],
      )
    : await ctx.db.query<{ zoho_customer_id: string }>(
        `insert into contacts_cache (org_id, zoho_customer_id, phone_raw, phone_e164, zoho_last_modified, fetched_at)
         select $1, r.id, r.raw, r.e164, r.modified, now()
           from jsonb_to_recordset($2::jsonb) as r(id text, raw text, e164 text, modified timestamptz)
         on conflict (org_id, zoho_customer_id) do update
            set phone_raw = excluded.phone_raw, phone_e164 = excluded.phone_e164,
                zoho_last_modified = excluded.zoho_last_modified, fetched_at = now()
         returning zoho_customer_id`,
        [ctx.orgId, json],
      );
  if (onlyCached && touched.rows.length) {
    // A changed number applies to the customer's invoices already in the portal.
    const ids = new Set(touched.rows.map((r) => r.zoho_customer_id));
    const phones = recs
      .filter((r) => ids.has(r.id))
      .map((r) => ({ id: r.id, raw: r.raw, e164: r.e164, status: normalizePhone(r.raw, ctx.country).status }));
    await ctx.db.query(
      `update invoices i set customer_phone_raw = r.raw, customer_phone = r.e164, phone_status = r.status
         from jsonb_to_recordset($2::jsonb) as r(id text, raw text, e164 text, status text)
        where i.org_id = $1 and i.zoho_customer_id = r.id`,
      [ctx.orgId, JSON.stringify(phones)],
    );
  }
}

/** The phone (raw) for each customer id: from the cache, fetching any customer not cached yet. */
async function phonesFor(ctx: Ctx, customerIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!customerIds.length) return out;
  const { rows } = await ctx.db.query<{ zoho_customer_id: string; phone_raw: string | null }>(
    "select zoho_customer_id, phone_raw from contacts_cache where org_id = $1 and zoho_customer_id = any($2)",
    [ctx.orgId, customerIds],
  );
  for (const r of rows) out.set(r.zoho_customer_id, r.phone_raw);
  const missing = customerIds.filter((id) => !out.has(id));
  if (missing.length) {
    const fetched: ZohoContactPhone[] = [];
    for (const id of missing) fetched.push(await ctx.client.getContact(id));
    await saveContacts(ctx, fetched, false);
    for (const c of fetched) out.set(c.contact_id, c.phone);
  }
  return out;
}

/** Applies one page of Zoho invoices. Never changes send_status, sent_at or the WhatsApp ids. */
async function applyInvoices(ctx: Ctx, invoices: ZohoInvoice[]) {
  if (!invoices.length) return;
  ctx.counts.fetched += invoices.length;

  const voided = invoices.filter((i) => i.status === "void");
  const wanted = invoices.filter((i) => i.status !== "void" && ctx.wanted.has(i.status));
  // Changed to a status the company doesn't sync (e.g. paid): update it only if we already have it.
  const other = invoices.filter((i) => i.status !== "void" && !ctx.wanted.has(i.status));

  if (voided.length) {
    const { rows } = await ctx.db.query(
      `update invoices set zoho_status = 'void', removed_at = coalesce(removed_at, now()), synced_at = now()
        where org_id = $1 and zoho_invoice_id = any($2) and removed_at is null
        returning id`,
      [ctx.orgId, voided.map((i) => i.invoice_id)],
    );
    ctx.counts.removed += rows.length;
  }

  const needPhones = [...wanted, ...other].map((i) => i.customer_id).filter((x): x is string => !!x);
  const phones = await phonesFor(ctx, [...new Set(wanted.map((i) => i.customer_id).filter((x): x is string => !!x))]);
  // Customers of "other" invoices are only looked up in the cache (no extra Zoho calls).
  if (other.length) {
    const { rows } = await ctx.db.query<{ zoho_customer_id: string; phone_raw: string | null }>(
      "select zoho_customer_id, phone_raw from contacts_cache where org_id = $1 and zoho_customer_id = any($2)",
      [ctx.orgId, needPhones],
    );
    for (const r of rows) if (!phones.has(r.zoho_customer_id)) phones.set(r.zoho_customer_id, r.phone_raw);
  }

  const rec = (i: ZohoInvoice) => {
    const raw = i.customer_id ? (phones.get(i.customer_id) ?? null) : null;
    const p = normalizePhone(raw, ctx.country);
    return {
      zoho_invoice_id: i.invoice_id,
      invoice_number: i.invoice_number,
      zoho_customer_id: i.customer_id,
      customer_name: i.customer_name,
      phone_raw: raw,
      phone: p.e164,
      phone_status: p.status,
      total: i.total,
      balance: i.balance,
      currency: i.currency_code,
      invoice_date: i.date,
      due_date: i.due_date,
      zoho_status: i.status,
      modified: parseZohoTime(i.last_modified_time)?.toISOString() ?? null,
    };
  };
  const cols = `zoho_invoice_id text, invoice_number text, zoho_customer_id text, customer_name text, phone_raw text,
                phone text, phone_status text, total numeric, balance numeric, currency text, invoice_date date,
                due_date date, zoho_status text, modified timestamptz`;

  if (wanted.length) {
    const recs = wanted.map(rec);
    for (const r of recs) {
      if (r.phone_status === "missing") ctx.counts.phoneMissing++;
      else if (r.phone_status === "invalid") ctx.counts.phoneInvalid++;
    }
    const { rows } = await ctx.db.query<{ inserted: boolean }>(
      `insert into invoices (org_id, zoho_invoice_id, invoice_number, zoho_customer_id, customer_name,
                             customer_phone_raw, customer_phone, phone_status, total, balance, currency,
                             invoice_date, due_date, zoho_status, zoho_last_modified, synced_at, removed_at)
       select $1, r.zoho_invoice_id, r.invoice_number, r.zoho_customer_id, r.customer_name, r.phone_raw, r.phone,
              r.phone_status, r.total, r.balance, coalesce(r.currency, (select s.currency from company_settings s join zoho_orgs o on o.company_id = s.company_id where o.id = $1)), r.invoice_date, r.due_date, r.zoho_status,
              r.modified, now(), null
         from jsonb_to_recordset($2::jsonb) as r(${cols})
       on conflict (org_id, zoho_invoice_id) do update
          set invoice_number = excluded.invoice_number, zoho_customer_id = excluded.zoho_customer_id,
              customer_name = excluded.customer_name, customer_phone_raw = excluded.customer_phone_raw,
              customer_phone = excluded.customer_phone, phone_status = excluded.phone_status,
              total = excluded.total, balance = excluded.balance, currency = excluded.currency,
              invoice_date = excluded.invoice_date, due_date = excluded.due_date, zoho_status = excluded.zoho_status,
              zoho_last_modified = excluded.zoho_last_modified, synced_at = now(), removed_at = null
       returning (xmax = 0) as inserted`,
      [ctx.orgId, JSON.stringify(recs)],
    );
    for (const r of rows) {
      if (r.inserted) ctx.counts.added++;
      else ctx.counts.updated++;
    }
  }

  if (other.length) {
    const { rows } = await ctx.db.query(
      `update invoices i
          set invoice_number = r.invoice_number, customer_name = r.customer_name, total = r.total, balance = r.balance,
              invoice_date = r.invoice_date, due_date = r.due_date, zoho_status = r.zoho_status,
              zoho_last_modified = r.modified, synced_at = now(), removed_at = null
         from jsonb_to_recordset($2::jsonb) as r(${cols})
        where i.org_id = $1 and i.zoho_invoice_id = r.zoho_invoice_id
        returning i.id`,
      [ctx.orgId, JSON.stringify(other.map(rec))],
    );
    ctx.counts.updated += rows.length;
  }
}
