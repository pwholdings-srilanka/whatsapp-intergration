import { chooserHref, currentOrgId, forgetOrg } from "./org";

/**
 * Browser-side API client. All calls go to same-origin /api/* (proxied to the Express
 * backend), so the HttpOnly session cookie is sent automatically. Portal calls also name the
 * Zoho Books organization this tab works in (X-Org-Id, see org.ts).
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
  get retryAfterSeconds(): number {
    return typeof this.data.retryAfterSeconds === "number" ? this.data.retryAfterSeconds : 0;
  }
  get field(): string | undefined {
    return typeof this.data.field === "string" ? this.data.field : undefined;
  }
}

type Listener = (expiresAt: Date) => void;
const expiryListeners = new Set<Listener>();

/** Subscribe to session expiry updates (the backend slides the expiry on every request). */
export function onSessionExpiry(fn: Listener) {
  expiryListeners.add(fn);
  return () => void expiryListeners.delete(fn);
}

/**
 * Requests started early (see `preload`), handed to the first `api(path)` GET for the same path.
 * Kept in memory only, used once, and dropped after a few seconds.
 */
const early = new Map<string, { promise: Promise<unknown>; at: number; usedAt?: number }>();
const EARLY_MS = 15_000;
/** React runs effects twice in development; the second run within this time gets the same response. */
const REUSE_MS = 1_000;

/**
 * Starts a GET now so the page that needs it later doesn't wait for it: the company shell calls
 * this for the page's data while it loads the portal status, instead of one after the other.
 */
export function preload(path: string) {
  const key = earlyKey(path);
  if (early.has(key)) return;
  const promise = request(path, {});
  promise.catch(() => {}); // the page that uses it handles the error
  early.set(key, { promise, at: Date.now() });
}

/** Per organization: an answer for one organization is never handed to another. */
const earlyKey = (path: string) => `${currentOrgId() ?? "-"} ${path}`;

/** On sign-out: drop requests started early, so nothing reaches the next session. */
export function forgetEarly() {
  early.clear();
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  if (!init.method && init.body === undefined) {
    const key = earlyKey(path);
    const e = early.get(key);
    const now = Date.now();
    if (e && now - e.at < EARLY_MS && (e.usedAt === undefined || now - e.usedAt < REUSE_MS)) {
      e.usedAt ??= now;
      return e.promise as Promise<T>;
    }
    if (e) early.delete(key); // used or too old: later loads (e.g. after a send) fetch fresh data
  }
  return request<T>(path, init);
}

async function request<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  let res: Response;
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const org = path.startsWith("/app/") ? currentOrgId() : null;
  if (org) headers["X-Org-Id"] = org;
  try {
    res = await fetch(`/api${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      credentials: "same-origin",
      cache: "no-store",
      signal: init.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ApiError(0, "Can't reach the server. Check your connection and try again.");
  }

  const expires = res.headers.get("X-Session-Expires-At");
  if (expires) expiryListeners.forEach((l) => l(new Date(expires)));

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof data.error === "string" ? data.error : "Something went wrong. Please try again.";
    if (res.status === 409 && data.reason === "org_required") orgRequired();
    throw new ApiError(res.status, message, data);
  }
  return data as T;
}

/**
 * The backend doesn't accept this tab's organization (none chosen yet, or removed by the
 * administrator): forget it and open the chooser, coming back to this page afterwards.
 */
function orgRequired() {
  if (typeof window === "undefined" || window.location.pathname.startsWith("/app/organizations")) return;
  forgetOrg({ last: true });
  window.location.replace(chooserHref(window.location.pathname + window.location.search));
}
