import { createHash } from "node:crypto";
import { HttpError } from "./errors.js";

/** Zoho data centers: OAuth (accounts) host and Books API host for each. */
export const ZOHO_DCS = {
  com: { label: "zoho.com (US)", accounts: "https://accounts.zoho.com", api: "https://www.zohoapis.com" },
  in: { label: "zoho.in (India)", accounts: "https://accounts.zoho.in", api: "https://www.zohoapis.in" },
  eu: { label: "zoho.eu (Europe)", accounts: "https://accounts.zoho.eu", api: "https://www.zohoapis.eu" },
  "com.au": { label: "zoho.com.au (Australia)", accounts: "https://accounts.zoho.com.au", api: "https://www.zohoapis.com.au" },
  jp: { label: "zoho.jp (Japan)", accounts: "https://accounts.zoho.jp", api: "https://www.zohoapis.jp" },
  ca: { label: "zohocloud.ca (Canada)", accounts: "https://accounts.zohocloud.ca", api: "https://www.zohoapis.ca" },
  sa: { label: "zoho.sa (Saudi Arabia)", accounts: "https://accounts.zoho.sa", api: "https://www.zohoapis.sa" },
  uk: { label: "zoho.uk (United Kingdom)", accounts: "https://accounts.zoho.uk", api: "https://www.zohoapis.uk" },
} as const;
export type ZohoDc = keyof typeof ZOHO_DCS;
export const ZOHO_DC_KEYS = Object.keys(ZOHO_DCS) as [ZohoDc, ...ZohoDc[]];

/**
 * Scopes the portal asks for: read invoices, contacts and settings, plus invoices.UPDATE,
 * used only to set an invoice's PDF template (PUT /invoices/{id}/templates/{template_id})
 * because Zoho has no way to choose the template when downloading the PDF. Then read-only
 * access to quotations, sales orders, purchase orders and payments.
 */
export const ZOHO_BASE_SCOPES = ["ZohoBooks.invoices.READ", "ZohoBooks.contacts.READ", "ZohoBooks.settings.READ", "ZohoBooks.invoices.UPDATE"];
/** Read-only scopes for the other documents (Zoho Books API v3 OAuth scope list). */
export const ZOHO_DOC_SCOPES = {
  estimate: "ZohoBooks.estimates.READ",
  salesorder: "ZohoBooks.salesorders.READ",
  purchaseorder: "ZohoBooks.purchaseorders.READ",
  customerpayment: "ZohoBooks.customerpayments.READ",
  vendorpayment: "ZohoBooks.vendorpayments.READ",
} as const;
/** Everything the consent screen asks for, in one string. */
export const ZOHO_SCOPES = [...ZOHO_BASE_SCOPES, ...Object.values(ZOHO_DOC_SCOPES)].join(",");

export interface ZohoOrg {
  id: string;
  name: string;
  isDefault: boolean;
  currencyCode: string | null;
}

const TIMEOUT_MS = 15_000;
const UNREACHABLE = "Couldn't reach Zoho. Try again in a moment.";

