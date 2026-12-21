import express, { Router } from "express";
import { z } from "zod";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import {
  broadcastOptions,
  cancelBroadcast,
  createBroadcast,
  getBroadcast,
  listBroadcasts,
  listRecipients,
  MAX_RECIPIENTS,
  pauseBroadcast,
  resumeBroadcast,
} from "../services/broadcast.js";
import { contactRecipients, contactsStatus, listContacts, loadContacts } from "../services/broadcastContacts.js";
import { importNumbers, MAX_IMPORT_BYTES } from "../services/broadcastImport.js";
import type { JobQueue } from "../services/queue.js";
import { checkNumbers } from "../services/waCheck.js";
import type { WaSessions } from "../services/waSessions.js";

/**
 * The Broadcast page (/api/app/broadcast*): Zoho customers and vendors or numbers from an Excel
 * file, checked on WhatsApp, and one message (with files) sent to them, paced (services/broadcast.ts).
 * Mounted inside appRouter after the session and organization checks.
 */

/** Numbers checked on WhatsApp per request: the browser asks in rounds and shows progress. */
export const MAX_CHECK_PER_REQUEST = 100;

const ContactFilter = z.object({
  type: z.enum(["customer", "vendor", "all"]).default("all"),
  q: z.string().trim().max(100).optional(),
  wa: z.enum(["any", "yes", "no", "unknown"]).default("any"),
});

const Page = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const Common = {
  name: z.string().trim().min(1, "Give the broadcast a name.").max(120, "Use 120 characters or fewer."),
  body: z.string().trim().min(1, "Write the message.").max(4096, "Use 4,096 characters or fewer."),
  fileIds: z.array(z.uuid()).max(3, "Attach at most 3 files.").optional(),
};

const CreateBody = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("excel"),
      ...Common,
      recipients: z
        .array(z.object({ phone: z.string().max(40), name: z.string().max(200).nullable().optional() }).strict())
        .min(1, "Choose at least one number.")
        .max(MAX_RECIPIENTS, `A broadcast can go to at most ${MAX_RECIPIENTS} numbers.`),
    })
    .strict(),
  z
    .object({
      source: z.literal("zoho"),
      ...Common,
      contactIds: z.array(z.uuid()).min(1, "Choose at least one contact.").max(MAX_RECIPIENTS).optional(),
      /** Every contact matching the filter ("Select all"). */
      all: ContactFilter.strict().optional(),
    })
    .strict()
    .refine((b) => Boolean(b.contactIds) !== Boolean(b.all), { message: "Choose contacts, or select all.", path: ["contactIds"] }),
]);

const id = (v: unknown) => String(v);

export function broadcastRouter(env: Env, db: Db, wa: WaSessions, jobs: JobQueue) {
  const r = Router();
  const scope = (res: { locals: Express.Locals }) => ({ companyId: res.locals.company!.company.id, orgId: res.locals.org!.id });

  r.get("/broadcast/options", async (_req, res) => {
    res.json(await broadcastOptions(db, env, wa, scope(res)));
  });

  // ── Zoho customers and vendors ──
  r.get("/broadcast/contacts/status", async (_req, res) => {
    res.json(await contactsStatus(db, scope(res)));
  });

  /** Turns contacts on for this organization and syncs them now (then with every sync). */
  r.post("/broadcast/contacts/load", async (_req, res) => {
    res.status(202).json(await loadContacts(db, jobs, scope(res)));
  });

  r.get("/broadcast/contacts", async (req, res) => {
    const f = ContactFilter.extend(Page.shape).parse(req.query);
    res.json(await listContacts(db, scope(res), f));
  });

  // ── numbers from an Excel or CSV file (read in memory, nothing stored) ──
  r.post("/broadcast/import", express.json({ limit: "4500kb" }), async (req, res) => {
    const { name, data } = z
      .object({ name: z.string().trim().min(1).max(255), data: z.base64("Choose the file again.") })
      .strict()
      .parse(req.body);
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > MAX_IMPORT_BYTES) throw new HttpError(400, "The file can be up to 3 MB.", { field: "file" });
    const { rows } = await db.query<{ default_country: string }>("select default_country from company_settings where company_id = $1", [
      scope(res).companyId,
    ]);
    res.json(await importNumbers(name, bytes, rows[0]?.default_country ?? "LK"));
  });

  /** Which numbers use WhatsApp (saved answers first). Needs WhatsApp connected for new numbers. */
  r.post("/broadcast/check", async (req, res) => {
    const { phones } = z
      .object({ phones: z.array(z.string().regex(/^\+[1-9]\d{6,14}$/, "Use numbers in +94771234567 form.")).min(1).max(MAX_CHECK_PER_REQUEST) })
      .strict()
      .parse(req.body);
    const found = await checkNumbers(db, wa, scope(res).companyId, phones);
    res.json({ results: phones.map((p) => ({ phone: p, onWhatsApp: found.get(p) === true })) });
  });

  // ── broadcasts ──
  r.get("/broadcasts", async (_req, res) => {
    res.json({ broadcasts: await listBroadcasts(db, scope(res)) });
  });

  /** Creates and starts a broadcast. Zoho contacts are resolved here from their ids (or "select all"). */
  r.post("/broadcasts", express.json({ limit: "1mb" }), async (req, res) => {
    const body = CreateBody.parse(req.body);
    const s = scope(res);
    let recipients;
    let noNumber = 0;
    if (body.source === "zoho") {
      ({ recipients, noNumber } = await contactRecipients(db, s, body.all ? { all: { ...body.all } } : { contactIds: body.contactIds! }));
    } else {
      recipients = body.recipients;
    }
    const out = await createBroadcast(db, wa, jobs, s, { source: body.source, name: body.name, body: body.body, recipients, fileIds: body.fileIds });
    res.status(201).json({ ...out, noNumber, broadcast: await getBroadcast(db, s, out.broadcastId) });
  });

  r.get("/broadcasts/:id", async (req, res) => {
    res.json({ broadcast: await getBroadcast(db, scope(res), id(req.params.id)) });
  });

  r.get("/broadcasts/:id/recipients", async (req, res) => {
    const f = Page.extend({ status: z.enum(["pending", "sending", "sent", "delivered", "read", "failed", "skipped"]).optional() }).parse(req.query);
    res.json(await listRecipients(db, scope(res), id(req.params.id), f));
  });

  r.post("/broadcasts/:id/pause", async (req, res) => {
    await pauseBroadcast(db, scope(res), id(req.params.id));
    res.json({ broadcast: await getBroadcast(db, scope(res), id(req.params.id)) });
  });

  r.post("/broadcasts/:id/resume", async (req, res) => {
    await resumeBroadcast(db, jobs, scope(res), id(req.params.id));
    res.json({ broadcast: await getBroadcast(db, scope(res), id(req.params.id)) });
  });

  r.post("/broadcasts/:id/cancel", async (req, res) => {
    await cancelBroadcast(db, scope(res), id(req.params.id));
    res.json({ broadcast: await getBroadcast(db, scope(res), id(req.params.id)) });
  });

  return r;
}
