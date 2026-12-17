# Deploying the WhatsApp Invoice Portal

This is the plan for putting the portal on the internet. It covers where each part runs, the
settings each part needs, the order to do things in, and the checks before real customers get
messages. Nothing here has been run yet: follow it step by step.

## 1. What runs where

```
Browser ──HTTPS──► Frontend (Next.js, Vercel) ──/api/* rewrite──► Backend (Express API, Render)
                                                                    │
                                                                    ├─► Supabase Postgres (data + pg-boss job queue)
                                                                    ├─► Zoho Books API (per company)
                                                                    └─► WhatsApp (Baileys linked device, per company)
```

| Part | Recommended host | Why |
|---|---|---|
| Backend API | **Render**, Web Service, **Starter plan or higher**, region **Frankfurt** | The API must stay running all the time: pg-boss workers sync Zoho and send messages, and each company's WhatsApp link is a live connection inside the API process. Serverless platforms (Vercel functions, Lambda) stop the process between requests, so they don't work for the API. Render's free plan sleeps after 15 minutes idle, so don't use it. Frankfurt is close to the Supabase database (eu-west-1). Railway or Fly.io also work. |
| Frontend | **Vercel** | Next.js is made by Vercel and runs there with no setup. The browser only calls the frontend's own `/api/*`, and Vercel forwards that to the API, so the session cookies stay same-origin (`SameSite=Strict`, `Secure`). |
| Database | **Supabase** (the existing project, or a new one for production) | Already used in development. Use the **session pooler** connection (port 5432). |

**Run exactly one API instance.** The WhatsApp links live in the API process. Two instances
would keep taking the link from each other. Don't turn on autoscaling, and keep the instance
count at 1.

## 2. Before you start

- A domain, e.g. `portal.example.com` for the frontend. The API can stay on its Render URL
  (`https://<name>.onrender.com`), because browsers never call it directly.
- Generate **new** production secrets. Never reuse the development values:

  ```bash
  openssl rand -base64 48   # PASSCODE_PEPPER
  openssl rand -base64 32   # ENCRYPTION_KEY (must be exactly 32 bytes)
  openssl rand -base64 48   # SESSION_SECRET
  ```

  Without openssl: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
  Store them in a password manager. **If ENCRYPTION_KEY or PASSCODE_PEPPER is lost, the saved
  data that depends on it can't be recovered** (see section 8).
- Choose an admin passcode of 8 to 12 digits that isn't simple (not `12345678`).

## 3. Database (Supabase)

1. **Project:** use a production Supabase project. A separate project from development is best,
   so test data never mixes with real data.
2. **Connection string:** Supabase dashboard → **Connect** → **Session pooler**. Copy the URI and
   percent-encode special characters in the password (`@` → `%40`, `#` → `%23`, `/` → `%2F`).
   Don't add `?sslmode=...` to it: TLS is set by `DATABASE_SSL` and `DATABASE_CA_CERT`.
3. **Certificate (recommended):** Supabase dashboard → **Database → Settings → SSL
   Configuration → Download certificate**. Put the file's contents into `DATABASE_CA_CERT` (you may
   write newlines as `\n`). The API then checks that it is really talking to Supabase. If the API
   logs a certificate error on start, remove the variable and report it; the connection is then
   still encrypted, just not verified.
4. **Backups:** on the Pro plan, Supabase takes daily backups automatically (Database → Backups).
   Turn on Point-in-Time Recovery if the business can't lose a day of data. On the Free plan
   there are no backups, so use Pro for production.
5. **Connection limit:** the session pooler allows a limited number of clients (15 on small
   plans). The API uses up to 10 connections plus 3 for pg-boss. Don't run other tools against
   production with many connections while the API is up.
6. **Exposed schemas:** don't add the `pgboss` schema to the API's exposed schemas (Settings →
   API). All tables have row level security on with no policies, so the public Supabase keys
   can't read anything. The portal doesn't use those keys at all.

Migrations run from the API's deploy step (section 4). They are recorded in `schema_migrations`, so running them
again is safe.

**Migration `0010_zoho_organizations.sql`** (several Zoho Books organizations per company) moves each company's Zoho
details, connection and data to its first organization in the new `zoho_orgs` table, then **drops** the old Zoho
and sync columns from `company_settings`. No company needs to reconnect Zoho Books. It can't be undone by another
migration: take a backup (or note the PITR time) before deploying it, and restore that to roll back. Anyone signed
in when it goes live picks the organization once.

**Migration `0011_send_files.sql`** adds two tables for files attached to a message (kept encrypted until the send
is done, deleted after a day at most when unused). It only adds tables. Uploads go in 3 MB parts, so they pass
Vercel's ~4.5 MB request limit with no setting to change.

## 4. Backend (Render)

