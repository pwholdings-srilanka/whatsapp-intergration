/**
 * The last data a page showed (Home, the invoice and document lists), so going back to it shows that
 * at once while fresh data loads, instead of a skeleton. Memory only (gone on reload, never in
 * browser storage), keyed by company and Zoho Books organization so another company or
 * organization never sees it, and cleared on sign-out.
 */
import { currentOrgId } from "./org";

const cache = new Map<string, unknown>();
const MAX = 30;

const k = (companyId: string, key: string) => `${companyId} ${currentOrgId() ?? "-"} ${key}`;

export function cachedPage<T>(companyId: string, key: string): T | null {
  return (cache.get(k(companyId, key)) as T | undefined) ?? null;
}

export function cachePage(companyId: string, key: string, data: unknown) {
  const id = k(companyId, key);
  cache.delete(id); // keep the newest last
  cache.set(id, data);
  if (cache.size > MAX) cache.delete(cache.keys().next().value!);
}

export function clearPageCache() {
  cache.clear();
}
