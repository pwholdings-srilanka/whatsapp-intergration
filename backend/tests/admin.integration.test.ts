import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { createTestDb, testEnv, TEST_ENV_VARS } from "./helpers.js";

const ADMIN = TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE;

let db: Db;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  ({ db } = await createTestDb());
  app = createApp({ env: testEnv(), db });
});

/** supertest agent with its own cookie jar; `ip` drives the lockout. */
function client(ip = "10.0.0.1") {
  const agent = request.agent(app);
  const withIp = <T extends { set: (k: string, v: string) => T }>(r: T) => r.set("X-Forwarded-For", ip);
  return {
    agent,
    post: (url: string, body: object) => withIp(agent.post(url)).send(body),
    patch: (url: string, body: object) => withIp(agent.patch(url)).send(body),
    get: (url: string) => withIp(agent.get(url)),
  };
}

async function adminClient() {
  const c = client("10.0.0.99");
  const res = await c.post("/api/auth/admin/login", { passcode: ADMIN });
  expect(res.status).toBe(200);
  return c;
}

describe("admin login", () => {
  it("seeds the admin passcode on first login and sets an HttpOnly, SameSite=Strict cookie", async () => {
    const res = await client().post("/api/auth/admin/login", { passcode: ADMIN });
    expect(res.status).toBe(200);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/wp_admin_session=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const { rows } = await db.query("select admin_passcode_lookup from admin_settings");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(ADMIN); // only the HMAC is stored
  });

  it("returns a generic error for a wrong passcode and locks the IP after 5 failures", async () => {
    const c = client("10.0.0.5");
    for (let i = 0; i < 4; i++) {
      const r = await c.post("/api/auth/admin/login", { passcode: "99999990" });
      expect(r.status).toBe(401);
      expect(r.body.error).toBe("Incorrect passcode.");
    }
    const fifth = await c.post("/api/auth/admin/login", { passcode: "99999990" });
    expect(fifth.status).toBe(429);
    expect(fifth.body.retryAfterSeconds).toBeGreaterThan(29 * 60);
    // Even the right passcode is refused while locked
    expect((await c.post("/api/auth/admin/login", { passcode: ADMIN })).status).toBe(429);
    // A different IP is unaffected
    expect((await client("10.0.0.6").post("/api/auth/admin/login", { passcode: ADMIN })).status).toBe(200);
  });

  it("rejects non-JSON state-changing requests (CSRF guard)", async () => {
    const res = await request(app).post("/api/auth/admin/login").type("form").send("passcode=" + ADMIN);
    expect(res.status).toBe(415);
  });

  it("requires an admin session for admin endpoints", async () => {
    expect((await client().get("/api/admin/companies")).status).toBe(401);
  });
});