1. Render → **New → Web Service** → connect the Git repository → choose the branch you deploy.
2. Settings:

   | Setting | Value |
   |---|---|
   | Root directory | `backend` |
   | Runtime | Node (22 or newer) |
   | Region | Frankfurt |
   | Instance type | Starter or higher (not Free) |
   | Build command | `npm ci --include=dev && npm run build` |
   | Pre-deploy command | `npm run db:migrate` |
   | Start command | `npm start` |
   | Health check path | `/api/health` |
   | Auto-scaling | Off, 1 instance |

   `--include=dev` is needed because `NODE_ENV=production` would otherwise skip TypeScript and
   `tsx`, which the build and the migration step use.
3. Environment variables (Render → Environment). Every variable is described in
   `backend/.env.example`. Production values:

   | Variable | Production value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `PORT` | leave unset (Render sets it) |
   | `LOG_LEVEL` | `info` |
   | `TRUST_PROXY_HOPS` | `2` to start with (Vercel + Render's load balancer), then check it (section 7) |
   | `APP_ORIGIN` | `https://portal.example.com`, the frontend's real address, **HTTPS, no trailing slash** |
   | `API_PUBLIC_URL` | `https://<name>.onrender.com` |
   | `DATABASE_URL` | the session pooler URI from section 3 |
   | `DATABASE_SSL` | `true` |
   | `DATABASE_CA_CERT` | the certificate from section 3 (recommended) |
   | `PASSCODE_PEPPER`, `ENCRYPTION_KEY`, `SESSION_SECRET` | the new secrets from section 2 |
   | `ADMIN_BOOTSTRAP_PASSCODE` | your admin passcode, **for the first login only**, then delete the variable |
   | `COOKIE_SECURE` | leave unset (it's `true` in production, and the API refuses `false`) |
   | `APP_TIMEZONE` | `Asia/Colombo` |
   | `DEFAULT_COUNTRY` / `DEFAULT_CURRENCY` | `LK` / `LKR` |
   | `WORKERS_ENABLED` | `true` |
   | `ZOHO_SYNC_INTERVAL_MINUTES` | `30` |
   | `WA_SEND_MIN_GAP_SECONDS` / `WA_SEND_MAX_GAP_SECONDS` | `10` / `20` (keep them, or make them slower) |
   | `WA_DAILY_SEND_LIMIT` | `200` (raise it slowly, only after weeks without problems) |
   | `SESSION_CACHE_SECONDS` | leave unset (30). Needs the single instance: the cache is in the API's memory |

4. Deploy. The log should show `Database connected`, `Background jobs ready (workers on)` and
   `API listening`. `https://<name>.onrender.com/api/health` should return
   `{"status":"ok","db":"up","jobs":"up"}`.

**Restarts and deploys.** On a deploy or restart, Render sends `SIGTERM`. The API then closes the
WhatsApp connections (the phones stay linked), lets running jobs finish (up to 20 seconds), and
closes the database pool. Render starts the new version before it stops the old one, so for a
few seconds both run. The new one takes over each WhatsApp link and the old one stops without
fighting back. Settings → WhatsApp may then show "connection replaced" from the old instance
even though it's connected; sending still works, and the message clears at the next reconnect.
Avoid deploying while a large batch is sending.

## 5. Frontend (Vercel)

1. Vercel → **Add New → Project** → import the repository → **Root directory `frontend`**.
   Framework: Next.js (detected).
2. Environment variables (Production):

   | Variable | Value |
   |---|---|
   | `API_INTERNAL_URL` | `https://<name>.onrender.com` (no trailing slash) |
   | `NEXT_PUBLIC_APP_NAME` | your product name (optional) |

   Nothing secret goes in the frontend. `API_INTERNAL_URL` is read at **build time** by the
   `/api/*` rewrite, so redeploy the frontend if it changes.
3. Add the domain: Vercel → Project → **Settings → Domains** → `portal.example.com`, then add the
   DNS record Vercel shows. Vercel issues the HTTPS certificate.
4. Make sure `APP_ORIGIN` on Render is exactly this domain, then redeploy the API if you changed it.

HTTPS only: Vercel redirects HTTP to HTTPS, the pages send `Strict-Transport-Security`, and the
session cookies are `Secure`, so they are never sent over plain HTTP.

## 6. Zoho Books (per company)

The **Redirect URI** each company's Zoho client uses changes from localhost to:

```
https://portal.example.com/api/zoho/callback
```

(The portal builds it from `APP_ORIGIN`, and the admin's Zoho form shows it.)

For each company: Zoho API Console (`https://api-console.zoho.<dc>`) → the client → set the
**Authorized Redirect URI** to the address above → save. Then the admin enters or keeps the
details in the portal, and the company presses **Connect Zoho Books** in its Settings.

There is no WhatsApp webhook to set up: WhatsApp is linked by QR code, and delivery and read
receipts arrive over the linked connection.

## 7. Checks right after the first deploy

1. **Health:** `https://portal.example.com/api/health` returns `ok`, `db: up` and `jobs: up`.
2. **Headers:** in the browser's developer tools (Network → a page → Headers) you should see
   `Strict-Transport-Security` and `Content-Security-Policy: frame-ancestors 'none'…` on pages,
   and `X-Request-Id` on `/api/*` responses.
3. **Client IP for login lockout.** From your phone on mobile data, enter a wrong company
   passcode once. Then run in Supabase → SQL editor:

   ```sql
   select ip, area, success, created_at from login_attempts order by created_at desc limit 3;
   ```

   The `ip` must be your phone's public IP (search "what is my IP" on the phone).
   - It shows a Vercel or Render address → set `TRUST_PROXY_HOPS` one **higher** and redeploy.
   - It shows an address you didn't send from → set it one **lower**.

   If it's wrong, all users share one IP, and one person's wrong passcodes would lock everyone out.
4. **Admin:** sign in at `/admin/login` with `ADMIN_BOOTSTRAP_PASSCODE`, then go to Settings and
   change the admin passcode. **Delete `ADMIN_BOOTSTRAP_PASSCODE` on Render** and redeploy.
5. **Logs:** Render → Logs. There should be no passcodes, tokens or full phone numbers; phones
   show the last 4 digits only. Each request line has a request id. When a user gets "Something
   went wrong", the response carries the same `requestId`, so you can find the error.

## 8. Secrets: rotation and what breaks

| Secret | What changing it does | How to change it safely |
|---|---|---|
| `SESSION_SECRET` | Everyone (admin and companies) is signed out. Nothing is lost. | Set the new value and redeploy. |
| `ENCRYPTION_KEY` | Encrypts the Zoho client secrets, Zoho refresh tokens and the WhatsApp linked-device keys. With a new key and no re-encryption, every company has to reconnect Zoho and scan the WhatsApp QR again. | Re-encrypt (below). |
| `PASSCODE_PEPPER` | Passcodes are stored only as a keyed hash, so they can't be converted. Every passcode stops working. | Avoid. If it must change (e.g. it leaked): set the new value, sign in with a new `ADMIN_BOOTSTRAP_PASSCODE`, then **Reset passcode** for every company and send them the new ones. |

**Re-encrypting with a new `ENCRYPTION_KEY`:**

1. Generate the new key (`openssl rand -base64 32`).
2. **Suspend the API on Render** (Settings → Suspend), so WhatsApp doesn't write keys meanwhile.
3. From a computer with the repository and the production `DATABASE_URL`:

   ```bash
   cd backend
   OLD_ENCRYPTION_KEY='<current key>' ENCRYPTION_KEY='<new key>' DATABASE_URL='<production URL>' \
     PASSCODE_PEPPER='<prod>' SESSION_SECRET='<prod>' npm run db:rotate-key
   ```

   The rotation runs in one transaction: if any value can't be read, nothing changes. Running it
   twice is safe.
4. Set the new `ENCRYPTION_KEY` on Render, resume the API, and check that Zoho and WhatsApp still
   show "Connected" for a company.

If a secret leaks: rotate `SESSION_SECRET` right away (signs everyone out), rotate
`ENCRYPTION_KEY` as above, and ask companies to reconnect Zoho if the database itself leaked
(the refresh tokens can then be revoked in Zoho → Connected Apps).

## 9. Go-live checklist

Do these in order, and stop at the first problem.

- [ ] API health is `ok` with `db: up` and `jobs: up`.
- [ ] Admin passcode changed; `ADMIN_BOOTSTRAP_PASSCODE` removed.
- [ ] Client IP check from section 7 passed.
- [ ] One **real company** created by the admin, with its Zoho details; the company signs in.
- [ ] **Zoho:** the company presses Connect Zoho Books and approves; the status shows Connected and
      the organization name; **Sync now** brings in the invoices.
- [ ] **WhatsApp:** the company scans the QR with the business phone (WhatsApp → Linked devices);
      the status shows Connected with the right number.
- [ ] **Test message** from Settings → WhatsApp **to your own number** arrives.
- [ ] **One real invoice** end to end: pick an invoice, set the customer's phone in Zoho to **your
      own number**, sync, send it. Check the PDF opens, the text is right, and the status moves
      Sent → Delivered → Read when you open it.
- [ ] **Undo** works: send, press Undo within 8 seconds, and nothing arrives.
- [ ] Then a **small batch** (5 to 10 real customers who know the business number). Watch for
      replies or blocks for a day.
- [ ] Only then bigger batches, staying within the daily limit.

**WhatsApp ban risk.** This portal uses a linked device (like WhatsApp Web), not Meta's official
API. Messages to people who don't have the number saved, fast sending, or many reports can get
the number banned. Keep the gaps and the daily limit, send only to real customers who expect
invoices, and stop if customers start blocking.

## 10. Updating later

- **Backend:** push to the deployed branch → Render builds, runs `db:migrate` (pre-deploy), and
  starts the new version.
- **Frontend:** push → Vercel builds and deploys. Preview deployments for other branches also call
  the production API through `API_INTERNAL_URL`, but their cookies are for their own domain, and
  CORS only allows `APP_ORIGIN`, so nothing changes for real users. Set `API_INTERNAL_URL` only
  for Production if you want previews to have no API.
- New environment variables always appear in `backend/.env.example` first: compare it with Render
  after each update.
