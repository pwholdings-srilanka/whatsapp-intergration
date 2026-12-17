import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { isWeakPasscode, lookupHash, safeEqualHex } from "../lib/passcode.js";
import { assertNotLocked, recordAttempt } from "./auth.js";
import { forgetAdminSession } from "../lib/sessionCache.js";

/**
 * Changes the admin passcode and signs out every admin session (the caller re-issues
 * its own cookie with the returned version). Wrong current passcodes count toward lockout.
 */
export async function changeAdminPasscode(
  db: Db,
  env: Env,
  ip: string,
  currentPasscode: string,
  newPasscode: string,
): Promise<number> {
  await assertNotLocked(db, env, ip, "admin");
  const { rows } = await db.query<{ admin_passcode_lookup: string }>(
    "select admin_passcode_lookup from admin_settings where id = 1",
  );
  if (!rows[0] || !safeEqualHex(lookupHash(env.PASSCODE_PEPPER, currentPasscode), rows[0].admin_passcode_lookup)) {
    await recordAttempt(db, ip, "admin", false);
    throw new HttpError(400, "Current passcode is incorrect.", { field: "currentPasscode" });
  }
  if (!/^\d{8,12}$/.test(newPasscode)) {
    throw new HttpError(400, "New passcode must be 8 to 12 digits.", { field: "newPasscode" });
  }
  if (isWeakPasscode(newPasscode)) {
    throw new HttpError(400, "This passcode is too easy to guess. Avoid repeated or sequential digits.", {
      field: "newPasscode",
    });
  }
  if (newPasscode === currentPasscode) {
    throw new HttpError(400, "New passcode must be different from the current one.", { field: "newPasscode" });
  }
  return bumpAdminVersion(db, lookupHash(env.PASSCODE_PEPPER, newPasscode));
}

/** Increments admin session_version (optionally setting a new passcode). Returns the new version. */
export async function bumpAdminVersion(db: Db, newLookup?: string): Promise<number> {
  const { rows } = await db.query<{ session_version: number }>(
    `update admin_settings
        set session_version = session_version + 1,
            admin_passcode_lookup = coalesce($1, admin_passcode_lookup)
      where id = 1 returning session_version`,
    [newLookup ?? null],
  );
  forgetAdminSession();
  if (!rows[0]) throw new HttpError(409, "Admin access isn't set up yet.");
  return rows[0].session_version;
}
