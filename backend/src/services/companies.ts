import type { Env } from "../config/env.js";
import { isUniqueViolation, type Db } from "../db/db.js";
import { HttpError, notFound } from "../lib/errors.js";
import { generatePasscode, isWeakPasscode, lookupHash } from "../lib/passcode.js";
import { forgetCompanySessions } from "../lib/sessionCache.js";

export type CompanyStatus = "active" | "disabled";

/** What the admin API returns. Never contains passcode data. */
export interface CompanySummary {
  id: string;
  name: string;
  contactName: string | null;
  contactPhone: string | null;
  status: CompanyStatus;
  createdAt: string;
  lastLoginAt: string | null;
  /** When the first organization was connected (null: none connected yet). */
  zohoConnectedAt: string | null;
  /** Zoho Books organizations the admin added, and how many the company has connected. */
  orgCount: number;
  orgsConnected: number;
  waConnectedAt: string | null;
}
export interface CompanyDetail extends CompanySummary {
  notes: string | null;
  /** WhatsApp number as Meta reports it (never the token). */
  waDisplayNumber: string | null;
  passcodeLastRotatedAt: string;
  updatedAt: string;
}

const SUMMARY_COLUMNS = `
  c.id, c.name, c.contact_name, c.contact_phone, c.status, c.created_at, c.last_login_at,
  zo.zoho_connected_at, coalesce(zo.org_count, 0) as org_count, coalesce(zo.connected_count, 0) as connected_count,
  cs.wa_connected_at`;

/** Per company: its organizations, how many are connected, and when the first was connected. */
const ORGS_JOIN = `left join lateral (
    select count(*)::int as org_count,
           count(*) filter (where o.zoho_refresh_token_enc is not null and o.zoho_connected_at is not null)::int as connected_count,
           min(o.zoho_connected_at) filter (where o.zoho_refresh_token_enc is not null) as zoho_connected_at
      from zoho_orgs o where o.company_id = c.id) zo on true`;

type SummaryRow = {
  id: string;
  name: string;
  contact_name: string | null;
  contact_phone: string | null;
  status: CompanyStatus;
  created_at: Date;
  last_login_at: Date | null;
  zoho_connected_at: Date | null;
  org_count: number;
  connected_count: number;
  wa_connected_at: Date | null;
};
type DetailRow = SummaryRow & { notes: string | null; passcode_last_rotated_at: Date; updated_at: Date; wa_display_number: string | null };

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

