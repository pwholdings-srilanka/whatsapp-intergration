import type { Env } from "../config/env.js";
import { isUniqueViolation, type Db } from "../db/db.js";
import { decryptSecret, encryptSecret, maskSecret } from "../lib/crypto.js";
import { HttpError, notFound } from "../lib/errors.js";
import { newNonce, signState, verifyState } from "../lib/oauthState.js";
import { forgetCompanyOrgs } from "../lib/sessionCache.js";
import {
  authorizeUrl,
  exchangeGrantCode,
  forgetAccessToken,
  getAccessToken,
  listInvoiceTemplates,
  listOrganizations,
  rememberAccessToken,
  ZOHO_DOC_SCOPES,
  type ZohoDc,
  type ZohoInvoiceTemplate,
} from "../lib/zoho.js";

/**
 * Zoho Books organizations. A company can have several; each is one row of zoho_orgs.
 * Who does what:
 *  - the admin adds each organization with its API details (data center, Client ID,
 *    Client Secret, Organization ID);
 *  - the company signs in, opens the organization and clicks "Connect Zoho Books", approves
 *    access in Zoho, and the callback stores that organization's (encrypted) refresh token.
 * `orgId` in this file is always the portal's id of the organization (zoho_orgs.id); the
 * number Zoho uses is `zohoOrgId` (column zoho_org_id).
 */

export const MAX_ORGS_PER_COMPANY = 20;

type Row = {
  id: string;
  company_id: string;
  zoho_dc: ZohoDc | null;
  zoho_client_id: string | null;
  zoho_client_secret_enc: string | null;
  zoho_refresh_token_enc: string | null;
  zoho_org_id: string | null;
  zoho_org_name: string | null;
  zoho_connected_at: Date | null;
  zoho_needs_reconnect: boolean;
  zoho_scopes: string[] | null;
  zoho_last_synced_at: Date | null;
  created_at: Date;
};

const COLS = `id, company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_refresh_token_enc,
  zoho_org_id, zoho_org_name, zoho_connected_at, zoho_needs_reconnect, zoho_scopes, zoho_last_synced_at, created_at`;

async function loadRow(db: Db, orgId: string, companyId?: string): Promise<Row> {
  if (!isUuid(orgId)) throw notFound("Organization not found.");
  const { rows } = await db.query<Row>(
    `select ${COLS} from zoho_orgs where id = $1${companyId ? " and company_id = $2" : ""}`,
    companyId ? [orgId, companyId] : [orgId],
  );
  if (!rows[0]) throw notFound("Organization not found.");
  return rows[0];
}

const configured = (r: Row) => Boolean(r.zoho_dc && r.zoho_client_id && r.zoho_client_secret_enc && r.zoho_org_id);
const connected = (r: Row) => Boolean(r.zoho_connected_at && r.zoho_refresh_token_enc);
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** The name shown for an organization: Zoho's name once connected, else its number. */
export const orgDisplayName = (r: { zoho_org_name: string | null; zoho_org_id: string | null }) =>
  r.zoho_org_name || (r.zoho_org_id ? `Organization ${r.zoho_org_id}` : "Zoho Books organization");

/** The URL the admin registers in Zoho API Console. Same origin as the app (proxied to this API). */
export const zohoRedirectUri = (env: Env) => `${env.APP_ORIGIN.replace(/\/$/, "")}/api/zoho/callback`;

function decryptOrNull(env: Env, enc: string | null): string | null {
  if (!enc) return null;
  try {
    return decryptSecret(env.ENCRYPTION_KEY, enc);
  } catch {
    return null;
  }
}

/** UUIDs only; anything else is simply "not found". */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

// ── admin ────────────────────────────────────────────────────────────────────

/** Admin view: the Client ID and Org ID are shown (not secrets); the Client Secret only masked. */
export interface AdminZohoOrg {
  id: string;
  name: string;
  configured: boolean;
  dc: ZohoDc | null;
  clientId: string | null;
  clientSecret: string | null;
  orgId: string | null;
  orgName: string | null;
  connectedAt: string | null;
  needsReconnect: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
}

