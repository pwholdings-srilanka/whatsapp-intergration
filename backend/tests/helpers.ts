import { PGlite } from "@electric-sql/pglite";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv, type Env } from "../src/config/env.js";
import type { Db, Row } from "../src/db/db.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { resetAccessTokens } from "../src/lib/zoho.js";

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/db/migrations");

export const TEST_ENV_VARS = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused",
  PASSCODE_PEPPER: "p".repeat(48),
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "s".repeat(48),
  ADMIN_BOOTSTRAP_PASSCODE: "48201937",
  // Tests change rows with SQL directly; the cache has its own tests.
  SESSION_CACHE_SECONDS: "0",
} as const;

export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({ ...TEST_ENV_VARS, ...overrides });
}

/** Real Postgres 17 (WASM, in-process) with every migration applied. */
export async function createTestDb(): Promise<{ db: Db; pg: PGlite }> {
  resetAccessTokens(); // tests reuse the same fake refresh tokens; each starts without cached access tokens
  const pg = new PGlite();
  // Supabase roles the migrations revoke privileges from.
  await pg.exec("create role anon; create role authenticated;");
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) await pg.exec(await readFile(path.join(migrationsDir, f), "utf8"));

  const wrap = (q: { query: PGlite["query"] }): Db => {
    const db: Db = {
      async query<T extends Row>(text: string, params?: unknown[]) {
        const r = await q.query<T>(text, params as unknown[]);
        return { rows: r.rows };
      },
      tx: (fn) => (q === pg ? pg.transaction((t) => fn(wrap(t))) : fn(db)),
    };
    return db;
  };
  return { db: wrap(pg), pg };
}

/** The company's first organization (zoho_orgs.id). */
export async function orgOf(db: Db, companyId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from zoho_orgs where company_id = $1 order by created_at, id limit 1", [
    companyId,
  ]);
  if (!rows[0]) throw new Error("the company has no organization");
  return rows[0].id;
}

/** The company's first organization: requests from `agent` are about it (X-Org-Id). Returns its id. */
export async function useOrg(db: Db, agent: { set(name: string, value: string): unknown }, companyId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from zoho_orgs where company_id = $1 order by created_at, id limit 1", [
    companyId,
  ]);
  if (!rows[0]) throw new Error("the company has no organization");
  agent.set("X-Org-Id", rows[0].id);
  return rows[0].id;
}

/**
 * Adds a Zoho Books organization to a company and returns its id (zoho_orgs.id).
 * Connected by default (encrypted test secret and refresh token); `columns` sets more zoho_orgs
 * columns (values are parameters).
 */
export async function addOrg(
  db: Db,
  env: Env,
  companyId: string,
  o: { dc?: string; clientId?: string; zohoOrgId?: string; connected?: boolean; columns?: Record<string, unknown> } = {},
): Promise<string> {
  const cols: Record<string, unknown> = {
    company_id: companyId,
    zoho_dc: o.dc ?? "com",
    zoho_client_id: o.clientId ?? "1000.C",
    zoho_client_secret_enc: encryptSecret(env.ENCRYPTION_KEY, "secret-value-123"),
    zoho_org_id: o.zohoOrgId ?? "60001",
    ...(o.connected === false ? {} : { zoho_refresh_token_enc: encryptSecret(env.ENCRYPTION_KEY, "1000.refresh"), zoho_connected_at: new Date() }),
    ...o.columns,
  };
  const keys = Object.keys(cols);
  const { rows } = await db.query<{ id: string }>(
    `insert into zoho_orgs (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    keys.map((k) => cols[k]),
  );
  return rows[0]!.id;
}
