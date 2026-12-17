import type { Db } from "../db/db.js";
import { HttpError, notFound } from "../lib/errors.js";
import { isUniqueViolation } from "../db/db.js";
import { STARTER_TEMPLATES, type TemplateKind } from "../lib/messageTemplate.js";

/**
 * Message templates of one Zoho Books organization, one set per document type ("invoice",
 * "estimate", ...). The organization is always one the session's company owns (checked by
 * requireOrg); limits and the default are per organization and type.
 */

export interface MessageTemplate {
  id: string;
  name: string;
  body: string;
  isDefault: boolean;
  docType: TemplateKind;
  updatedAt: string;
}

export const MAX_TEMPLATES = 20;

type Row = { id: string; name: string; body: string; is_default: boolean; doc_type: TemplateKind; updated_at: Date };
const view = (r: Row): MessageTemplate => ({
  id: r.id,
  name: r.name,
  body: r.body,
  isDefault: r.is_default,
  docType: r.doc_type,
  updatedAt: new Date(r.updated_at).toISOString(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLS = "id, name, body, is_default, doc_type, updated_at";

async function rows(db: Db, orgId: string, kind: TemplateKind): Promise<Row[]> {
  const { rows } = await db.query<Row>(
    `select ${COLS} from message_templates where org_id = $1 and doc_type = $2 order by is_default desc, lower(name)`,
    [orgId, kind],
  );
  return rows;
}

/** Lists the company's templates of one kind; the starter templates are created the first time. */
export async function listTemplates(db: Db, orgId: string, kind: TemplateKind = "invoice"): Promise<MessageTemplate[]> {
  let found = await rows(db, orgId, kind);
  if (!found.length) {
    await db.tx(async (t) => {
      // Locks the organization's row so two first views can't both add the starters.
      await t.query("select 1 from zoho_orgs where id = $1 for update", [orgId]);
      const again = await t.query("select 1 from message_templates where org_id = $1 and doc_type = $2 limit 1", [orgId, kind]);
      if (again.rows.length) return;
      for (const s of STARTER_TEMPLATES[kind]) {
        await t.query("insert into message_templates (org_id, name, body, is_default, doc_type) values ($1, $2, $3, $4, $5)", [
          orgId,
          s.name,
          s.body,
          s.isDefault,
          kind,
        ]);
      }
    });
    found = await rows(db, orgId, kind);
  }
  return found.map(view);
}

export async function getTemplate(db: Db, orgId: string, id: string): Promise<MessageTemplate> {
  if (!UUID.test(id)) throw notFound("Template not found.");
  const { rows } = await db.query<Row>(
    `select ${COLS} from message_templates where org_id = $1 and id = $2`,
    [orgId, id],
  );
  if (!rows[0]) throw notFound("Template not found.");
  return view(rows[0]);
}

const duplicateName = () => new HttpError(409, "You already have a template with this name.", { field: "name" });

export async function createTemplate(
  db: Db,
  orgId: string,
  t: { name: string; body: string; isDefault: boolean; docType?: TemplateKind },
) {
  const kind = t.docType ?? "invoice";
  return db.tx(async (tx) => {
    await tx.query("select 1 from zoho_orgs where id = $1 for update", [orgId]);
    const { rows: count } = await tx.query<{ n: number }>(
      "select count(*)::int as n from message_templates where org_id = $1 and doc_type = $2",
      [orgId, kind],
    );
    if ((count[0]?.n ?? 0) >= MAX_TEMPLATES) throw new HttpError(409, `You can keep up to ${MAX_TEMPLATES} templates. Delete one first.`);
    const first = (count[0]?.n ?? 0) === 0;
    if (t.isDefault && !first) {
      await tx.query("update message_templates set is_default = false where org_id = $1 and doc_type = $2 and is_default", [orgId, kind]);
    }
    try {
      const { rows } = await tx.query<Row>(
        `insert into message_templates (org_id, name, body, is_default, doc_type) values ($1, $2, $3, $4, $5)
         returning ${COLS}`,
        [orgId, t.name, t.body, t.isDefault || first, kind],
      );
      return view(rows[0]!);
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateName();
      throw err;
    }
  });
}

export async function updateTemplate(db: Db, orgId: string, id: string, t: { name: string; body: string; isDefault: boolean }) {
  const before = await getTemplate(db, orgId, id);
  return db.tx(async (tx) => {
    if (t.isDefault) {
      await tx.query(
        "update message_templates set is_default = false where org_id = $1 and doc_type = $3 and is_default and id <> $2",
        [orgId, id, before.docType],
      );
    }
    try {
      // A template stays the default until another one is made the default.
      const { rows } = await tx.query<Row>(
        `update message_templates set name = $3, body = $4, is_default = (is_default or $5)
          where org_id = $1 and id = $2
          returning ${COLS}`,
        [orgId, id, t.name, t.body, t.isDefault],
      );
      return view(rows[0]!);
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateName();
      throw err;
    }
  });
}

/** Deletes a template. The last one of its type can't be deleted; if the default goes, the next one becomes the default. */
export async function deleteTemplate(db: Db, orgId: string, id: string) {
  const t = await getTemplate(db, orgId, id);
  await db.tx(async (tx) => {
    await tx.query("select 1 from zoho_orgs where id = $1 for update", [orgId]);
    const { rows: count } = await tx.query<{ n: number }>(
      "select count(*)::int as n from message_templates where org_id = $1 and doc_type = $2",
      [orgId, t.docType],
    );
    if ((count[0]?.n ?? 0) <= 1) throw new HttpError(409, "Keep at least one template. Edit this one instead.");
    await tx.query("delete from message_templates where org_id = $1 and id = $2", [orgId, id]);
    if (t.isDefault) {
      await tx.query(
        `update message_templates set is_default = true
          where id = (select id from message_templates where org_id = $1 and doc_type = $2 order by lower(name) limit 1)`,
        [orgId, t.docType],
      );
    }
  });
}

export async function defaultTemplate(db: Db, orgId: string, kind: TemplateKind = "invoice"): Promise<MessageTemplate> {
  const all = await listTemplates(db, orgId, kind);
  return all.find((t) => t.isDefault) ?? all[0]!;
}
