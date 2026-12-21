import express, { Router } from "express";
import { z } from "zod";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { sameNonce } from "../lib/oauthState.js";
import { TEMPLATE_KINDS, placeholdersFor, unknownPlaceholders, type TemplateKind } from "../lib/messageTemplate.js";
import { isCountry } from "../lib/phone.js";
import { requireCompany, requireOrg } from "../middleware/session.js";
import { broadcastRouter } from "./broadcast.js";
import { copySyncChoices, getSyncRow, getWaRow, updateSyncRow } from "../repos/companySettings.js";
import { createTemplate, deleteTemplate, getTemplate, listTemplates, updateTemplate } from "../repos/messageTemplates.js";
import type { JobQueue } from "../services/queue.js";
import {
  INVOICE_SORTS,
  INVOICE_VIEWS,
  dashboard,
  invoiceChanges,
  invoiceCounts,
  invoiceDetail,
  invoicePdf,
  listInvoices,
} from "../services/portal.js";
import { copyDocumentSettings, getDocumentSettings, updateDocumentSettings } from "../services/documents.js";
import {
  DOC_SORTS,
  DOC_VIEWS,
  documentApplied,
  documentChanges,
  documentDetail,
  documentPdf,
  documentSummaries,
  listDocuments,
} from "../services/documentPortal.js";
import { MAX_PER_REQUEST, queueDocumentSends, queueSends, sendOptions, undoBatch } from "../services/send.js";
import { addPart, removeUpload, startUpload } from "../services/sendFiles.js";
import { getSyncStatus, requestSync } from "../services/sync.js";
import { getWhatsApp, sendTestMessage, whatsAppSummary } from "../services/whatsapp.js";
import type { WaSessions } from "../services/waSessions.js";
import { DOC_TYPES, type DocType } from "../zoho/modules/types.js";
import {
  OAUTH_TTL_SECONDS,
  chooseInvoiceTemplate,
  disconnectCompanyZoho,
  finishZohoConnect,
  getCompanyZoho,
  getInvoiceTemplates,
  isUuid,
  addRelatedOrgs,
  listCompanyOrgs,
  listRelatedOrgs,
  startZohoConnect,
} from "../services/zoho.js";

/** Binds the OAuth round trip to this browser. Lax so it survives Zoho's top-level redirect back. */
export const ZOHO_OAUTH_COOKIE = "wp_zoho_oauth";
const CALLBACK_PATH = "/api/zoho/callback";

const TemplateKindParam = z.enum(TEMPLATE_KINDS as [TemplateKind, ...TemplateKind[]]);

const TemplateBody = z
  .object({
    name: z.string().trim().min(1, "Enter a name.").max(60, "Use 60 characters or fewer."),
    body: z.string().trim().min(1, "Enter the message text.").max(1000, "Use 1,000 characters or fewer."),
    isDefault: z.boolean().default(false),
    /** Only when creating; a template keeps its type. */
    docType: TemplateKindParam.optional(),
  })
  .strict();

/** The fields a template may use depend on its document type. */
function checkPlaceholders(body: string, kind: TemplateKind) {
  const bad = unknownPlaceholders(body, kind);
  if (bad.length) {
    throw new HttpError(
      400,
      `Unknown field ${bad.map((b) => `{${b}}`).join(", ")}. Use ${placeholdersFor(kind).map((p) => `{${p}}`).join(", ")}.`,
      { field: "body" },
    );
  }
}

/** A template id from the URL; anything that isn't a uuid is simply "not found". */
const templateId = (v: string) => {
  if (!z.uuid().safeParse(v).success) throw new HttpError(404, "Template not found.");
  return v;
};

const ZohoTemplateBody = z.object({
  templateId: z
    .string()
    .regex(/^\d{1,30}$/, "Choose a template.")
    .nullable(),
});

export const SYNC_STATUSES = ["sent", "overdue", "partially_paid", "unpaid", "paid", "draft"] as const;
const SyncBody = z.object({
  auto: z.boolean(),
  statuses: z.array(z.enum(SYNC_STATUSES)).min(1, "Choose at least one invoice status.").max(SYNC_STATUSES.length),
  defaultCountry: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => isCountry(c), "Choose a country."),
});