function adminView(env: Env, r: Row): AdminZohoOrg {
  return {
    id: r.id,
    name: orgDisplayName(r),
    configured: configured(r),
    dc: r.zoho_dc,
    clientId: r.zoho_client_id,
    clientSecret: r.zoho_client_secret_enc ? (maskSecret(decryptOrNull(env, r.zoho_client_secret_enc)) ?? "••••••") : null,
    orgId: r.zoho_org_id,
    orgName: r.zoho_org_name,
    connectedAt: connected(r) ? iso(r.zoho_connected_at) : null,
    needsReconnect: connected(r) && r.zoho_needs_reconnect,
    lastSyncedAt: iso(r.zoho_last_synced_at),
    createdAt: iso(r.created_at)!,
  };
}

async function companyExists(db: Db, companyId: string) {
  const { rows } = await db.query("select 1 from companies where id = $1", [companyId]);
  if (!rows[0]) throw notFound("Company not found.");
}

/** Every organization of the company, oldest first, with the redirect URI to register in Zoho. */
export async function listAdminOrgs(db: Db, env: Env, companyId: string) {
  await companyExists(db, companyId);
  const { rows } = await db.query<Row>(`select ${COLS} from zoho_orgs where company_id = $1 order by created_at, id`, [companyId]);
  return { orgs: rows.map((r) => adminView(env, r)), redirectUri: zohoRedirectUri(env), max: MAX_ORGS_PER_COMPANY };
}

export interface ZohoDetailsInput {
  dc: ZohoDc;
  clientId: string;
  /** Omit to keep the saved secret (when editing). */
  clientSecret?: string | null;
  orgId: string;
}

const duplicateOrg = () => new HttpError(409, "This organization is already added to this company.", { field: "orgId" });

/** Adds an organization with its API details. The company connects it from its portal. */
export async function addAdminOrg(db: Db, env: Env, companyId: string, input: ZohoDetailsInput) {
  await companyExists(db, companyId);
  const secret = input.clientSecret;
  if (!secret) throw new HttpError(400, "Enter the Client Secret.", { field: "clientSecret" });
  const org = await db.tx(async (t) => {
    // One add at a time per company, so the limit holds.
    await t.query("select 1 from companies where id = $1 for update", [companyId]);
    const { rows: n } = await t.query<{ n: number }>("select count(*)::int as n from zoho_orgs where company_id = $1", [companyId]);
    if ((n[0]?.n ?? 0) >= MAX_ORGS_PER_COMPANY) {
      throw new HttpError(409, `A company can have up to ${MAX_ORGS_PER_COMPANY} organizations. Remove one first.`);
    }
    const { rows: dup } = await t.query("select 1 from zoho_orgs where company_id = $1 and zoho_org_id = $2", [companyId, input.orgId]);
    if (dup[0]) throw duplicateOrg();
    const { rows } = await t.query<Row>(
      `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id)
       values ($1, $2, $3, $4, $5) returning ${COLS}`,
      [companyId, input.dc, input.clientId, encryptSecret(env.ENCRYPTION_KEY, secret), input.orgId],
    );
    return rows[0]!;
  });
  forgetCompanyOrgs(companyId);
  return adminView(env, org);
}

/**
 * Saves an organization's API details. Changing any of them invalidates the company's
 * authorization for it, so the company has to connect it again.
 */
