/**
 * A short-lived memory cache for the session check, so a request doesn't wait one database round
 * trip (≈300 ms from Sri Lanka to eu-west-1) just to read the company row again.
 *
 * Safe because exactly one API instance runs (DEPLOY.md), and every change that can end a session
 * (disable, passcode reset, rename, admin passcode change) clears the entry right away. A change
 * made outside the API (e.g. SQL in the Supabase editor) takes effect within the cache time.
 * SESSION_CACHE_SECONDS=0 turns the cache off.
 */

export type CachedCompany = {
  id: string;
  name: string;
  status: string;
  session_version: number;
};

const companies = new Map<string, { row: CachedCompany | null; at: number }>();
let admin: { version: number | null; at: number } | null = null;
const MAX_ENTRIES = 5000;
/**
 * Bumped by every forget. A read that started before a forget is not cached: otherwise a request
 * that read the old row just before "disable" could put it back just after the forget.
 */
let generation = 0;
export const cacheGeneration = () => generation;

export function cachedCompany(id: string, ttlMs: number, now = Date.now()): CachedCompany | null | undefined {
  if (ttlMs <= 0) return undefined;
  const e = companies.get(id);
  if (!e) return undefined;
  if (now - e.at > ttlMs) {
    companies.delete(id);
    return undefined;
  }
  return e.row;
}

/** `row` null = no such company (cached too, so a forged id can't force a query each time). */
export function cacheCompany(id: string, row: CachedCompany | null, ttlMs: number, readAtGeneration: number, now = Date.now()) {
  if (ttlMs <= 0 || readAtGeneration !== generation) return;
  if (companies.size >= MAX_ENTRIES) companies.clear();
  companies.set(id, { row, at: now });
}

/** After any change to these companies' status, passcode, name or session version. */
export function forgetCompanySessions(ids: readonly string[]) {
  generation++;
  for (const id of ids) {
    companies.delete(id);
    orgs.delete(id);
  }
}

// ── a company's organization ids (checked on every organization request) ──
const orgs = new Map<string, { ids: string[]; at: number }>();

export function cachedOrgIds(companyId: string, ttlMs: number, now = Date.now()): string[] | undefined {
  if (ttlMs <= 0) return undefined;
  const e = orgs.get(companyId);
  if (!e) return undefined;
  if (now - e.at > ttlMs) {
    orgs.delete(companyId);
    return undefined;
  }
  return e.ids;
}

export function cacheOrgIds(companyId: string, ids: string[], ttlMs: number, readAtGeneration: number, now = Date.now()) {
  if (ttlMs <= 0 || readAtGeneration !== generation) return;
  if (orgs.size >= MAX_ENTRIES) orgs.clear();
  orgs.set(companyId, { ids, at: now });
}

/** After the admin adds or removes one of the company's organizations. */
export function forgetCompanyOrgs(companyId: string) {
  generation++;
  orgs.delete(companyId);
}

export function cachedAdminVersion(ttlMs: number, now = Date.now()): number | null | undefined {
  if (ttlMs <= 0 || !admin || now - admin.at > ttlMs) return undefined;
  return admin.version;
}

export function cacheAdminVersion(version: number | null, ttlMs: number, readAtGeneration: number, now = Date.now()) {
  if (ttlMs > 0 && readAtGeneration === generation) admin = { version, at: now };
}

export function forgetAdminSession() {
  generation++;
  admin = null;
}
