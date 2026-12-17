import { Router } from "express";
import { z } from "zod";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { ADMIN_PASSCODE, COMPANY_PASSCODE } from "../lib/passcode.js";
import {
  clearSession,
  issueSession,
  loadAdminSession,
  loadCompanySession,
  ttlSeconds,
} from "../middleware/session.js";
import { adminLogin, companyLogin, INCORRECT } from "../services/auth.js";

const Area = z.enum(["admin", "company"]);

export function authRouter(env: Env, db: Db) {
  const r = Router();

  /** Company sign-in with the 6-digit passcode. */
  r.post("/login", async (req, res) => {
    const body = z.object({ passcode: z.string() }).parse(req.body);
    if (!COMPANY_PASSCODE.test(body.passcode)) throw new HttpError(400, "Enter your 6-digit passcode.");
    const c = await companyLogin(db, env, req.ip ?? "unknown", body.passcode);
    const exp = issueSession(res, env, "company", c.id, c.sessionVersion);
    res.json({ role: "company", company: { id: c.id, name: c.name }, expiresAt: new Date(exp * 1000).toISOString() });
  });

  /** Admin sign-in with the 8-12 digit admin passcode. */
  r.post("/admin/login", async (req, res) => {
    const body = z.object({ passcode: z.string() }).parse(req.body);
    // Same generic message for a wrong length, so the format leaks nothing extra.
    if (!ADMIN_PASSCODE.test(body.passcode)) throw new HttpError(401, INCORRECT);
    const ver = await adminLogin(db, env, req.ip ?? "unknown", body.passcode, (m) => req.log?.warn(m));
    const exp = issueSession(res, env, "admin", "admin", ver);
    res.json({ role: "admin", expiresAt: new Date(exp * 1000).toISOString() });
  });

  /** Current session for an area, or 401. Also slides the expiry. */
  r.get("/session", async (req, res) => {
    const area = Area.parse(req.query.area);
    if (area === "admin") {
      const s = await loadAdminSession(req, res, env, db);
      if (!s) throw new HttpError(401, "Not signed in.");
      res.json({ role: "admin", expiresAt: expiry(env, "admin") });
    } else {
      const s = await loadCompanySession(req, res, env, db);
      if (!s) throw new HttpError(401, "Not signed in.");
      res.json({ role: "company", company: s.company, expiresAt: expiry(env, "company") });
    }
  });

  r.post("/logout", async (req, res) => {
    const { area } = z.object({ area: Area }).parse(req.body);
    clearSession(res, env, area);
    res.json({ ok: true });
  });

  return r;
}

function expiry(env: Env, role: "admin" | "company") {
  return new Date(Date.now() + ttlSeconds(env, role) * 1000).toISOString();
}
