import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { cacheCompany, cachedCompany, cacheGeneration, forgetCompanySessions } from "../src/lib/sessionCache.js";
import { createTestDb, testEnv, TEST_ENV_VARS, addOrg } from "./helpers.js";

// The session check kept in memory (SESSION_CACHE_SECONDS). Tests elsewhere turn it off.
const env = testEnv({ SESSION_CACHE_SECONDS: "30" });
let db: Db;
let app: ReturnType<typeof createApp>;
let companyLookups = 0;
let ip = 0;

beforeEach(async () => {
  const { db: raw } = await createTestDb();
  companyLookups = 0;
  db = {
    async query(text, params) {
      if (text.startsWith("select id, name, status, session_version from companies where id")) companyLookups++;
      return raw.query(text, params);
    },
    tx: (fn) => raw.tx(fn),
  } as Db;
  app = createApp({ env, db });
});

async function setup() {
  ip++;
  const admin = request.agent(app);
  expect(
    (await admin.post("/api/auth/admin/login").set("X-Forwarded-For", `10.9.${ip}.1`).send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status,
  ).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: `Cache ${ip}`, passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", `10.9.${ip}.2`).send({ passcode: created.body.passcode })).status).toBe(200);
  const orgId = await addOrg(db, env, id);
  company.set("X-Org-Id", orgId);
  return { id, orgId, admin, company };
}

describe("session check cache", () => {
  it("reads the company once, then serves the next requests from memory", async () => {
    const { company } = await setup();
    const before = companyLookups;
    expect((await company.get("/api/app/templates")).status).toBe(200);
    expect((await company.get("/api/app/templates")).status).toBe(200);
    expect((await company.get("/api/app/templates")).status).toBe(200);
    expect(companyLookups - before).toBeLessThanOrEqual(1);
  });

  it("disabling the company ends its session at once", async () => {
    const { id, admin, company } = await setup();
    expect((await company.get("/api/app/templates")).status).toBe(200);
    expect((await admin.post(`/api/admin/companies/${id}/status`).send({ status: "disabled" })).status).toBe(200);
    expect((await company.get("/api/app/templates")).status).toBe(401);
  });

  it("resetting the passcode ends its session at once", async () => {
    const { id, admin, company } = await setup();
    expect((await company.get("/api/app/templates")).status).toBe(200);
    expect((await admin.post(`/api/admin/companies/${id}/reset-passcode`).send({ passcodeMode: "auto" })).status).toBe(200);
    expect((await company.get("/api/app/templates")).status).toBe(401);
  });

  it("removing an organization stops its requests at once (the browser is asked to choose again)", async () => {
    const { id, orgId, admin, company } = await setup();
    expect((await company.get("/api/app/templates")).status).toBe(200);
    expect((await admin.delete(`/api/admin/companies/${id}/orgs/${orgId}`).send({})).status).toBe(200);
    const res = await company.get("/api/app/templates");
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("org_required");
  });

  it("a read that started before a forget is not cached", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const gen = cacheGeneration();
    forgetCompanySessions([id]); // e.g. "disable" finished while the read was on its way
    cacheCompany(id, { id, name: "Old", status: "active", session_version: 1 }, 30_000, gen);
    expect(cachedCompany(id, 30_000)).toBeUndefined();
    cacheCompany(id, { id, name: "New", status: "disabled", session_version: 2 }, 30_000, cacheGeneration());
    expect(cachedCompany(id, 30_000)?.status).toBe("disabled");
    expect(cachedCompany(id, 30_000, Date.now() + 31_000)).toBeUndefined(); // expired
  });
});