/** Why a request didn't get an answer (a timeout or a network error code), for the logs. Never the URL. */
export function networkCause(err: unknown): string {
  const e = err as { name?: string; cause?: { code?: unknown } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  return typeof e?.cause?.code === "string" ? e.cause.code.slice(0, 40) : (e?.name ?? "error").slice(0, 40);
}

async function zohoFetch(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new HttpError(502, UNREACHABLE, { reason: "unreachable", cause: networkCause(err) });
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

/** Maps Zoho OAuth error codes to messages an admin can act on. Never echoes credentials. */
function oauthError(code: unknown, description?: unknown): HttpError {
  // Too many token requests: Zoho answers {"error":"Access Denied","error_description":"You have made too many requests continuously..."}.
  if (code === "Access Denied" || (typeof description === "string" && /too many requests/i.test(description))) {
    return new HttpError(429, "Zoho is limiting requests right now. Wait a minute and try again.", { reason: "rate_limited" });
  }
  switch (code) {
    case "invalid_code":
      return new HttpError(400, "The Zoho authorization expired or was already used. Try connecting again.", { reason: "invalid_code" });
    case "invalid_client":
      return new HttpError(400, "Zoho doesn't recognise the Client ID in this data center. Ask your administrator to check the Zoho details.", { reason: "invalid_client" });
    case "invalid_client_secret":
      return new HttpError(400, "The Client Secret doesn't match the Client ID. Ask your administrator to check the Zoho details.", { reason: "invalid_client_secret" });
    case "invalid_redirect_uri":
      return new HttpError(400, "The Redirect URI in Zoho API Console doesn't match this portal. Ask your administrator to check it.", { reason: "invalid_redirect_uri" });
    case "invalid_token":
    case "invalid_grant":
      return new HttpError(400, "Zoho rejected the saved authorization. Connect Zoho Books again.", { reason: "invalid_grant" });
    case "access_denied":
      return new HttpError(429, "Zoho is limiting requests right now. Wait a minute and try again.", { reason: "rate_limited" });
    default:
      return new HttpError(502, "Zoho couldn't complete the request. Try again in a moment.", { reason: "zoho_error" });
  }
}

interface TokenInput {
  dc: ZohoDc;
  clientId: string;
  clientSecret: string;
}

/** Zoho consent page URL (offline access, so Zoho returns a refresh token). */
export function authorizeUrl(input: { dc: ZohoDc; clientId: string; redirectUri: string; state: string }): string {
  const q = new URLSearchParams({
    scope: ZOHO_SCOPES,
    client_id: input.clientId,
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    redirect_uri: input.redirectUri,
    state: input.state,
  });
  return `${ZOHO_DCS[input.dc].accounts}/oauth/v2/auth?${q}`;
}

/** OAuth authorization code → refresh token (+ a first access token). */
export async function exchangeGrantCode(input: TokenInput & { code: string; redirectUri: string }) {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
    code: input.code,
  });
  const { body } = await zohoFetch(`${ZOHO_DCS[input.dc].accounts}/oauth/v2/token`, { method: "POST", body: params });
  if (typeof body.access_token !== "string" || body.error) throw oauthError(body.error);
  if (typeof body.refresh_token !== "string") {
    throw new HttpError(400, "Zoho didn't return a refresh token. Try connecting again.", { reason: "no_refresh_token" });
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresIn: Number(body.expires_in) || 3600,
    // Zoho grants what the consent screen asked for; use its answer when it sends one.
    scopes: grantedScopes(body.scope),
  };
}

/** The scope list from a token answer (comma or space separated), else what we asked for. */
export function grantedScopes(v: unknown): string[] {
  const asked = ZOHO_SCOPES.split(",");
  if (typeof v !== "string" || !v.trim()) return asked;
  const got = v.split(/[\s,]+/).filter(Boolean);
  return got.length ? got.slice(0, 40).map((x) => x.slice(0, 80)) : asked;
}

/**
 * Access tokens live in memory only (never in the database). They are kept per Zoho sign-in
 * (data center + Client ID + refresh token), not per organization: the organizations of one Zoho
 * account share a sign-in, and Zoho allows only a few new access tokens per refresh token every
 * 10 minutes. `cacheKey` (the organization) only remembers which sign-in it uses.
 */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const signInOf = new Map<string, string>();
const refreshing = new Map<string, Promise<string>>();
type SignIn = { dc: ZohoDc; clientId: string; refreshToken: string };
const signInKey = (s: SignIn) => createHash("sha256").update(`${s.dc}\n${s.clientId}\n${s.refreshToken}`).digest("hex");

/** Drops the organization's access token (and so that of every organization sharing its sign-in). */
export function forgetAccessToken(cacheKey: string) {
  const k = signInOf.get(cacheKey);
  if (k) tokenCache.delete(k);
  signInOf.delete(cacheKey);
}
/** Tests: forget every access token. */
export function resetAccessTokens() {
  tokenCache.clear();
  signInOf.clear();
  refreshing.clear();
}
export function rememberAccessToken(cacheKey: string, signIn: SignIn, token: string, expiresInSec: number) {
  const k = signInKey(signIn);
  signInOf.set(cacheKey, k);
  tokenCache.set(k, { token, expiresAt: Date.now() + (expiresInSec - 120) * 1000 });
}
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Waits before another try at the token endpoint after a network error (tests make it instant). */
let tokenRetryWaits = [1500, 4000];
export function setTokenRetryWaits(ms: number[]) {
  tokenRetryWaits = ms;
}