export async function saveAdminOrg(db: Db, env: Env, companyId: string, orgId: string, input: ZohoDetailsInput) {
  const r = await loadRow(db, orgId, companyId);
  const oldSecret = decryptOrNull(env, r.zoho_client_secret_enc);
  const secret = input.clientSecret || oldSecret;
  if (!secret) throw new HttpError(400, "Enter the Client Secret.", { field: "clientSecret" });

  const changed =
    r.zoho_dc !== input.dc || r.zoho_client_id !== input.clientId || r.zoho_org_id !== input.orgId || secret !== oldSecret;
  if (changed) {
    try {
      await db.query(
        `update zoho_orgs
            set zoho_dc = $3, zoho_client_id = $4, zoho_client_secret_enc = $5, zoho_org_id = $6,
                zoho_refresh_token_enc = null, zoho_org_name = case when zoho_org_id = $6 then zoho_org_name end,
                zoho_connected_at = null, zoho_template_id = null, zoho_template_name = null,
                zoho_full_synced_at = null, zoho_needs_reconnect = false, zoho_scopes = null
          where id = $1 and company_id = $2`,
        [orgId, companyId, input.dc, input.clientId, encryptSecret(env.ENCRYPTION_KEY, secret), input.orgId],
      );
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateOrg();
      throw err;
    }
    forgetAccessToken(orgId);
  }
  return { org: adminView(env, await loadRow(db, orgId, companyId)), reconnectNeeded: changed && connected(r) };
}

/**
 * Removes the organization from the company: its API details and authorization, and the portal's
 * copy of its invoices, documents, message templates and message history. Nothing changes in Zoho.
 */
export async function removeAdminOrg(db: Db, companyId: string, orgId: string) {
  if (!isUuid(orgId)) throw notFound("Organization not found.");
  const { rows } = await db.query("delete from zoho_orgs where id = $1 and company_id = $2 returning id", [orgId, companyId]);
  if (!rows[0]) throw notFound("Organization not found.");
  forgetAccessToken(orgId);
  forgetCompanyOrgs(companyId);
}

// ── company ──────────────────────────────────────────────────────────────────

/** One organization as the company sees it: never the Client ID or secret. */
export interface CompanyOrg {
  id: string;
  name: string;
  /** The organization's name in Zoho (known once connected): {company_name} in messages and the WhatsApp sender. */
  zohoName: string | null;
  zohoOrgId: string | null;
  configured: boolean;
  connected: boolean;
  needsReconnect: boolean;
  lastSyncedAt: string | null;
}

/** The company's organizations (for the chooser and the switcher), oldest first. */
export async function listCompanyOrgs(db: Db, companyId: string): Promise<CompanyOrg[]> {
  const { rows } = await db.query<Row>(`select ${COLS} from zoho_orgs where company_id = $1 order by created_at, id`, [companyId]);
  return rows.map((r) => ({
    id: r.id,
    name: orgDisplayName(r),
    zohoName: r.zoho_org_name,
    zohoOrgId: r.zoho_org_id,
    configured: configured(r),
    connected: connected(r),
    needsReconnect: connected(r) && r.zoho_needs_reconnect,
    lastSyncedAt: iso(r.zoho_last_synced_at),
  }));
}

/** Company view of one organization's connection. */
export interface CompanyZohoStatus {
  configured: boolean;
  connected: boolean;
  orgId: string | null;
  orgName: string | null;
  connectedAt: string | null;
  /** Zoho rejected the saved authorization during a sync: connect again. */
  needsReconnect: boolean;
  /**
   * Connected before the portal asked for the document scopes (quotations, orders, payments):
   * invoices work, the other documents need a reconnect.
   */
  missingDocScopes: boolean;
}

export async function getCompanyZoho(db: Db, orgId: string): Promise<CompanyZohoStatus> {
  const r = await loadRow(db, orgId);
  return {
    configured: configured(r),
    connected: connected(r),
    orgId: r.zoho_org_id,
    orgName: r.zoho_org_name,
    connectedAt: iso(r.zoho_connected_at),
    needsReconnect: connected(r) && r.zoho_needs_reconnect,
    missingDocScopes: connected(r) && Object.values(ZOHO_DOC_SCOPES).some((sc) => !(r.zoho_scopes ?? []).includes(sc)),
  };
}

export const OAUTH_TTL_SECONDS = 10 * 60;

