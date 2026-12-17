import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { lockedUntil, retryAfterSeconds } from "../lib/lockout.js";
import { lookupHash, safeEqualHex } from "../lib/passcode.js";

export type Area = "admin" | "company";

const MIN = 60_000;
const GLOBAL_WINDOW_MS = MIN;

export const INCORRECT = "Incorrect passcode.";
export const DISABLED = "This account is disabled. Contact your administrator.";

function lockMs(env: Env, area: Area) {
  return (area === "admin" ? env.ADMIN_LOCKOUT_MINUTES : env.COMPANY_LOCKOUT_MINUTES) * MIN;
}

function tooMany(seconds: number) {
  return new HttpError(429, "Too many attempts. Try again later.", { retryAfterSeconds: seconds });
}

/**
 * Lockout check (per IP + area, plus a global guard across all IPs).
 * Failures before the IP's last successful sign-in don't count.
 */
export async function checkLockout(db: Db, env: Env, ip: string, area: Area): Promise<number> {
  const windowMs = env.LOGIN_WINDOW_MINUTES * MIN;
  const lock = lockMs(env, area);
  const { rows } = await db.query<{ created_at: Date }>(
    `select created_at from login_attempts
      where ip = $1 and area = $2 and not success
        and created_at > now() - make_interval(secs => $3)
        and created_at > coalesce(
          (select max(created_at) from login_attempts where ip = $1 and area = $2 and success), '-infinity')`,
    [ip, area, (windowMs + lock) / 1000],
  );
  const perIp = retryAfterSeconds(
    lockedUntil(rows.map((r) => new Date(r.created_at).getTime()), env.LOGIN_MAX_FAILED_ATTEMPTS, windowMs, lock),
  );

  const globalLock = env.GLOBAL_LOCKOUT_MINUTES * MIN;
  const g = await db.query<{ created_at: Date }>(
    `select created_at from login_attempts
      where not success and created_at > now() - make_interval(secs => $1)
      order by created_at desc limit 5000`,
    [(GLOBAL_WINDOW_MS + globalLock) / 1000],
  );
  const global = retryAfterSeconds(
    lockedUntil(
      g.rows.map((r) => new Date(r.created_at).getTime()),
      env.GLOBAL_FAILED_LOGINS_PER_MINUTE,
      GLOBAL_WINDOW_MS,
      globalLock,
    ),
  );
  return Math.max(perIp, global);
}

export async function recordAttempt(db: Db, ip: string, area: Area, success: boolean, companyId: string | null = null) {
  await db.query("insert into login_attempts (ip, area, success, company_id) values ($1, $2, $3, $4)", [
    ip,
    area,
    success,
    companyId,
  ]);
}

/** Throws 429 if locked. Call before checking any passcode. */
export async function assertNotLocked(db: Db, env: Env, ip: string, area: Area) {
  const wait = await checkLockout(db, env, ip, area);
  if (wait > 0) throw tooMany(wait);
}

/** Records a failure, then throws 429 if that failure triggered a lock, else `err`. */
async function fail(db: Db, env: Env, ip: string, area: Area, err: HttpError, companyId: string | null = null): Promise<never> {
  await recordAttempt(db, ip, area, false, companyId);
  const wait = await checkLockout(db, env, ip, area);
  throw wait > 0 ? tooMany(wait) : err;
}

/** Returns the admin session_version on success. Seeds the admin passcode on first run. */
export async function adminLogin(db: Db, env: Env, ip: string, passcode: string, log?: (msg: string) => void): Promise<number> {
  await assertNotLocked(db, env, ip, "admin");
  let { rows } = await db.query<{ admin_passcode_lookup: string; session_version: number }>(
    "select admin_passcode_lookup, session_version from admin_settings where id = 1",
  );
  if (!rows[0]) {
    if (!env.ADMIN_BOOTSTRAP_PASSCODE) {
      throw new HttpError(503, "Admin access isn't set up yet. Set ADMIN_BOOTSTRAP_PASSCODE on the server.");
    }
    await db.query(
      "insert into admin_settings (id, admin_passcode_lookup) values (1, $1) on conflict (id) do nothing",
      [lookupHash(env.PASSCODE_PEPPER, env.ADMIN_BOOTSTRAP_PASSCODE)],
    );
    log?.("Admin passcode seeded from ADMIN_BOOTSTRAP_PASSCODE. Remove that variable from the server environment now.");
    ({ rows } = await db.query("select admin_passcode_lookup, session_version from admin_settings where id = 1"));
  }
  const admin = rows[0]!;
  if (!safeEqualHex(lookupHash(env.PASSCODE_PEPPER, passcode), admin.admin_passcode_lookup)) {
    return fail(db, env, ip, "admin", new HttpError(401, INCORRECT));
  }
  await recordAttempt(db, ip, "admin", true);
  return admin.session_version;
}

export interface LoggedInCompany {
  id: string;
  name: string;
  sessionVersion: number;
}

export async function companyLogin(db: Db, env: Env, ip: string, passcode: string): Promise<LoggedInCompany> {
  await assertNotLocked(db, env, ip, "company");
  const { rows } = await db.query<{ id: string; name: string; status: string; session_version: number }>(
    "select id, name, status, session_version from companies where passcode_lookup = $1",
    [lookupHash(env.PASSCODE_PEPPER, passcode)],
  );
  const c = rows[0];
  if (!c) return fail(db, env, ip, "company", new HttpError(401, INCORRECT));
  if (c.status !== "active") return fail(db, env, ip, "company", new HttpError(403, DISABLED), c.id);
  await recordAttempt(db, ip, "company", true, c.id);
  await db.query("update companies set last_login_at = now() where id = $1", [c.id]);
  return { id: c.id, name: c.name, sessionVersion: c.session_version };
}
