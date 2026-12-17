/**
 * The Zoho Books organization this browser tab is working in. A company can have several; the
 * backend needs to know which one every portal request is about (the X-Org-Id header, or ?org= on
 * links such as PDFs) and checks that it is one of the signed-in company's own.
 *
 * Kept per tab (sessionStorage), so two tabs can show two organizations. The last one chosen is
 * also remembered (localStorage), so a new tab opens in it instead of asking again.
 * Only the portal's id of the organization is stored: no names, no Zoho details.
 */
const TAB_KEY = "app.org";
const LAST_KEY = "app.lastOrg";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let current: string | null = null;

const read = (store: Storage | undefined, key: string): string | null => {
  try {
    const v = store?.getItem(key) ?? null;
    return v && UUID.test(v) ? v : null;
  } catch {
    return null;
  }
};
const session = () => (typeof window === "undefined" ? undefined : window.sessionStorage);
const local = () => (typeof window === "undefined" ? undefined : window.localStorage);

/** The organization of this tab, or null when none was chosen yet. */
export function currentOrgId(): string | null {
  current ??= read(session(), TAB_KEY);
  return current;
}

/** The organization chosen last in this browser (shown first and marked in the chooser). */
export function lastOrgId(): string | null {
  return read(local(), LAST_KEY);
}

/** Works in this organization from now on (this tab), and remembers it as the last one. */
export function chooseOrg(id: string) {
  if (!UUID.test(id)) return;
  current = id;
  try {
    session()?.setItem(TAB_KEY, id);
    local()?.setItem(LAST_KEY, id);
  } catch {
    // storage turned off: this page still works until it is reloaded
  }
}

/** The tab's organization is gone or not allowed: ask again (sign-out, removed by the admin). */
export function forgetOrg({ last = false } = {}) {
  current = null;
  try {
    session()?.removeItem(TAB_KEY);
    if (last) local()?.removeItem(LAST_KEY);
  } catch {
    // ignore
  }
}

/**
 * The organization to open when this tab has none yet: the one named in the address (the Zoho
 * callback comes back with ?org=), else the last one used. The backend still checks it.
 */
export function resolveOrg(search: string): string | null {
  const fromUrl = new URLSearchParams(search).get("org");
  if (fromUrl && UUID.test(fromUrl)) chooseOrg(fromUrl);
  else if (!currentOrgId()) {
    const last = lastOrgId();
    if (last) chooseOrg(last);
  }
  return currentOrgId();
}

/** A same-origin link to a portal file (PDF) that names the organization, since links send no headers. */
export function withOrg(url: string): string {
  const id = currentOrgId();
  if (!id) return url;
  return `${url}${url.includes("?") ? "&" : "?"}org=${id}`;
}

/** The chooser, coming back to `next` (an /app path) after a choice. */
export function chooserHref(next?: string | null): string {
  const n = next && /^\/app(\/|$|\?)/.test(next) && !next.startsWith("/app/organizations") ? next : null;
  return n ? `/app/organizations?next=${encodeURIComponent(n)}` : "/app/organizations";
}