/** Starts the OAuth flow for one organization: Zoho's consent URL and the nonce for the browser-binding cookie. */
export async function startZohoConnect(db: Db, env: Env, companyId: string, orgId: string, sessionVersion: number) {
  const r = await loadRow(db, orgId, companyId);
  if (!configured(r)) {
    throw new HttpError(409, "Your administrator hasn't added the Zoho Books details yet. Contact them to finish setup.");
  }
  const nonce = newNonce();
  const state = signState(
    { cid: companyId, oid: orgId, ver: sessionVersion, nonce, exp: Math.floor(Date.now() / 1000) + OAUTH_TTL_SECONDS },
    env.SESSION_SECRET,
  );
  return { url: authorizeUrl({ dc: r.zoho_dc!, clientId: r.zoho_client_id!, redirectUri: zohoRedirectUri(env), state }), nonce };
}

/** Result codes the callback redirects with (shown as messages on /app). */
export type ConnectOutcome =
  | "connected"
  | "denied"
  | "expired"
  | "org_not_found"
  | "not_configured"
  | "invalid_code"
  | "invalid_client"
  | "invalid_client_secret"
  | "invalid_redirect_uri"
  | "no_access"
  | "failed";

/**
 * Finishes the OAuth flow. `nonceOk` is checked by the caller against the browser-binding cookie.
 * Verifies that the admin's Organization ID is reachable with this authorization before storing
 * anything. Also returns the portal's organization id, so the browser comes back to it.
 */
export async function finishZohoConnect(
  db: Db,
  env: Env,
  q: { state?: string; code?: string; error?: string },
  nonceOk: (nonce: string) => boolean,
): Promise<{ outcome: ConnectOutcome; orgId: string | null }> {
  const s = q.state ? verifyState(q.state, env.SESSION_SECRET) : null;
  if (!s || !nonceOk(s.nonce) || !isUuid(s.oid)) return { outcome: "expired", orgId: null };
  const oid = s.oid;
  const done = (outcome: ConnectOutcome) => ({ outcome, orgId: oid });
  if (q.error) return done(q.error === "access_denied" ? "denied" : "failed");
  if (!q.code) return done("failed");

  // The company must still be active and signed in with the same session generation.
  const { rows } = await db.query<{ status: string; session_version: number }>(
    "select status, session_version from companies where id = $1",
    [s.cid],
  );
  if (!rows[0] || rows[0].status !== "active" || rows[0].session_version !== s.ver) return done("expired");

  let r: Row;
  try {
    r = await loadRow(db, oid, s.cid); // removed by the admin meanwhile: not found
  } catch {
    return { outcome: "not_configured", orgId: null };
  }
  const secret = decryptOrNull(env, r.zoho_client_secret_enc);
  if (!configured(r) || !secret) return done("not_configured");

  try {
    const tokens = await exchangeGrantCode({
      dc: r.zoho_dc!,
      clientId: r.zoho_client_id!,
      clientSecret: secret,
      code: q.code,
      redirectUri: zohoRedirectUri(env),
    });
    const orgs = await listOrganizations(r.zoho_dc!, tokens.accessToken);
    const org = orgs.find((o) => o.id === r.zoho_org_id);
    if (!org) return done("org_not_found");

    await db.query(
      `update zoho_orgs
          set zoho_refresh_token_enc = $3, zoho_org_name = $4, zoho_connected_at = now(), zoho_needs_reconnect = false,
              last_sync_error = null, zoho_scopes = $5,
              doc_settings = (select coalesce(jsonb_object_agg(k, v - 'needsReconnect' - 'lastError'), '{}'::jsonb)
                                from jsonb_each(doc_settings) as e(k, v))
        where id = $1 and company_id = $2`,
      [r.id, s.cid, encryptSecret(env.ENCRYPTION_KEY, tokens.refreshToken), org.name.slice(0, 200), tokens.scopes],
    );
    forgetAccessToken(r.id);
    rememberAccessToken(r.id, { dc: r.zoho_dc!, clientId: r.zoho_client_id!, refreshToken: tokens.refreshToken }, tokens.accessToken, tokens.expiresIn);
    return done("connected");
  } catch (err) {
    if (err instanceof HttpError && typeof err.extra.reason === "string") {
      const reason = err.extra.reason as ConnectOutcome;
      if (["invalid_code", "invalid_client", "invalid_client_secret", "invalid_redirect_uri", "no_access"].includes(reason)) {
        return done(reason);
      }
    }
    return done("failed");
  }
}