function toSummary(r: SummaryRow): CompanySummary {
  return {
    id: r.id,
    name: r.name,
    contactName: r.contact_name,
    contactPhone: r.contact_phone,
    status: r.status,
    createdAt: iso(r.created_at)!,
    lastLoginAt: iso(r.last_login_at),
    zohoConnectedAt: iso(r.zoho_connected_at),
    orgCount: Number(r.org_count),
    orgsConnected: Number(r.connected_count),
    waConnectedAt: iso(r.wa_connected_at),
  };
}
function toDetail(r: DetailRow): CompanyDetail {
  return {
    ...toSummary(r),
    notes: r.notes,
    waDisplayNumber: r.wa_display_number,
    passcodeLastRotatedAt: iso(r.passcode_last_rotated_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

// ── list ─────────────────────────────────────────────────────────────────────
export interface ListParams {
  q?: string;
  filter: "all" | "active" | "disabled" | "needs_setup";
  sort: "name" | "created_at" | "last_login_at" | "status";
  dir: "asc" | "desc";
  page: number;
  pageSize: number;
}

export async function listCompanies(db: Db, p: ListParams) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (p.q) {
    args.push(`%${p.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(c.name ilike $${args.length} or c.contact_name ilike $${args.length} or c.contact_phone ilike $${args.length})`);
  }
  if (p.filter === "active" || p.filter === "disabled") {
    args.push(p.filter);
    where.push(`c.status = $${args.length}`);
  } else if (p.filter === "needs_setup") {
    where.push("(zo.connected_count = 0 or zo.connected_count is null or cs.wa_connected_at is null)");
  }
  const whereSql = where.length ? `where ${where.join(" and ")}` : "";
  // sort column is from a fixed enum, never user text
  const order = `c.${p.sort} ${p.dir === "asc" ? "asc" : "desc"} nulls last, c.id`;

  const from = `from companies c left join company_settings cs on cs.company_id = c.id ${ORGS_JOIN}`;
  const [items, total, counts] = await Promise.all([
    db.query<SummaryRow>(
      `select ${SUMMARY_COLUMNS} ${from} ${whereSql} order by ${order} limit ${p.pageSize} offset ${(p.page - 1) * p.pageSize}`,
      args,
    ),
    db.query<{ n: number }>(`select count(*)::int as n ${from} ${whereSql}`, args),
    db.query<{ total: number; active: number; disabled: number; fully_set_up: number }>(
      `select count(*)::int as total,
              count(*) filter (where c.status = 'active')::int as active,
              count(*) filter (where c.status = 'disabled')::int as disabled,
              count(*) filter (where zo.connected_count > 0 and cs.wa_connected_at is not null)::int as fully_set_up
         ${from}`,
    ),
  ]);
  const k = counts.rows[0]!;
  return {
    items: items.rows.map(toSummary),
    total: total.rows[0]!.n,
    page: p.page,
    pageSize: p.pageSize,
    counts: { total: k.total, active: k.active, disabled: k.disabled, fullySetUp: k.fully_set_up },
  };
}

export async function getCompany(db: Db, id: string): Promise<CompanyDetail> {
  const { rows } = await db.query<DetailRow>(
    `select ${SUMMARY_COLUMNS}, c.notes, c.passcode_last_rotated_at, c.updated_at, cs.wa_display_number
       from companies c left join company_settings cs on cs.company_id = c.id ${ORGS_JOIN} where c.id = $1`,
    [id],
  );
  if (!rows[0]) throw notFound("Company not found.");
  return toDetail(rows[0]);
}

// ── passcodes ────────────────────────────────────────────────────────────────
export type PasscodeChoice = { mode: "auto" } | { mode: "manual"; passcode: string };

const IN_USE = "This passcode is already in use. Choose another or auto-generate.";

function validateManual(passcode: string) {
  if (!/^\d{6}$/.test(passcode)) throw new HttpError(400, "Passcode must be exactly 6 digits.");
  if (isWeakPasscode(passcode)) {
    throw new HttpError(400, "This passcode is too easy to guess. Avoid repeated or sequential digits.");
  }
}

async function lookupInUse(db: Db, lookup: string, exceptId?: string) {
  const { rows } = await db.query("select 1 from companies where passcode_lookup = $1 and id is distinct from $2", [
    lookup,
    exceptId ?? null,
  ]);
  return rows.length > 0;
}

/**
 * Picks a passcode and runs `write(lookup)`. Auto mode retries on collisions
 * (checked up front and, for races, via the unique index).
 */
async function withPasscode<T>(
  db: Db,
  env: Env,
  choice: PasscodeChoice,
  exceptId: string | undefined,
  write: (tx: Db, lookup: string) => Promise<T>,
): Promise<{ passcode: string; result: T }> {
  if (choice.mode === "manual") validateManual(choice.passcode);
  for (let attempt = 0; attempt < 20; attempt++) {
    const passcode = choice.mode === "manual" ? choice.passcode : generatePasscode(6);
    const lookup = lookupHash(env.PASSCODE_PEPPER, passcode);
    if (await lookupInUse(db, lookup, exceptId)) {
      if (choice.mode === "manual") throw new HttpError(409, IN_USE);
      continue;
    }
    try {
      return { passcode, result: await db.tx((tx) => write(tx, lookup)) };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      if (choice.mode === "manual") throw new HttpError(409, IN_USE);
    }
  }
  throw new HttpError(503, "Couldn't generate a unique passcode. Please try again.");
}

// ── writes ───────────────────────────────────────────────────────────────────
export interface CompanyFields {
  name: string;
  contactName?: string | null;
  contactPhone?: string | null;
  notes?: string | null;
}

export async function createCompany(db: Db, env: Env, fields: CompanyFields, choice: PasscodeChoice) {
  const { passcode, result: id } = await withPasscode(db, env, choice, undefined, async (t, lookup) => {
      const { rows } = await t.query<{ id: string }>(
        `insert into companies (name, contact_name, contact_phone, notes, passcode_lookup)
         values ($1, $2, $3, $4, $5) returning id`,
        [fields.name, fields.contactName ?? null, fields.contactPhone ?? null, fields.notes ?? null, lookup],
      );
      const id = rows[0]!.id;
      await t.query("insert into company_settings (company_id, currency) values ($1, $2)", [id, env.DEFAULT_CURRENCY]);
      return id;
  });
  return { company: await getCompany(db, id), passcode };
}

export async function updateCompany(db: Db, id: string, fields: Partial<CompanyFields>) {
  const sets: string[] = [];
  const args: unknown[] = [];
  const map: Record<keyof CompanyFields, string> = {
    name: "name",
    contactName: "contact_name",
    contactPhone: "contact_phone",
    notes: "notes",
  };
  for (const key of Object.keys(map) as (keyof CompanyFields)[]) {
    if (fields[key] !== undefined) {
      args.push(fields[key]);
      sets.push(`${map[key]} = $${args.length}`);
    }
  }
  if (sets.length) {
    args.push(id);
    const { rows } = await db.query(`update companies set ${sets.join(", ")} where id = $${args.length} returning id`, args);
    if (!rows[0]) throw notFound("Company not found.");
    forgetCompanySessions([id]);
  }
  return getCompany(db, id);
}

/** New passcode; old one stops working and every session of the company is revoked. */
export async function resetPasscode(db: Db, env: Env, id: string, choice: PasscodeChoice) {
  await getCompany(db, id);
  const { passcode } = await withPasscode(db, env, choice, id, async (t, lookup) => {
    await t.query(
      `update companies set passcode_lookup = $1, passcode_last_rotated_at = now(),
              session_version = session_version + 1 where id = $2`,
      [lookup, id],
    );
  });
  forgetCompanySessions([id]);
  return { company: await getCompany(db, id), passcode };
}

/** Disabling revokes all sessions of the company(ies). Returns the ids that changed. */
export async function setStatus(db: Db, ids: string[], status: CompanyStatus): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `update companies
        set status = $1,
            session_version = session_version + case when $1 = 'disabled' then 1 else 0 end
      where id = any($2::uuid[]) and status <> $1
      returning id`,
    [status, ids],
  );
  forgetCompanySessions(rows.map((r) => r.id));
  return rows.map((r) => r.id);
}
