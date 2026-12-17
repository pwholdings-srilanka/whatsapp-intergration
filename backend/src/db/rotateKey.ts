/**
 * Re-encrypts every stored secret from OLD_ENCRYPTION_KEY to ENCRYPTION_KEY, in one transaction.
 *
 * What is encrypted with ENCRYPTION_KEY:
 *   - zoho_orgs.zoho_client_secret_enc, zoho_refresh_token_enc (Zoho Books, every organization)
 *   - wa_auth_keys.value_enc (the WhatsApp linked-device sessions)
 *   - send_file_parts.data (files waiting to be sent with a message; kept for a day at most)
 *
 * Usage (stop the API first, so WhatsApp doesn't write keys during the rotation):
 *   OLD_ENCRYPTION_KEY=<current key> ENCRYPTION_KEY=<new key> npm run db:rotate-key
 * Then start the API with the new ENCRYPTION_KEY only. Safe to run again: values that
 * already use the new key are left alone. Nothing secret is printed.
 */
import { pathToFileURL } from "node:url";
import { loadEnv } from "../config/env.js";
import { decryptBytes, decryptSecret, encryptBytes, encryptSecret } from "../lib/crypto.js";
import type { Db } from "./db.js";
import { pgDb } from "./db.js";
import { closePool, getPool } from "./pool.js";

export interface RotateResult {
  rotated: number;
  alreadyNew: number;
}

/** Re-encrypts one value; throws if neither key opens it (nothing is then changed). */
function reencrypt(oldKey: string, newKey: string, enc: string): string | null {
  try {
    return encryptSecret(newKey, decryptSecret(oldKey, enc));
  } catch {
    decryptSecret(newKey, enc); // throws when the value is unreadable with both keys
    return null; // already on the new key
  }
}

export async function rotateEncryptionKey(db: Db, oldKey: string, newKey: string): Promise<RotateResult> {
  if (Buffer.from(oldKey, "base64").length !== 32 || Buffer.from(newKey, "base64").length !== 32) {
    throw new Error("Both keys must be 32 bytes, base64-encoded.");
  }
  if (oldKey === newKey) throw new Error("The old and new keys are the same.");
  const out: RotateResult = { rotated: 0, alreadyNew: 0 };
  const step = (enc: string) => {
    const next = reencrypt(oldKey, newKey, enc);
    if (next === null) out.alreadyNew++;
    else out.rotated++;
    return next;
  };

  await db.tx(async (t) => {
    const { rows: settings } = await t.query<{ id: string; s: string | null; r: string | null }>(
      `select id, zoho_client_secret_enc as s, zoho_refresh_token_enc as r from zoho_orgs
        where zoho_client_secret_enc is not null or zoho_refresh_token_enc is not null for update`,
    );
    for (const row of settings) {
      const s = row.s ? step(row.s) : null;
      const r = row.r ? step(row.r) : null;
      if (s || r) {
        await t.query(
          `update zoho_orgs set zoho_client_secret_enc = coalesce($2, zoho_client_secret_enc),
                  zoho_refresh_token_enc = coalesce($3, zoho_refresh_token_enc) where id = $1`,
          [row.id, s, r],
        );
      }
    }

    const { rows: keys } = await t.query<{ company_id: string; key_type: string; key_id: string; value_enc: string }>(
      "select company_id, key_type, key_id, value_enc from wa_auth_keys for update",
    );
    for (const k of keys) {
      const next = step(k.value_enc);
      if (next) {
        await t.query("update wa_auth_keys set value_enc = $4 where company_id = $1 and key_type = $2 and key_id = $3", [
          k.company_id,
          k.key_type,
          k.key_id,
          next,
        ]);
      }
    }

    const { rows: parts } = await t.query<{ file_id: string; idx: number; data: Buffer }>("select file_id, idx, data from send_file_parts for update");
    for (const p of parts) {
      let next: Buffer | null;
      try {
        next = encryptBytes(newKey, decryptBytes(oldKey, Buffer.from(p.data)));
      } catch {
        decryptBytes(newKey, Buffer.from(p.data)); // throws when unreadable with both keys
        next = null;
      }
      if (next === null) {
        out.alreadyNew++;
        continue;
      }
      out.rotated++;
      await t.query("update send_file_parts set data = $3 where file_id = $1 and idx = $2", [p.file_id, p.idx, next]);
    }
  });
  return out;
}

async function main() {
  const env = loadEnv();
  const oldKey = process.env.OLD_ENCRYPTION_KEY;
  if (!oldKey) throw new Error("Set OLD_ENCRYPTION_KEY to the current key and ENCRYPTION_KEY to the new one.");
  const db = pgDb(getPool(env));
  try {
    const r = await rotateEncryptionKey(db, oldKey, env.ENCRYPTION_KEY);
    console.log(`Re-encrypted ${r.rotated} value(s); ${r.alreadyNew} already used the new key.`);
    console.log("Now start the API with the new ENCRYPTION_KEY and remove OLD_ENCRYPTION_KEY.");
  } finally {
    await closePool();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`Key rotation failed, nothing was changed: ${(err as Error).message}`);
    process.exit(1);
  });
}