/** The company disconnects one organization: its authorization is deleted; the admin's API details stay. */
export async function disconnectCompanyZoho(db: Db, orgId: string) {
  await db.query(
    `update zoho_orgs set zoho_refresh_token_enc = null, zoho_connected_at = null, zoho_last_synced_at = null,
            zoho_template_id = null, zoho_template_name = null, zoho_full_synced_at = null,
            zoho_needs_reconnect = false, last_sync_error = null, zoho_scopes = null
      where id = $1`,
    [orgId],
  );
  forgetAccessToken(orgId);
  return getCompanyZoho(db, orgId);
}

// ── other organizations in the same Zoho account ─────────────────────────────

/** An organization the connected Zoho account can reach that the company hasn't added yet. */
export interface RelatedZohoOrg {
  zohoOrgId: string;
  name: string;
  currencyCode: string | null;
}

/** The connected organization's row and the organizations its authorization can reach in Zoho. */
async function reachableOrgs(db: Db, env: Env, companyId: string, orgId: string) {
  const r = await loadRow(db, orgId, companyId);
  if (!connected(r) || r.zoho_needs_reconnect) throw notConnected();
  const access = await orgZohoAccess(db, env, orgId);
  return { r, orgs: await listOrganizations(access.dc, access.token) };
}

async function knownZohoOrgIds(db: Db, companyId: string) {
  const { rows } = await db.query<{ zoho_org_id: string | null }>("select zoho_org_id from zoho_orgs where company_id = $1", [companyId]);
  return new Set(rows.map((x) => x.zoho_org_id).filter((x): x is string => Boolean(x)));
}

/**
 * The other organizations of the Zoho account this organization is connected with, that the
 * company doesn't have yet, and how many more the company can add.
 */
export async function listRelatedOrgs(db: Db, env: Env, companyId: string, orgId: string) {
  const { orgs } = await reachableOrgs(db, env, companyId, orgId);
  const known = await knownZohoOrgIds(db, companyId);
  return {
    orgs: orgs.filter((o) => !known.has(o.id)).map((o) => ({ zohoOrgId: o.id, name: o.name, currencyCode: o.currencyCode })),
    room: Math.max(0, MAX_ORGS_PER_COMPANY - known.size),
  };
}

/**
 * Adds the chosen organizations of the same Zoho account, already connected: they reuse this
 * organization's API details and authorization (a Zoho authorization covers every organization
 * of the account), so no Organization ID to type and no second consent. Only organizations the
 * authorization really reaches are accepted. Returns the portal ids of the new organizations.
 */
export async function addRelatedOrgs(db: Db, env: Env, companyId: string, orgId: string, zohoOrgIds: string[]) {
  const { r, orgs } = await reachableOrgs(db, env, companyId, orgId);
  const byId = new Map(orgs.map((o) => [o.id, o]));
  const wanted = [...new Set(zohoOrgIds)];
  if (!wanted.length) throw new HttpError(400, "Choose at least one organization.");
  if (wanted.some((id) => !byId.has(id))) {
    throw new HttpError(400, "One of these organizations isn't in this Zoho Books account. Refresh the list and try again.");
  }

  const added = await db.tx(async (t) => {
    await t.query("select 1 from companies where id = $1 for update", [companyId]);
    const { rows: have } = await t.query<{ zoho_org_id: string | null }>("select zoho_org_id from zoho_orgs where company_id = $1", [companyId]);
    const known = new Set(have.map((x) => x.zoho_org_id));
    const fresh = wanted.filter((id) => !known.has(id));
    if (have.length + fresh.length > MAX_ORGS_PER_COMPANY) {
      const room = Math.max(0, MAX_ORGS_PER_COMPANY - have.length);
      throw new HttpError(409, `You can add ${room} more organization${room === 1 ? "" : "s"} (up to ${MAX_ORGS_PER_COMPANY} in all). Choose fewer.`);
    }
    const ids: string[] = [];
    for (const zid of fresh) {
      const { rows } = await t.query<{ id: string }>(
        `insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_refresh_token_enc,
                                zoho_org_id, zoho_org_name, zoho_connected_at, zoho_scopes, sync_auto, sync_statuses)
         select company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_refresh_token_enc,
                $3, $4, now(), zoho_scopes, sync_auto, sync_statuses
           from zoho_orgs where id = $1 and company_id = $2
         returning id`,
        [r.id, companyId, zid, byId.get(zid)!.name.slice(0, 200)],
      );
      if (rows[0]) ids.push(rows[0].id);
    }
    return ids;
  });
  forgetCompanyOrgs(companyId);
  return added;
}

