import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError, unauthorized } from "../lib/errors.js";
import { signToken, verifyToken, type Role, type SessionClaims } from "../lib/jwt.js";
import {
  cacheAdminVersion,
  cacheCompany,
  cachedAdminVersion,
  cacheGeneration,
  cachedCompany,
  cachedOrgIds,
  cacheOrgIds,
  type CachedCompany,
} from "../lib/sessionCache.js";

/** Keep in sync with frontend/src/lib/session.ts */
export const SESSION_COOKIE: Record<Role, string> = {
  admin: "wp_admin_session",
  company: "wp_company_session",
};

export interface AdminSession {
  role: "admin";
  claims: SessionClaims;
}
export interface CompanySession {
  role: "company";
  claims: SessionClaims;
  company: { id: string; name: string };
}

/** The Zoho Books organization a company request is about (one of the company's own). */
export interface OrgContext {
  /** zoho_orgs.id */
  id: string;
  companyId: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      admin?: AdminSession;
      company?: CompanySession;
      org?: OrgContext;
    }
  }
}

/** The browser names the organization it shows in this header (or ?org= on links such as PDFs). */
export const ORG_HEADER = "x-org-id";

export function ttlSeconds(env: Env, role: Role): number {
  return role === "admin" ? env.ADMIN_SESSION_TTL_MINUTES * 60 : env.COMPANY_SESSION_TTL_HOURS * 3600;
}

/** Sets (or refreshes, for sliding expiry) the role's HttpOnly session cookie. */
export function issueSession(res: Response, env: Env, role: Role, sub: string, ver: number): number {
  const now = Math.floor(Date.now() / 1000);
  const ttl = ttlSeconds(env, role);
  const exp = now + ttl;
  res.cookie(SESSION_COOKIE[role], signToken({ sub, role, ver, iat: now, exp }, env.SESSION_SECRET), {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: "strict",
    path: "/",
    maxAge: ttl * 1000,
  });
  res.setHeader("X-Session-Expires-At", new Date(exp * 1000).toISOString());
  return exp;
}

export function clearSession(res: Response, env: Env, role: Role) {
  res.clearCookie(SESSION_COOKIE[role], { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: "strict", path: "/" });
}

function readClaims(req: Request, env: Env, role: Role): SessionClaims | null {
  const token = req.cookies?.[SESSION_COOKIE[role]];
  if (typeof token !== "string") return null;
  const claims = verifyToken(token, env.SESSION_SECRET);
  return claims && claims.role === role ? claims : null;
}

/** Validates the admin cookie against admin_settings.session_version and slides its expiry. */
export async function loadAdminSession(req: Request, res: Response, env: Env, db: Db): Promise<AdminSession | null> {
  const claims = readClaims(req, env, "admin");
  if (!claims) return null;
  const ttl = env.SESSION_CACHE_SECONDS * 1000;
  let version = cachedAdminVersion(ttl);
  if (version === undefined) {
    const gen = cacheGeneration();
    const { rows } = await db.query<{ session_version: number }>("select session_version from admin_settings where id = 1");
    version = rows[0]?.session_version ?? null;
    cacheAdminVersion(version, ttl, gen);
  }
  if (version !== claims.ver) {
    clearSession(res, env, "admin");
    return null;
  }
  issueSession(res, env, "admin", "admin", claims.ver);
  return { role: "admin", claims };
}

/** Validates the company cookie: company must exist, be active, and session_version must match. */
export async function loadCompanySession(req: Request, res: Response, env: Env, db: Db): Promise<CompanySession | null> {
  const claims = readClaims(req, env, "company");
  if (!claims) return null;
  const ttl = env.SESSION_CACHE_SECONDS * 1000;
  let c = cachedCompany(claims.sub, ttl);
  if (c === undefined) {
    const gen = cacheGeneration();
    const { rows } = await db.query<CachedCompany>("select id, name, status, session_version from companies where id = $1", [claims.sub]);
    c = rows[0] ?? null;
    cacheCompany(claims.sub, c, ttl, gen);
  }
  if (!c || c.status !== "active" || c.session_version !== claims.ver) {
    clearSession(res, env, "company");
    return null;
  }
  issueSession(res, env, "company", c.id, claims.ver);
  return { role: "company", claims, company: { id: c.id, name: c.name } };
}

export function requireAdmin(env: Env, db: Db): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const s = await loadAdminSession(req, res, env, db);
    if (!s) {
      // A company session calling an admin endpoint is forbidden, not merely signed out.
      if (readClaims(req, env, "company")) return next(new HttpError(403, "You don't have access to this page."));
      return next(unauthorized());
    }
    res.locals.admin = s;
    next();
  };
}

export function requireCompany(env: Env, db: Db): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const s = await loadCompanySession(req, res, env, db);
    if (!s) return next(unauthorized());
    res.locals.company = s;
    next();
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The company's organization ids, oldest first (cached like the session check). */
export async function companyOrgIds(env: Env, db: Db, companyId: string): Promise<string[]> {
  const ttl = env.SESSION_CACHE_SECONDS * 1000;
  let ids = cachedOrgIds(companyId, ttl);
  if (ids === undefined) {
    const gen = cacheGeneration();
    const { rows } = await db.query<{ id: string }>("select id from zoho_orgs where company_id = $1 order by created_at, id", [companyId]);
    ids = rows.map((r) => r.id);
    cacheOrgIds(companyId, ids, ttl, gen);
  }
  return ids;
}

/**
 * After requireCompany: the organization named by the browser must be one of this company's.
 * Anything else (missing, another company's, removed) asks the browser to choose again.
 */
export function requireOrg(env: Env, db: Db): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const companyId = res.locals.company!.company.id;
      const header = req.get(ORG_HEADER);
      const raw = header ?? (typeof req.query.org === "string" ? req.query.org : undefined);
      const id = raw?.trim().toLowerCase();
      if (!id || !UUID.test(id) || !(await companyOrgIds(env, db, companyId)).includes(id)) {
        return next(new HttpError(409, "Choose an organization.", { reason: "org_required" }));
      }
      res.locals.org = { id, companyId };
      next();
    } catch (err) {
      next(err);
    }
  };
}
