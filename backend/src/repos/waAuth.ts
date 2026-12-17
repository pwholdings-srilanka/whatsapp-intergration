import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from "baileys";
import type { Db } from "../db/db.js";
import { decryptSecret, encryptSecret } from "../lib/crypto.js";

/**
 * The WhatsApp linked-device session of one company, stored in wa_auth_keys.
 * Every value is encrypted (AES-256-GCM); the company id is always the first argument
 * and comes from the session or the server's own session manager, never from a request.
 */

const CREDS = { type: "creds", id: "creds" } as const;

const encode = (key: string, value: unknown) => encryptSecret(key, JSON.stringify(value, BufferJSON.replacer));
const decode = (key: string, enc: string): unknown => JSON.parse(decryptSecret(key, enc), BufferJSON.reviver);

/** True when the company has a stored (linked) WhatsApp session. */
export async function hasWaSession(db: Db, companyId: string): Promise<boolean> {
  const { rows } = await db.query("select 1 from wa_auth_keys where company_id = $1 and key_type = $2 and key_id = $3", [
    companyId,
    CREDS.type,
    CREDS.id,
  ]);
  return rows.length > 0;
}

/** Companies (active only) with a stored session: reconnected when the API starts. */
export async function companiesWithWaSession(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ company_id: string }>(
    `select k.company_id from wa_auth_keys k join companies c on c.id = k.company_id
      where k.key_type = $1 and k.key_id = $2 and c.status = 'active'`,
    [CREDS.type, CREDS.id],
  );
  return rows.map((r) => r.company_id);
}

export async function clearWaSession(db: Db, companyId: string): Promise<void> {
  await db.query("delete from wa_auth_keys where company_id = $1", [companyId]);
}

async function upsert(db: Db, encKey: string, companyId: string, entries: { type: string; id: string; value: unknown }[]) {
  if (!entries.length) return;
  await db.query(
    `insert into wa_auth_keys (company_id, key_type, key_id, value_enc)
     select $1, t, i, v from unnest($2::text[], $3::text[], $4::text[]) as x(t, i, v)
     on conflict (company_id, key_type, key_id) do update set value_enc = excluded.value_enc, updated_at = now()`,
    [companyId, entries.map((e) => e.type), entries.map((e) => e.id), entries.map((e) => encode(encKey, e.value))],
  );
}

async function remove(db: Db, companyId: string, refs: { type: string; id: string }[]) {
  if (!refs.length) return;
  await db.query(
    `delete from wa_auth_keys where company_id = $1
        and (key_type, key_id) in (select t, i from unnest($2::text[], $3::text[]) as x(t, i))`,
    [companyId, refs.map((r) => r.type), refs.map((r) => r.id)],
  );
}

/** Auth state for the WhatsApp library, backed by Postgres. */
export async function dbAuthState(
  db: Db,
  encKey: string,
  companyId: string,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const { rows } = await db.query<{ value_enc: string }>(
    "select value_enc from wa_auth_keys where company_id = $1 and key_type = $2 and key_id = $3",
    [companyId, CREDS.type, CREDS.id],
  );
  let creds: AuthenticationCreds;
  try {
    creds = rows[0] ? (decode(encKey, rows[0].value_enc) as AuthenticationCreds) : initAuthCreds();
  } catch {
    // Unreadable (e.g. ENCRYPTION_KEY rotated): start over with a new QR code.
    await clearWaSession(db, companyId);
    creds = initAuthCreds();
  }

  const revive = <T extends keyof SignalDataTypeMap>(type: T, value: unknown): SignalDataTypeMap[T] =>
    (type === "app-state-sync-key"
      ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>)
      : value) as SignalDataTypeMap[T];

  const keys: SignalKeyStore = {
    async get(type, ids) {
      const out: { [id: string]: SignalDataTypeMap[typeof type] } = {};
      if (!ids.length) return out;
      const { rows: found } = await db.query<{ key_id: string; value_enc: string }>(
        "select key_id, value_enc from wa_auth_keys where company_id = $1 and key_type = $2 and key_id = any($3::text[])",
        [companyId, type, ids],
      );
      for (const r of found) {
        try {
          out[r.key_id] = revive(type, decode(encKey, r.value_enc));
        } catch {
          // An unreadable record is treated as missing; the library recreates it.
        }
      }
      return out;
    },
    async set(data: SignalDataSet) {
      const put: { type: string; id: string; value: unknown }[] = [];
      const del: { type: string; id: string }[] = [];
      for (const [type, records] of Object.entries(data)) {
        for (const [id, value] of Object.entries(records ?? {})) {
          if (value === null || value === undefined) del.push({ type, id });
          else put.push({ type, id, value });
        }
      }
      await db.tx(async (t) => {
        await upsert(t, encKey, companyId, put);
        await remove(t, companyId, del);
      });
    },
    async clear() {
      await db.query("delete from wa_auth_keys where company_id = $1 and key_type <> $2", [companyId, CREDS.type]);
    },
    async *listIds(type) {
      const { rows: ids } = await db.query<{ key_id: string }>(
        "select key_id from wa_auth_keys where company_id = $1 and key_type = $2",
        [companyId, type],
      );
      for (const r of ids) yield r.key_id;
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => upsert(db, encKey, companyId, [{ ...CREDS, value: creds }]),
  };
}
