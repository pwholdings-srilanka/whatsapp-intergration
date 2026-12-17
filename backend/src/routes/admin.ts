import { Router } from "express";
import { z } from "zod";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { issueSession, requireAdmin } from "../middleware/session.js";
import { bumpAdminVersion, changeAdminPasscode } from "../services/admin.js";
import type { WaSessions } from "../services/waSessions.js";
import {
  createCompany,
  getCompany,
  listCompanies,
  resetPasscode,
  setStatus,
  updateCompany,
} from "../services/companies.js";
import { ZOHO_DC_KEYS } from "../lib/zoho.js";
import { addAdminOrg, listAdminOrgs, removeAdminOrg, saveAdminOrg } from "../services/zoho.js";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep this under ${max} characters.`)
    .transform((v) => (v === "" ? null : v))
    .nullish();

const phone = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s()-]/g, ""))
  .refine((v) => v === "" || /^\+?\d{7,15}$/.test(v), "Enter a valid phone number, e.g. +94 77 123 4567.")
  .transform((v) => (v === "" ? null : v))
  .nullish();

const CompanyFields = z.object({
  name: z.string().trim().min(1, "Company name is required.").max(200, "Keep the name under 200 characters."),
  contactName: optionalText(200),
  contactPhone: phone,
  notes: optionalText(2000),
});

const PasscodeChoice = z.discriminatedUnion("passcodeMode", [
  z.object({ passcodeMode: z.literal("auto") }),
  z.object({ passcodeMode: z.literal("manual"), passcode: z.string() }),
]);
const toChoice = (c: z.infer<typeof PasscodeChoice>) =>
  c.passcodeMode === "auto" ? ({ mode: "auto" } as const) : ({ mode: "manual", passcode: c.passcode } as const);

const Id = z.uuid("Company not found.");
const OrgId = z.uuid("Organization not found.");

const ZohoDetails = z.object({
  dc: z.enum(ZOHO_DC_KEYS, "Choose the data center."),
  clientId: z
    .string()
    .trim()
    .min(1, "Enter the Client ID.")
    .max(200, "The Client ID is too long.")
    .regex(/^[\w.-]+$/, "The Client ID has unexpected characters. Copy it again from Zoho API Console."),
  clientSecret: z
    .string()
    .trim()
    .max(200, "The Client Secret is too long.")
    .transform((v) => (v === "" ? null : v))
    .nullish(),
  orgId: z.string().trim().regex(/^\d{1,30}$/, "The Organization ID is a number. Find it in Zoho Books → Settings → Organization profile."),
});

const ListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  filter: z.enum(["all", "active", "disabled", "needs_setup"]).default("all"),
  sort: z.enum(["name", "created_at", "last_login_at", "status"]).default("created_at"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export function adminRouter(env: Env, db: Db, wa: WaSessions) {
  const r = Router();
  /** A disabled company's WhatsApp link is paused (the phone stays linked) and resumes when enabled. */
  const applyWhatsApp = (companyId: string, status: "active" | "disabled") =>
    (status === "disabled" ? wa.stop(companyId) : wa.resume(companyId)).catch(() => {});
  r.use(requireAdmin(env, db));

  r.get("/companies", async (req, res) => {
    res.json(await listCompanies(db, ListQuery.parse(req.query)));
  });

  r.post("/companies", async (req, res) => {
    const fields = CompanyFields.parse(req.body);
    const choice = toChoice(PasscodeChoice.parse(req.body));
    const { company, passcode } = await createCompany(db, env, fields, choice);
    // The plain passcode is returned once, here, and never stored or logged.
    res.status(201).json({ company, passcode });
  });

  r.post("/companies/status", async (req, res) => {
    const { ids, status } = z
      .object({ ids: z.array(Id).min(1).max(100), status: z.enum(["active", "disabled"]) })
      .parse(req.body);
    const changed = await setStatus(db, ids, status);
    await Promise.all(ids.map((id) => applyWhatsApp(id, status)));
    res.json({ changed });
  });

  r.get("/companies/:id", async (req, res) => {
    res.json({ company: await getCompany(db, Id.parse(req.params.id)) });
  });

  r.patch("/companies/:id", async (req, res) => {
    const fields = CompanyFields.partial().parse(req.body);
    res.json({ company: await updateCompany(db, Id.parse(req.params.id), fields) });
  });

  r.post("/companies/:id/reset-passcode", async (req, res) => {
    const choice = toChoice(PasscodeChoice.parse(req.body));
    const { company, passcode } = await resetPasscode(db, env, Id.parse(req.params.id), choice);
    res.json({ company, passcode });
  });

  r.post("/companies/:id/status", async (req, res) => {
    const id = Id.parse(req.params.id);
    const { status } = z.object({ status: z.enum(["active", "disabled"]) }).parse(req.body);
    await setStatus(db, [id], status);
    await applyWhatsApp(id, status);
    res.json({ company: await getCompany(db, id) });
  });

  // ── Zoho Books organizations: the admin adds each with its API details; the company connects each ──
  r.get("/companies/:id/orgs", async (req, res) => {
    res.json(await listAdminOrgs(db, env, Id.parse(req.params.id)));
  });

  r.post("/companies/:id/orgs", async (req, res) => {
    const id = Id.parse(req.params.id);
    const org = await addAdminOrg(db, env, id, ZohoDetails.parse(req.body));
    res.status(201).json({ org, ...(await listAdminOrgs(db, env, id)), company: await getCompany(db, id) });
  });

  r.put("/companies/:id/orgs/:orgId", async (req, res) => {
    const id = Id.parse(req.params.id);
    const result = await saveAdminOrg(db, env, id, OrgId.parse(req.params.orgId), ZohoDetails.parse(req.body));
    res.json({ ...result, ...(await listAdminOrgs(db, env, id)), company: await getCompany(db, id) });
  });

  /** Removes the organization and the portal's copy of its data (nothing changes in Zoho). */
  r.delete("/companies/:id/orgs/:orgId", async (req, res) => {
    const id = Id.parse(req.params.id);
    await removeAdminOrg(db, id, OrgId.parse(req.params.orgId));
    res.json({ ...(await listAdminOrgs(db, env, id)), company: await getCompany(db, id) });
  });

  r.post("/change-passcode", async (req, res) => {
    const { currentPasscode, newPasscode } = z
      .object({ currentPasscode: z.string(), newPasscode: z.string() })
      .parse(req.body);
    const ver = await changeAdminPasscode(db, env, req.ip ?? "unknown", currentPasscode, newPasscode);
    issueSession(res, env, "admin", "admin", ver); // keep this session, sign out all others
    res.json({ ok: true });
  });

  r.post("/sign-out-others", async (_req, res) => {
    const ver = await bumpAdminVersion(db);
    issueSession(res, env, "admin", "admin", ver);
    res.json({ ok: true });
  });

  return r;
}