const TypedPhone = z.string().trim().min(1, "Enter a mobile number.").max(30, "Enter a valid mobile number, e.g. +94 77 123 4567.");

const SendBody = z
  .object({
    invoiceIds: z
      .array(z.uuid("Choose invoices to send."))
      .min(1, "Choose at least one invoice.")
      .max(MAX_PER_REQUEST, `Send at most ${MAX_PER_REQUEST} invoices at a time.`),
    resend: z.boolean().default(false),
    body: z.string().trim().min(1, "Enter the message text.").max(1000, "Use 1,000 characters or fewer."),
    zohoTemplateId: z.string().regex(/^\d{1,30}$/, "Choose a Zoho invoice template.").nullable().optional(),
    templateId: z.uuid().nullable().optional(),
    saveToTemplate: z.boolean().default(false),
    /** Send this one item to another number, for this send only (never saved). */
    phone: TypedPhone.optional(),
    /** Extra files (uploaded with /send-files) sent after the PDF, to everyone in this send. */
    fileIds: z.array(z.uuid("File not found. Choose it again.")).max(3, "Attach at most 3 files.").optional(),
  })
  .strict();

const DocumentSendBody = z
  .object({
    docType: z.enum(DOC_TYPES as [DocType, ...DocType[]]),
    documentIds: z
      .array(z.uuid("Choose documents to send."))
      .min(1, "Choose at least one document.")
      .max(MAX_PER_REQUEST, `Send at most ${MAX_PER_REQUEST} documents at a time.`),
    resend: z.boolean().default(false),
    body: z.string().trim().min(1, "Enter the message text.").max(1000, "Use 1,000 characters or fewer."),
    templateId: z.uuid().nullable().optional(),
    saveToTemplate: z.boolean().default(false),
    /** Send this one item to another number, for this send only (never saved). */
    phone: TypedPhone.optional(),
    /** Extra files (uploaded with /send-files) sent after the PDF, to everyone in this send. */
    fileIds: z.array(z.uuid("File not found. Choose it again.")).max(3, "Attach at most 3 files.").optional(),
  })
  .strict();

/** A part of a file upload: base64, at most 3 MB of bytes (~4 MB of text). */
const UploadPart = z
  .object({
    index: z.number().int().min(0).max(9),
    data: z
      .string()
      .min(1)
      .max(4 * 1024 * 1024 + 16)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, "The upload got out of step. Choose the file again."),
  })
  .strict();

const DocTypeSetting = z
  .object({
    enabled: z.boolean(),
    statuses: z.array(z.string().regex(/^[a-z_]{1,40}$/)).max(12).optional(),
  })
  .strict();
const DocumentSettingsBody = z
  .object({
    estimate: DocTypeSetting,
    salesorder: DocTypeSetting,
    purchaseorder: DocTypeSetting,
    customerpayment: DocTypeSetting,
    vendorpayment: DocTypeSetting,
  })
  .partial()
  .strict();

