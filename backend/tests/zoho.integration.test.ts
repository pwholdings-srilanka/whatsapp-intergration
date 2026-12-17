import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/db.js";
import { decryptSecret, encryptSecret, maskSecret } from "../src/lib/crypto.js";
import { signState } from "../src/lib/oauthState.js";
import { createTestDb, testEnv, TEST_ENV_VARS } from "./helpers.js";

const env = testEnv();
let db: Db;
let app: ReturnType<typeof createApp>;

const CLIENT_ID = "1000.ABCDEFGHIJKLMNOP";
const CLIENT_SECRET = "supersecretvalue1234";
const REFRESH = "1000.refresh.token.xyz9";
const ORG = "60001";

type Call = { url: string; body?: string; auth?: string };
let calls: Call[];
let orgs: object[];
let tokenReply: Record<string, unknown>;

beforeEach(async () => {
  ({ db } = await createTestDb());
  app = createApp({ env, db });
  calls = [];
  orgs = [{ organization_id: ORG, name: "Acme Lanka", is_default_org: true, currency_code: "LKR" }];
  tokenReply = { access_token: "1000.access.aaa", refresh_token: REFRESH, expires_in: 3600 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({ url, body: init.body ? String(init.body) : undefined, auth: headers.Authorization });
      if (url.endsWith("/oauth/v2/token")) return Response.json(tokenReply);
      if (url.endsWith("/books/v3/organizations")) return Response.json({ code: 0, message: "success", organizations: orgs });
      return new Response("not found", { status: 404 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const details = { dc: "com", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, orgId: ORG };

/** Admin agent + a company with its own signed-in agent. */
async function setup() {
  const admin = request.agent(app);
  expect((await admin.post("/api/auth/admin/login").set("X-Forwarded-For", "10.9.0.1").send({ passcode: TEST_ENV_VARS.ADMIN_BOOTSTRAP_PASSCODE })).status).toBe(200);
  const created = await admin.post("/api/admin/companies").send({ name: "Acme", passcodeMode: "auto" });
  const id = created.body.company.id as string;
  const company = request.agent(app);
  expect((await company.post("/api/auth/login").set("X-Forwarded-For", "10.9.0.2").send({ passcode: created.body.passcode })).status).toBe(200);
  return { admin, company, id };
}

/** The callback answers with a same-origin page that refreshes to /app?zoho=<outcome>. */
function outcomeOf(res: request.Response): string | null {
  expect(res.status).toBe(200);
  expect(res.headers["content-type"]).toMatch(/text\/html/);
  const m = /http-equiv="refresh" content="0;url=\/app\/settings\/zoho\?zoho=([a-z_]+)[&"]/.exec(res.text);
  return m ? m[1]! : null;
}

/** Runs the company's Connect → Zoho → callback round trip. */
async function connect(company: request.Agent, query: Record<string, string> = {}) {
  const start = await company.post("/api/app/settings/zoho/connect").send({});
  expect(start.status).toBe(200);
  const url = new URL(start.body.url);
  const cb = await company.get("/api/zoho/callback").query({ code: "1000.authcode", state: url.searchParams.get("state")!, ...query });
  return { start, url, cb, outcome: outcomeOf(cb) };
}

describe("crypto", () => {
  it("round-trips with a fresh IV and detects tampering", () => {
    const a = encryptSecret(env.ENCRYPTION_KEY, "hello");
    expect(a).not.toBe(encryptSecret(env.ENCRYPTION_KEY, "hello"));
    expect(decryptSecret(env.ENCRYPTION_KEY, a)).toBe("hello");
    const [iv, ct, tag] = a.split(":");
    const flipped = Buffer.from(ct!, "base64");
    flipped[0]! ^= 1;
    expect(() => decryptSecret(env.ENCRYPTION_KEY, [iv, flipped.toString("base64"), tag].join(":"))).toThrow();
    expect(maskSecret("abcdef1234")).toBe("••••••1234");
  });
});

/** The admin adds an organization; the company's agent then works in it. Returns its id. */
async function addOrgVia(admin: request.Agent, id: string, body: object = details): Promise<string> {
  const res = await admin.post(`/api/admin/companies/${id}/orgs`).send(body);
  expect(res.status).toBe(201);
  return res.body.org.id as string;
}

describe("admin adds Zoho Books organizations", () => {
  it("stores the secret encrypted, returns it masked, and shows the redirect URI", async () => {
    const { admin, id } = await setup();
    const res = await admin.post(`/api/admin/companies/${id}/orgs`).send(details);
    expect(res.status).toBe(201);
    expect(res.body.org).toMatchObject({
      configured: true,
      dc: "com",
      clientId: CLIENT_ID,
      clientSecret: "••••••1234",
      orgId: ORG,
      name: `Organization ${ORG}`,
      connectedAt: null,
    });
    expect(res.body.redirectUri).toBe("http://localhost:3000/api/zoho/callback");
    expect(res.body.orgs).toHaveLength(1);
    expect(res.body.company).toMatchObject({ orgCount: 1, orgsConnected: 0 });
    expect(JSON.stringify(res.body)).not.toContain(CLIENT_SECRET);
    const { rows } = await db.query<{ zoho_client_secret_enc: string }>("select zoho_client_secret_enc from zoho_orgs where company_id = $1", [id]);
    expect(rows[0]!.zoho_client_secret_enc).not.toContain(CLIENT_SECRET);
    expect(calls).toHaveLength(0); // saving never calls Zoho
  });

  it("requires a secret when adding, keeps it when left blank later, and validates the org id", async () => {
    const { admin, id } = await setup();
    const noSecret = await admin.post(`/api/admin/companies/${id}/orgs`).send({ ...details, clientSecret: "" });
    expect(noSecret.status).toBe(400);
    expect(noSecret.body.field).toBe("clientSecret");

    const orgId = await addOrgVia(admin, id);
    const keep = await admin.put(`/api/admin/companies/${id}/orgs/${orgId}`).send({ ...details, clientSecret: "" });
    expect(keep.status).toBe(200);
    expect(keep.body.org.clientSecret).toBe("••••••1234");

    const badOrg = await admin.put(`/api/admin/companies/${id}/orgs/${orgId}`).send({ ...details, orgId: "abc" });
    expect(badOrg.status).toBe(400);
    expect(badOrg.body.field).toBe("orgId");
  });

  it("adds several organizations, never the same one twice", async () => {
    const { admin, id } = await setup();
    await addOrgVia(admin, id);
    const second = await addOrgVia(admin, id, { ...details, orgId: "60002" });
    const dup = await admin.post(`/api/admin/companies/${id}/orgs`).send(details);
    expect(dup.status).toBe(409);
    expect(dup.body.field).toBe("orgId");
    // Editing one into another's number is refused too.
    const clash = await admin.put(`/api/admin/companies/${id}/orgs/${second}`).send(details);
    expect(clash.status).toBe(409);
    const list = await admin.get(`/api/admin/companies/${id}/orgs`);
    expect(list.body.orgs.map((o: { orgId: string }) => o.orgId)).toEqual([ORG, "60002"]);
  });

  it("an organization id of another company is not found", async () => {
    const { admin, id } = await setup();
    const other = await admin.post("/api/admin/companies").send({ name: "Other", passcodeMode: "auto" });
    const orgId = await addOrgVia(admin, other.body.company.id);
    expect((await admin.put(`/api/admin/companies/${id}/orgs/${orgId}`).send(details)).status).toBe(404);
    expect((await admin.delete(`/api/admin/companies/${id}/orgs/${orgId}`).send({})).status).toBe(404);
    expect((await admin.get(`/api/admin/companies/${other.body.company.id}/orgs`)).body.orgs).toHaveLength(1);
  });

  it("is admin-only", async () => {
    const { company, id } = await setup();
    expect((await company.post(`/api/admin/companies/${id}/orgs`).send(details)).status).toBe(403);
    expect((await company.get(`/api/admin/companies/${id}/orgs`)).status).toBe(403);
  });
});

describe("company connects each organization (OAuth)", () => {
  it("asks to choose an organization; can't connect before the admin has added one", async () => {
    const { company } = await setup();
    expect((await company.get("/api/app/orgs")).body.orgs).toEqual([]);
    const res = await company.get("/api/app/status");
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("org_required");
  });

  it("redirects to Zoho consent, then stores the encrypted refresh token for that organization", async () => {
    const { admin, company, id } = await setup();
    const orgId = await addOrgVia(admin, id);
    company.set("X-Org-Id", orgId);

    const { start, url, outcome, cb } = await connect(company);
    // Consent URL: right data center, offline access, read-only scopes, our redirect URI
    expect(url.origin + url.pathname).toBe("https://accounts.zoho.com/oauth/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      access_type: "offline",
      prompt: "consent",
      response_type: "code",
      redirect_uri: "http://localhost:3000/api/zoho/callback",
    });
    expect(url.searchParams.get("scope")).toContain("ZohoBooks.invoices.READ");
    const cookie = String(start.headers["set-cookie"]);
    expect(cookie).toMatch(/wp_zoho_oauth=.*HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);

    expect(outcome).toBe("connected");
    // Back to the organization that was connected.
    expect(cb.text).toContain(`&amp;org=${orgId}`.replace("&amp;", "&"));
    const tokenCall = new URLSearchParams(calls[0]!.body);
    expect(tokenCall.get("redirect_uri")).toBe("http://localhost:3000/api/zoho/callback");
    expect(tokenCall.get("client_secret")).toBe(CLIENT_SECRET);

    const status = await company.get("/api/app/settings/zoho");
    expect(status.body.zoho).toMatchObject({ configured: true, connected: true, orgId: ORG, orgName: "Acme Lanka" });
    expect(JSON.stringify(status.body)).not.toContain(CLIENT_ID); // company never sees the API details

    const { rows } = await db.query<{ zoho_refresh_token_enc: string }>("select zoho_refresh_token_enc from zoho_orgs where id = $1", [orgId]);
    expect(decryptSecret(env.ENCRYPTION_KEY, rows[0]!.zoho_refresh_token_enc)).toBe(REFRESH);
    // The granted scopes are saved, so the document types know they may sync.
    const sc = await db.query<{ zoho_scopes: string[] }>("select zoho_scopes from zoho_orgs where id = $1", [orgId]);
    expect(sc.rows[0]!.zoho_scopes).toContain("ZohoBooks.estimates.READ");

    const list = await admin.get("/api/admin/companies");
    expect(list.body.items[0]).toMatchObject({ orgCount: 1, orgsConnected: 1 });
    expect(list.body.items[0].zohoConnectedAt).toBeTruthy();
    expect((await company.get("/api/app/orgs")).body.orgs[0]).toMatchObject({ id: orgId, name: "Acme Lanka", connected: true });
  });

  it("connects each organization on its own", async () => {
    const { admin, company, id } = await setup();
    const one = await addOrgVia(admin, id);
    const two = await addOrgVia(admin, id, { ...details, orgId: "60002" });
    orgs.push({ organization_id: "60002", name: "Acme Exports", is_default_org: false, currency_code: "USD" });

    company.set("X-Org-Id", two);
    expect((await connect(company)).outcome).toBe("connected");
    const list = (await company.get("/api/app/orgs")).body.orgs as { id: string; name: string; connected: boolean }[];
    expect(list).toMatchObject([
      { id: one, connected: false },
      { id: two, name: "Acme Exports", connected: true },
    ]);
    company.set("X-Org-Id", one);
    expect((await company.get("/api/app/settings/zoho")).body.zoho.connected).toBe(false);
  });

  it("refuses when the admin's Organization ID isn't in this Zoho account", async () => {
    const { admin, company, id } = await setup();
    company.set("X-Org-Id", await addOrgVia(admin, id, { ...details, orgId: "99999" }));
    const { outcome } = await connect(company);
    expect(outcome).toBe("org_not_found");
    expect((await company.get("/api/app/settings/zoho")).body.zoho.connected).toBe(false);
  });

  it("reports a declined consent and a rejected client", async () => {
    const { admin, company, id } = await setup();
    company.set("X-Org-Id", await addOrgVia(admin, id));
    expect((await connect(company, { error: "access_denied" })).outcome).toBe("denied");
    tokenReply = { error: "invalid_client" };
    expect((await connect(company)).outcome).toBe("invalid_client");
  });

  it("rejects a callback without the browser-binding cookie or with a forged state", async () => {
    const { admin, company, id } = await setup();
    const orgId = await addOrgVia(admin, id);
    company.set("X-Org-Id", orgId);
    const start = await company.post("/api/app/settings/zoho/connect").send({});
    const state = new URL(start.body.url).searchParams.get("state")!;

    // Another browser (no cookie) replaying the state
    const other = await request(app).get("/api/zoho/callback").query({ code: "x", state });
    expect(outcomeOf(other)).toBe("expired");

    // Forged state signed with the wrong key
    const forged = signState({ cid: id, oid: orgId, ver: 0, nonce: "n", exp: 9e9 }, "wrong-secret-wrong-secret-wrong-secret");
    const bad = await company.get("/api/zoho/callback").query({ code: "x", state: forged });
    expect(outcomeOf(bad)).toBe("expired");
    expect(calls).toHaveLength(0);
  });

  it("admin changes to the details require the company to connect again; company can disconnect; admin can remove", async () => {
    const { admin, company, id } = await setup();
    const orgId = await addOrgVia(admin, id);
    company.set("X-Org-Id", orgId);
    await connect(company);

    const same = await admin.put(`/api/admin/companies/${id}/orgs/${orgId}`).send({ ...details, clientSecret: "" });
    expect(same.body).toMatchObject({ reconnectNeeded: false });
    expect(same.body.org.connectedAt).toBeTruthy();

    const changed = await admin.put(`/api/admin/companies/${id}/orgs/${orgId}`).send({ ...details, clientSecret: "anothersecret9876" });
    expect(changed.body).toMatchObject({ reconnectNeeded: true });
    expect(changed.body.org.connectedAt).toBeNull();

    await connect(company);
    const off = await company.post("/api/app/settings/zoho/disconnect").send({});
    expect(off.body.zoho).toMatchObject({ configured: true, connected: false });

    const removed = await admin.delete(`/api/admin/companies/${id}/orgs/${orgId}`).send({});
    expect(removed.status).toBe(200);
    expect(removed.body.orgs).toEqual([]);
    expect((await company.get("/api/app/settings/zoho")).body.reason).toBe("org_required");
  });
});

describe("adding the other organizations of the same Zoho account", () => {
  const more = [
    { organization_id: "60002", name: "Acme Exports", is_default_org: false, currency_code: "USD" },
    { organization_id: "60003", name: "Acme Retail", is_default_org: false, currency_code: "LKR" },
  ];

  async function connected() {
    const s = await setup();
    const one = await addOrgVia(s.admin, s.id);
    s.company.set("X-Org-Id", one);
    expect((await connect(s.company)).outcome).toBe("connected");
    return { ...s, one };
  }

  it("lists the account's organizations the company doesn't have yet", async () => {
    const { company } = await connected();
    orgs.push(...more);
    const res = await company.get("/api/app/settings/zoho/related");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      orgs: [
        { zohoOrgId: "60002", name: "Acme Exports", currencyCode: "USD" },
        { zohoOrgId: "60003", name: "Acme Retail", currencyCode: "LKR" },
      ],
      room: 19,
    });
    expect(JSON.stringify(res.body)).not.toContain(REFRESH);
  });

  it("adds the chosen ones already connected, reusing the details and authorization", async () => {
    const { company, id, admin, one } = await connected();
    orgs.push(...more);
    expect((await company.put("/api/app/settings/documents").send({ salesorder: { enabled: true } })).status).toBe(200);
    const res = await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: ["60003"] });
    expect(res.status).toBe(201);
    expect(res.body.added).toBe(1);
    expect(res.body.orgs).toMatchObject([
      { id: one, connected: true },
      { name: "Acme Retail", zohoOrgId: "60003", connected: true },
    ]);
    const { rows } = await db.query<{ id: string; zoho_client_id: string; zoho_refresh_token_enc: string; company_id: string }>(
      "select id, zoho_client_id, zoho_refresh_token_enc, company_id from zoho_orgs where zoho_org_id = '60003'",
    );
    expect(rows[0]).toMatchObject({ zoho_client_id: CLIENT_ID, company_id: id });
    expect(decryptSecret(env.ENCRYPTION_KEY, rows[0]!.zoho_refresh_token_enc)).toBe(REFRESH);

    // It starts with the same document types as the organization it was added from.
    const docs = await db.query<{ doc_settings: Record<string, { enabled: boolean }> }>("select doc_settings from zoho_orgs where id = $1", [rows[0]!.id]);
    expect(docs.rows[0]!.doc_settings.salesorder?.enabled).toBe(true);
    expect(docs.rows[0]!.doc_settings.estimate?.enabled).toBe(false);

    // The new one works on its own straight away, and the admin sees it.
    company.set("X-Org-Id", rows[0]!.id);
    expect((await company.get("/api/app/settings/zoho")).body.zoho).toMatchObject({ connected: true, orgName: "Acme Retail" });
    expect((await admin.get(`/api/admin/companies/${id}/orgs`)).body.orgs).toHaveLength(2);

    // Already added: no longer offered, and adding it again adds nothing.
    company.set("X-Org-Id", one);
    expect((await company.get("/api/app/settings/zoho/related")).body.orgs.map((o: { zohoOrgId: string }) => o.zohoOrgId)).toEqual(["60002"]);
    const again = await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: ["60003"] });
    expect(again.status).toBe(200);
    expect(again.body.added).toBe(0);
  });

  it("refuses organizations outside the account, bad input, and an organization that isn't connected", async () => {
    const { company, admin, id } = await connected();
    orgs.push(...more);
    expect((await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: ["77777"] })).status).toBe(400);
    expect((await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: [] })).status).toBe(400);
    expect((await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: ["x' or 1=1"] })).status).toBe(400);
    expect((await db.query("select 1 from zoho_orgs")).rows).toHaveLength(1);

    company.set("X-Org-Id", await addOrgVia(admin, id, { ...details, orgId: "60009" }));
    const res = await company.get("/api/app/settings/zoho/related");
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("zoho_not_connected");
  });

  it("keeps to the limit of organizations per company", async () => {
    const { company, id } = await connected();
    for (let i = 0; i < 18; i++) {
      await db.query("insert into zoho_orgs (company_id, zoho_org_id) values ($1, $2)", [id, String(70000 + i)]);
    }
    orgs.push(...more);
    expect((await company.get("/api/app/settings/zoho/related")).body.room).toBe(1);
    const res = await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: ["60002", "60003"] });
    expect(res.status).toBe(409);
    expect((await company.post("/api/app/settings/zoho/related").send({ zohoOrgIds: ["60002"] })).status).toBe(201);
  });
});