const notConnected = () => new HttpError(409, "Connect Zoho Books first.", { reason: "zoho_not_connected" });

/** A Zoho API access token for the organization (cached in memory, refreshed from the stored refresh token). */
export async function orgZohoAccess(db: Db, env: Env, orgId: string) {
  const r = await loadRow(db, orgId);
  const secret = decryptOrNull(env, r.zoho_client_secret_enc);
  const refreshToken = decryptOrNull(env, r.zoho_refresh_token_enc);
  if (!configured(r) || !secret || !refreshToken || !r.zoho_connected_at) throw notConnected();
  const token = await getAccessToken(orgId, { dc: r.zoho_dc!, clientId: r.zoho_client_id!, clientSecret: secret, refreshToken });
  return { dc: r.zoho_dc!, orgId: r.zoho_org_id!, token };
}

// ── invoice PDF template (per organization) ──────────────────────────────────

export interface ZohoTemplateChoice {
  templates: ZohoInvoiceTemplate[];
  /** The organization's default; null = the template already set on each invoice in Zoho. */
  selectedId: string | null;
  selectedName: string | null;
}

async function getZohoTemplate(db: Db, orgId: string) {
  const { rows } = await db.query<{ zoho_template_id: string | null; zoho_template_name: string | null }>(
    "select zoho_template_id, zoho_template_name from zoho_orgs where id = $1",
    [orgId],
  );
  if (!rows[0]) throw notFound("Organization not found.");
  return { id: rows[0].zoho_template_id, name: rows[0].zoho_template_name };
}

async function setZohoTemplate(db: Db, orgId: string, t: { id: string; name: string } | null) {
  await db.query("update zoho_orgs set zoho_template_id = $2, zoho_template_name = $3 where id = $1", [
    orgId,
    t?.id ?? null,
    t?.name.slice(0, 200) ?? null,
  ]);
}

export async function getInvoiceTemplates(db: Db, env: Env, orgId: string): Promise<ZohoTemplateChoice> {
  const a = await orgZohoAccess(db, env, orgId);
  const [templates, sel] = await Promise.all([listInvoiceTemplates(a.dc, a.orgId, a.token), getZohoTemplate(db, orgId)]);
  return { templates, selectedId: sel.id, selectedName: sel.name };
}

/** Saves the default invoice template; it must be one of the organization's templates. */
export async function chooseInvoiceTemplate(db: Db, env: Env, orgId: string, templateId: string | null) {
  if (templateId === null) {
    await setZohoTemplate(db, orgId, null);
  } else {
    const a = await orgZohoAccess(db, env, orgId);
    const t = (await listInvoiceTemplates(a.dc, a.orgId, a.token)).find((x) => x.id === templateId);
    if (!t) throw new HttpError(400, "That template isn't in your Zoho Books organization any more. Choose another.", { field: "templateId" });
    await setZohoTemplate(db, orgId, { id: t.id, name: t.name });
  }
  return getInvoiceTemplates(db, env, orgId);
}