describe("company lifecycle", () => {
  it("create → login → reset passcode → old fails, old session revoked → disable → login blocked", async () => {
    const admin = await adminClient();

    // Create with an auto passcode, returned once
    const created = await admin.post("/api/admin/companies", {
      name: "Acme Traders",
      contactName: "Nimal",
      contactPhone: "+94 77 123 4567",
      passcodeMode: "auto",
    });
    expect(created.status).toBe(201);
    const { company, passcode } = created.body;
    expect(passcode).toMatch(/^\d{6}$/);
    expect(company.contactPhone).toBe("+94771234567");
    expect(JSON.stringify(company)).not.toMatch(/passcode_lookup|lookup/);

    // Company signs in
    const user = client("10.0.1.1");
    const login = await user.post("/api/auth/login", { passcode });
    expect(login.status).toBe(200);
    expect(login.body.company.name).toBe("Acme Traders");
    expect((await user.get("/api/auth/session?area=company")).status).toBe(200);

    // A company session can't use admin endpoints
    expect((await user.get("/api/admin/companies")).status).toBe(403);

    // Reset passcode
    const reset = await admin.post(`/api/admin/companies/${company.id}/reset-passcode`, { passcodeMode: "auto" });
    expect(reset.status).toBe(200);
    const newPasscode = reset.body.passcode;
    expect(newPasscode).not.toBe(passcode);

    // Old session revoked, old passcode fails, new one works
    expect((await user.get("/api/auth/session?area=company")).status).toBe(401);
    expect((await client("10.0.1.2").post("/api/auth/login", { passcode })).status).toBe(401);
    const user2 = client("10.0.1.3");
    expect((await user2.post("/api/auth/login", { passcode: newPasscode })).status).toBe(200);

    // Disable → session revoked, login blocked with the disabled message
    const disabled = await admin.post(`/api/admin/companies/${company.id}/status`, { status: "disabled" });
    expect(disabled.body.company.status).toBe("disabled");
    expect((await user2.get("/api/auth/session?area=company")).status).toBe(401);
    const blocked = await client("10.0.1.4").post("/api/auth/login", { passcode: newPasscode });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toBe("This account is disabled. Contact your administrator.");

    // Enable again
    await admin.post("/api/admin/companies/status", { ids: [company.id], status: "active" });
    expect((await client("10.0.1.5").post("/api/auth/login", { passcode: newPasscode })).status).toBe(200);
  });

  it("validates manual passcodes: weak, wrong length and duplicates", async () => {
    const admin = await adminClient();
    const make = (passcode: string, name = "X") =>
      admin.post("/api/admin/companies", { name, passcodeMode: "manual", passcode });

    expect((await make("123456")).status).toBe(400);
    expect((await make("12345")).status).toBe(400);
    expect((await make("482913", "First")).status).toBe(201);
    const dup = await make("482913", "Second");
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe("This passcode is already in use. Choose another or auto-generate.");
  });

  it("lists with search, filters, counts and paging", async () => {
    const admin = await adminClient();
    for (const name of ["Alpha Stores", "Beta Hardware", "Gamma Foods"]) {
      await admin.post("/api/admin/companies", { name, passcodeMode: "auto" });
    }
    const all = await admin.get("/api/admin/companies?sort=name&dir=asc");
    expect(all.body.items.map((c: { name: string }) => c.name)).toEqual(["Alpha Stores", "Beta Hardware", "Gamma Foods"]);
    expect(all.body.counts).toEqual({ total: 3, active: 3, disabled: 0, fullySetUp: 0 });

    const search = await admin.get("/api/admin/companies?q=hard");
    expect(search.body.items).toHaveLength(1);

    await admin.post("/api/admin/companies/status", { ids: [all.body.items[0].id], status: "disabled" });
    const disabled = await admin.get("/api/admin/companies?filter=disabled");
    expect(disabled.body.items.map((c: { name: string }) => c.name)).toEqual(["Alpha Stores"]);
    expect((await admin.get("/api/admin/companies?filter=needs_setup")).body.total).toBe(3);

    const page2 = await admin.get("/api/admin/companies?pageSize=2&page=2&sort=name&dir=asc");
    expect(page2.body.items.map((c: { name: string }) => c.name)).toEqual(["Gamma Foods"]);
  });

  it("updates company details", async () => {
    const admin = await adminClient();
    const { body } = await admin.post("/api/admin/companies", { name: "Old", passcodeMode: "auto" });
    const res = await admin.patch(`/api/admin/companies/${body.company.id}`, { name: "New name", notes: "VIP" });
    expect(res.body.company).toMatchObject({ name: "New name", notes: "VIP" });
  });
});

describe("admin passcode change", () => {
  it("changes the passcode, keeps this session and signs out other admin sessions", async () => {
    const a = await adminClient();
    const b = client("10.0.0.100");
    await b.post("/api/auth/admin/login", { passcode: ADMIN });

    expect((await a.post("/api/admin/change-passcode", { currentPasscode: "11112222", newPasscode: "58203917" })).status).toBe(400);
    expect((await a.post("/api/admin/change-passcode", { currentPasscode: ADMIN, newPasscode: "12345678" })).status).toBe(400);
    expect((await a.post("/api/admin/change-passcode", { currentPasscode: ADMIN, newPasscode: "58203917" })).status).toBe(200);

    expect((await a.get("/api/auth/session?area=admin")).status).toBe(200);
    expect((await b.get("/api/auth/session?area=admin")).status).toBe(401);
    expect((await client("10.0.0.101").post("/api/auth/admin/login", { passcode: ADMIN })).status).toBe(401);
    expect((await client("10.0.0.102").post("/api/auth/admin/login", { passcode: "58203917" })).status).toBe(200);
  });
});