export async function getAccessToken(cacheKey: string, input: TokenInput & { refreshToken: string }): Promise<string> {
  const k = signInKey(input);
  signInOf.set(cacheKey, k);
  const hit = tokenCache.get(k);
  if (hit && hit.expiresAt > Date.now()) return hit.token;
  // Organizations of one account asking at the same moment share one request.
  const pending = refreshing.get(k);
  if (pending) return pending;
  const p = refreshAccessToken(input).finally(() => refreshing.delete(k));
  refreshing.set(k, p);
  return p;
}

async function refreshAccessToken(input: TokenInput & { refreshToken: string }): Promise<string> {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
  });
  for (let attempt = 0; ; attempt++) {
    let answer: { body: Record<string, unknown> };
    try {
      answer = await zohoFetch(`${ZOHO_DCS[input.dc].accounts}/oauth/v2/token`, { method: "POST", body: params });
    } catch (err) {
      // A dropped connection or a slow answer: try again a couple of times before giving up.
      const wait = tokenRetryWaits[attempt];
      if (err instanceof HttpError && err.extra.reason === "unreachable" && wait !== undefined) {
        await realSleep(wait);
        continue;
      }
      throw err;
    }
    const { body } = answer;
    if (typeof body.access_token !== "string" || body.error) throw oauthError(body.error, body.error_description);
    tokenCache.set(signInKey(input), { token: body.access_token, expiresAt: Date.now() + ((Number(body.expires_in) || 3600) - 120) * 1000 });
    return body.access_token;
  }
}

/** Organizations the authorized Zoho user can access in Zoho Books. */
export async function listOrganizations(dc: ZohoDc, accessToken: string): Promise<ZohoOrg[]> {
  const { status, body } = await zohoFetch(`${ZOHO_DCS[dc].api}/books/v3/organizations`, {
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
  });
  if (status === 401 || body.code === 57) {
    throw new HttpError(400, "Zoho Books refused access to the organizations.", { reason: "no_access" });
  }
  if (body.code !== 0 || !Array.isArray(body.organizations)) {
    throw new HttpError(502, "Zoho Books didn't return your organizations. Try again in a moment.", { reason: "zoho_error" });
  }
  return (body.organizations as Record<string, unknown>[]).map((o) => ({
    id: String(o.organization_id),
    name: String(o.name ?? "Unnamed organization"),
    isDefault: o.is_default_org === true,
    currencyCode: typeof o.currency_code === "string" ? o.currency_code : null,
  }));
}

export interface ZohoInvoiceTemplate {
  id: string;
  name: string;
  type: string | null;
}

/** Invoice PDF templates of the organization (GET /books/v3/invoices/templates, scope invoices.READ). */
export async function listInvoiceTemplates(dc: ZohoDc, orgId: string, accessToken: string): Promise<ZohoInvoiceTemplate[]> {
  const q = new URLSearchParams({ organization_id: orgId });
  const { status, body } = await zohoFetch(`${ZOHO_DCS[dc].api}/books/v3/invoices/templates?${q}`, {
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
  });
  if (status === 401 || body.code === 57) {
    throw new HttpError(400, "Zoho Books refused access. Connect Zoho Books again.", { reason: "no_access" });
  }
  if (status === 429) throw new HttpError(429, "Zoho is limiting requests right now. Wait a minute and try again.", { reason: "rate_limited" });
  if (body.code !== 0 || !Array.isArray(body.templates)) {
    throw new HttpError(502, "Zoho Books didn't return your invoice templates. Try again in a moment.", { reason: "zoho_error" });
  }
  return (body.templates as Record<string, unknown>[])
    .filter((t) => /^\d{1,30}$/.test(String(t.template_id ?? "")))
    .map((t) => ({
      id: String(t.template_id),
      name: String(t.template_name ?? "Untitled template").slice(0, 200),
      type: typeof t.template_type === "string" ? t.template_type : null,
    }));
}