const flag = z
  .enum(["1", "true", "0", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");
const day = z.iso.date().optional();
const ListQuery = z.object({
  view: z.enum(INVOICE_VIEWS).default("unsent"),
  q: z.string().trim().max(100).optional(),
  overdue: flag,
  dueWeek: flag,
  dueSoon: flag,
  noNumber: flag,
  dueFrom: day,
  dueTo: day,
  sort: z.enum(INVOICE_SORTS).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

const DocListQuery = z.object({
  docType: z.enum(DOC_TYPES as [DocType, ...DocType[]]),
  view: z.enum(DOC_VIEWS).default("unsent"),
  q: z.string().trim().max(100).optional(),
  dueWeek: flag,
  noNumber: flag,
  sort: z.enum(DOC_SORTS).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * Signed-in company endpoints (/api/app/*). The company id always comes from the session.
 * Most endpoints are about one of the company's Zoho Books organizations, named by the browser in
 * the X-Org-Id header (or ?org= on links): requireOrg checks it is one of this company's. WhatsApp
 * is the company's, shared by every organization.
 */
export function appRouter(env: Env, db: Db, wa: WaSessions, jobs: JobQueue) {
  const r = Router();
  r.use(requireCompany(env, db));
  const cid = (res: { locals: Express.Locals }) => res.locals.company!.company.id;
  const oid = (res: { locals: Express.Locals }) => res.locals.org!.id;
  const scope = (res: { locals: Express.Locals }) => ({ companyId: cid(res), orgId: oid(res) });

  // ── company-wide (no organization needed) ──

  /** The company's organizations: the chooser after sign-in and the switcher. */
  r.get("/orgs", async (_req, res) => {
    res.json({ company: res.locals.company!.company, orgs: await listCompanyOrgs(db, cid(res)) });
  });

  // ── WhatsApp: linked by scanning a QR code with the company's phone (one for every organization) ──
  r.get("/settings/whatsapp", async (_req, res) => {
    res.json({ whatsapp: await getWhatsApp(db, wa, cid(res)) });
  });

  /** Shows a QR code (not linked) or reconnects a linked phone. */
  r.post("/settings/whatsapp/connect", async (_req, res) => {
    await wa.connect(cid(res));
    res.json({ whatsapp: await getWhatsApp(db, wa, cid(res)) });
  });

  /** Unlinks the portal from the phone and deletes the stored session (for every organization). */
  r.post("/settings/whatsapp/logout", async (_req, res) => {
    await wa.logout(cid(res));
    res.json({ whatsapp: await getWhatsApp(db, wa, cid(res)) });
  });

  // ── everything below is about one organization ──
  r.use(requireOrg(env, db));

  // ── header status (WhatsApp dot, Zoho, the organization and the switcher's list) ──
  r.get("/status", async (_req, res) => {
    const id = cid(res);
    const org = oid(res);
    const [row, whatsapp, zoho, sync, counts, documents, orgs] = await Promise.all([
      getWaRow(db, id),
      whatsAppSummary(db, wa, id),
      getCompanyZoho(db, org),
      getSyncStatus(db, org),
      invoiceCounts(db, org),
      documentSummaries(db, org),
      listCompanyOrgs(db, id),
    ]);
    const current = orgs.find((o) => o.id === org)!;
    res.json({
      company: { ...res.locals.company!.company, currency: row.currency },
      /** senderName fills {company_name} in messages (the organization's Zoho name, else the company's). */
      org: { id: current.id, name: current.name, zohoOrgId: current.zohoOrgId, senderName: current.zohoName ?? res.locals.company!.company.name },
      orgs,
      whatsapp,
      zoho: {
        configured: zoho.configured,
        connected: zoho.connected,
        needsReconnect: zoho.needsReconnect,
        missingDocScopes: zoho.missingDocScopes,
      },
      sync,
      counts,
      /** The document types turned on, with sidebar counts. */
      documents,
    });
  });

  // ── Home ──
  r.get("/dashboard", async (_req, res) => {
    const id = cid(res);
    // All at once: the WhatsApp state is only needed for the setup steps at the end.
    const linked = whatsAppSummary(db, wa, id).then((w) => w.state !== "not_linked");
    const [d, documents] = await Promise.all([dashboard(db, env, oid(res), linked), documentSummaries(db, oid(res))]);
    res.json({ ...d, documents });
  });

  // ── invoice sync ("Sync now"; one sync per company at a time) ──
  r.post("/sync", async (_req, res) => {
    const out = await requestSync(db, jobs, oid(res));
    res.status(out.alreadyRunning ? 200 : 202).json({ sync: out, alreadyRunning: out.alreadyRunning });
  });

  r.get("/sync/status", async (_req, res) => {
    res.json({ sync: await getSyncStatus(db, oid(res)) });
  });

  // ── invoices and sending ──
  r.get("/invoices", async (req, res) => {
    const { q, ...rest } = ListQuery.parse(req.query);
    res.json(await listInvoices(db, env, oid(res), { ...rest, search: q || undefined }));
  });

  /** Changed since `since` (ISO time); the browser polls this every 15 s while the tab is visible. */
  r.get("/invoices/changes", async (req, res) => {
    const { since } = z.object({ since: z.iso.datetime({ offset: true }) }).parse(req.query);
    res.json(await invoiceChanges(db, oid(res), new Date(since)));
  });

  r.get("/invoices/send/options", async (_req, res) => {
    res.json(await sendOptions(db, env, wa, scope(res)));
  });

  /** Queues invoices to send (one at a time, spaced out). 202 when something was queued. */
  r.post("/invoices/send", async (req, res) => {
    const body = SendBody.parse(req.body);
    const out = await queueSends(db, env, wa, jobs, scope(res), body);
    res.status(out.queued ? 202 : 200).json(out);
  });

  // ── extra files for a send: PDFs or images from the user's computer, uploaded in parts ──
  r.post("/send-files", async (req, res) => {
    const input = z
      .object({ name: z.string().trim().min(1, "Choose a file.").max(255, "The file name is too long."), size: z.number().int() })
      .strict()
      .parse(req.body);
    res.status(201).json({ file: await startUpload(db, scope(res), input) });
  });

  r.post("/send-files/:id/parts", express.json({ limit: "4500kb" }), async (req, res) => {
    res.json({ file: await addPart(db, env, scope(res), String(req.params.id), UploadPart.parse(req.body)) });
  });

  r.delete("/send-files/:id", async (req, res) => {
    await removeUpload(db, scope(res), String(req.params.id));
    res.json({ ok: true });
  });

  r.post("/invoices/send/undo", async (req, res) => {
    const { batchId } = z.object({ batchId: z.uuid() }).strict().parse(req.body);
    res.json(await undoBatch(db, jobs, cid(res), batchId));
  });

  // ── other documents: sending (screens come in Phase 12) ──
  /** Queues documents of one type, like invoices: same checks, pacing, daily limit and Undo. */
  r.post("/documents/send", async (req, res) => {
    const out = await queueDocumentSends(db, env, wa, jobs, scope(res), DocumentSendBody.parse(req.body));
    res.status(out.queued ? 202 : 200).json(out);
  });

  r.post("/documents/send/undo", async (req, res) => {
    const { batchId } = z.object({ batchId: z.uuid() }).strict().parse(req.body);
    res.json(await undoBatch(db, jobs, cid(res), batchId));
  });

  r.get("/documents", async (req, res) => {
    const { q, ...rest } = DocListQuery.parse(req.query);
    res.json(await listDocuments(db, env, oid(res), { ...rest, search: q || undefined }));
  });

  r.get("/documents/changes", async (req, res) => {
    const { since, docType } = z
      .object({ since: z.iso.datetime({ offset: true }), docType: z.enum(DOC_TYPES as [DocType, ...DocType[]]) })
      .parse(req.query);
    res.json(await documentChanges(db, oid(res), docType, new Date(since)));
  });

  r.get("/documents/:id", async (req, res) => {
    res.json(await documentDetail(db, oid(res), req.params.id));
  });

  /** Payments: the invoices or bills it was applied to, read from Zoho when opened. */
  r.get("/documents/:id/applied", async (req, res) => {
    res.json(await documentApplied(db, env, oid(res), req.params.id));
  });

  r.get("/documents/:id/pdf", async (req, res) => {
    const { pdf, fileName } = await documentPdf(db, env, oid(res), req.params.id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `${req.query.download === "1" ? "attachment" : "inline"}; filename="${fileName}"`,
      "Cache-Control": "private, no-store",
      "Content-Length": String(pdf.length),
    });
    res.end(pdf);
  });

  /** One invoice with its message history and a link to it in Zoho Books. */
  r.get("/invoices/:id", async (req, res) => {
    res.json(await invoiceDetail(db, oid(res), req.params.id));
  });

  /** The invoice PDF, fetched from Zoho and streamed through (not stored). */
  r.get("/invoices/:id/pdf", async (req, res) => {
    const { pdf, fileName } = await invoicePdf(db, env, oid(res), req.params.id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `${req.query.download === "1" ? "attachment" : "inline"}; filename="${fileName}"`,
      "Cache-Control": "private, no-store",
      "Content-Length": String(pdf.length),
    });
    res.end(pdf);
  });

  // ── Zoho Books, this organization (details come from the admin; the company connects) ──
  r.get("/settings/zoho", async (_req, res) => {
    res.json({ zoho: await getCompanyZoho(db, oid(res)) });
  });

  r.post("/settings/zoho/connect", async (_req, res) => {
    const s = res.locals.company!;
    const { url, nonce } = await startZohoConnect(db, env, s.company.id, oid(res), s.claims.ver);
    res.cookie(ZOHO_OAUTH_COOKIE, nonce, {
      httpOnly: true,
      secure: env.COOKIE_SECURE,
      sameSite: "lax",
      path: CALLBACK_PATH,
      maxAge: OAUTH_TTL_SECONDS * 1000,
    });
    res.json({ url });
  });

  r.post("/settings/zoho/disconnect", async (_req, res) => {
    res.json({ zoho: await disconnectCompanyZoho(db, oid(res)) });
  });

  /** Other organizations of the Zoho account this organization is connected with, not added yet. */
  r.get("/settings/zoho/related", async (_req, res) => {
    res.json(await listRelatedOrgs(db, env, cid(res), oid(res)));
  });

  /** Adds some of them, already connected (same authorization), and starts their first sync. */
  r.post("/settings/zoho/related", async (req, res) => {
    const { zohoOrgIds } = z
      .object({ zohoOrgIds: z.array(z.string().regex(/^\d{1,30}$/, "Organization not found.")).min(1, "Choose at least one organization.").max(20) })
      .strict()
      .parse(req.body);
    const ids = await addRelatedOrgs(db, env, cid(res), oid(res), zohoOrgIds);
    // They start with this organization's document types (Settings → Sync).
    if (ids.length) await copyDocumentSettings(db, jobs, cid(res), oid(res), ids).catch(() => 0);
    await Promise.all(ids.map((id) => requestSync(db, jobs, id).catch(() => {}))); // added either way
    res.status(ids.length ? 201 : 200).json({ added: ids.length, orgs: await listCompanyOrgs(db, cid(res)) });
  });

  r.get("/settings/zoho/templates", async (_req, res) => {
    res.json(await getInvoiceTemplates(db, env, oid(res)));
  });

  r.put("/settings/zoho/template", async (req, res) => {
    const { templateId } = ZohoTemplateBody.parse(req.body);
    res.json(await chooseInvoiceTemplate(db, env, oid(res), templateId));
  });

  // ── WhatsApp test message: the organization's default template ──
  r.post("/settings/whatsapp/test-message", async (req, res) => {
    const { to } = z.object({ to: z.string().trim().min(1, "Enter a mobile number.").max(30) }).parse(req.body);
    // {company} is the organization's name from Zoho (as in real sends), else the company's.
    const { rows } = await db.query<{ n: string | null }>("select zoho_org_name as n from zoho_orgs where id = $1", [oid(res)]);
    res.json(await sendTestMessage(db, env, wa, scope(res), rows[0]?.n ?? res.locals.company!.company.name, to));
  });

  // ── message templates ──
  // One set per document type: ?docType=estimate (default: invoice).
  r.get("/templates", async (req, res) => {
    const { docType } = z.object({ docType: TemplateKindParam.default("invoice") }).parse(req.query);
    res.json({ templates: await listTemplates(db, oid(res), docType) });
  });

  r.post("/templates", async (req, res) => {
    const body = TemplateBody.parse(req.body);
    const kind = body.docType ?? "invoice";
    checkPlaceholders(body.body, kind);
    const t = await createTemplate(db, oid(res), { ...body, docType: kind });
    res.status(201).json({ template: t, templates: await listTemplates(db, oid(res), kind) });
  });

  r.put("/templates/:id", async (req, res) => {
    const id = templateId(req.params.id);
    const { docType, ...body } = TemplateBody.parse(req.body);
    const before = await getTemplate(db, oid(res), id);
    if (docType && docType !== before.docType) throw new HttpError(400, "A template can't move to another document type.", { field: "docType" });
    checkPlaceholders(body.body, before.docType);
    const t = await updateTemplate(db, oid(res), id, body);
    res.json({ template: t, templates: await listTemplates(db, oid(res), before.docType) });
  });

  r.delete("/templates/:id", async (req, res) => {
    const id = templateId(req.params.id);
    const before = await getTemplate(db, oid(res), id);
    await deleteTemplate(db, oid(res), id);
    res.json({ templates: await listTemplates(db, oid(res), before.docType) });
  });

  // ── other documents (quotations, orders, payments): which types sync ──
  r.get("/settings/documents", async (_req, res) => {
    res.json(await getDocumentSettings(db, oid(res)));
  });

  r.put("/settings/documents", async (req, res) => {
    res.json(await updateDocumentSettings(db, jobs, oid(res), DocumentSettingsBody.parse(req.body)));
  });

  /**
   * Gives every other organization of the company this organization's sync choices: automatic
   * sync, invoice statuses and document settings (Settings → Sync, "Also apply to…").
   */
  r.post("/settings/documents/apply-all", async (_req, res) => {
    await copySyncChoices(db, cid(res), oid(res));
    res.json({ updated: await copyDocumentSettings(db, jobs, cid(res), oid(res)) });
  });

  // ── invoice sync preferences ──
  const syncView = (s: Awaited<ReturnType<typeof getSyncRow>>) => ({
    auto: s.sync_auto,
    statuses: s.sync_statuses,
    defaultCountry: s.default_country,
    lastSyncedAt: s.zoho_last_synced_at ? new Date(s.zoho_last_synced_at).toISOString() : null,
    lastSyncError: s.last_sync_error,
  });

  r.get("/settings/sync", async (_req, res) => {
    res.json({ sync: syncView(await getSyncRow(db, oid(res))) });
  });

  r.put("/settings/sync", async (req, res) => {
    const body = SyncBody.parse(req.body);
    await updateSyncRow(db, oid(res), { ...body, statuses: [...new Set(body.statuses)] });
    res.json({ sync: syncView(await getSyncRow(db, oid(res))) });
  });

  // ── Broadcast page ──
  r.use(broadcastRouter(env, db, wa, jobs));

  return r;
}

/** Zoho redirects the browser here after consent (/api/zoho/callback). */
export function zohoCallbackRouter(env: Env, db: Db) {
  const r = Router();
  r.get("/callback", async (req, res) => {
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const cookie = str(req.cookies?.[ZOHO_OAUTH_COOKIE]);
    const { outcome, orgId } = await finishZohoConnect(
      db,
      env,
      { state: str(req.query.state), code: str(req.query.code), error: str(req.query.error) },
      (nonce) => sameNonce(cookie, nonce),
    );
    res.clearCookie(ZOHO_OAUTH_COOKIE, { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: "lax", path: CALLBACK_PATH });
    if (outcome !== "connected") req.log?.warn({ outcome }, "zoho connect did not complete");
    // Not an HTTP redirect: this request is the end of a cross-site redirect chain from Zoho,
    // so a redirect straight to /app would arrive without the SameSite=Strict session cookie.
    // A same-origin page that moves on by itself starts a fresh, same-site navigation.
    // Back to the organization that was connected (the tab may have another one open by now).
    const next = `/app/settings/zoho?zoho=${encodeURIComponent(outcome)}${isUuid(orgId) ? `&org=${orgId}` : ""}`;
    res
      .status(200)
      .type("html")
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex">` +
          `<meta http-equiv="refresh" content="0;url=${next}"><title>Returning to the portal…</title></head>` +
          `<body style="font-family:system-ui,sans-serif;padding:2rem"><p>Returning to the portal… <a href="${next}">Continue</a></p></body></html>`,
      );
  });
  return r;
}
