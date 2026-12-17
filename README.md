# Whatsapp_Portal_Zohobooks

A multi-company web portal that sends **Zoho Books invoices to customers on WhatsApp**
(linked by QR code from the company's own phone) and tracks delivery status. Logins are passcode only: one admin
passcode, and one 6-digit passcode per company.

The full build plan is in [docs/MASTER_PLAN.md](docs/MASTER_PLAN.md), and the admin area
is specified in [docs/ADMIN_PAGE_PLAN.md](docs/ADMIN_PAGE_PLAN.md).

## Stack

| Part | Tech |
|------|------|
| `frontend/` | Next.js 16 (App Router, TypeScript), Tailwind CSS v4, Inter, lucide-react |
| `backend/` | Node.js 22, Express 5, TypeScript, zod, pg, pino, Vitest |
| Database | Supabase Postgres, used as the database only. The API connects with `DATABASE_URL`. |

### How this maps onto the master plan

The plan assumed React/Vite with Supabase Edge Functions. This repo uses **Next.js** for the
frontend and an **Express API** for the backend instead:

- Each Edge Function in the plan (`auth-login`, `admin-companies-*`, `zoho-sync`,
  `wa-send`, `wa-webhook`, …) becomes an Express route under `/api/*`.
- SQL migrations live in `backend/src/db/migrations/` and are applied with `npm run db:migrate`.
  They are not in `supabase/migrations/`.
- The database holds only what is essential (9 tables, see below). There is no `sessions` or `audit_log` table.
- **RLS is enabled on every table with no policies.** The browser never queries Supabase
  directly; only the API's privileged Postgres connection can read or write.
- **Session transport:** Next.js proxies `/api/*` to the API (see `frontend/next.config.ts`),
  so the browser sees a single origin. That lets sessions use an `HttpOnly; Secure;
  SameSite=Strict` cookie, which is safer than keeping a bearer token in `sessionStorage`.
  There is one cookie per role (`wp_admin_session`, `wp_company_session`). Each cookie holds a signed JWT
  (`SESSION_SECRET`). Bumping `session_version` on a company (on passcode reset or disable) or on
  `admin_settings` invalidates every cookie issued before. The API keeps the result of that check in memory for
  `SESSION_CACHE_SECONDS` (30) to save a database round trip; disabling a company or resetting a passcode in the
  portal clears it at once.
- `frontend/src/proxy.ts` (Next 16's replacement for `middleware.ts`) redirects away from
  `/admin/*` and `/app/*` when the role's cookie is missing. The API still checks every request.

### Folder layout

```
.claude/skills/        project Claude Code skills (zoho-books-style-ui, uiux-frontend-expert)
docs/                  master plan + admin page plan
backend/
  src/config/env.ts    validated env (zod); refuses to start on bad config
  src/db/              pg pool, migration runner, migrations/*.sql
  src/routes/          Express routers: health, auth, admin, app (company settings), zoho callback
  src/repos/           company-scoped queries (companyId always the first argument, taken from the session)
  src/services/        business logic, incl. waSessions.ts (one WhatsApp linked device per company)
  src/lib/             crypto, phone numbers, message templates, Zoho client, formatting
  src/app.ts           app factory (helmet, CORS to APP_ORIGIN only, JSON, logging with redaction)
  tests/               Vitest + supertest
frontend/
  src/app/             routes: /login, /admin/login, /admin, /app
  src/components/ui/   shared design-system components
  src/lib/             client helpers
  src/proxy.ts         route guard
```

## Database

Migrations: [backend/src/db/migrations/](backend/src/db/migrations/). Apply them with `npm run db:migrate` from `backend/`.

| Table | Stores | Why it can't be skipped |
|-------|--------|-------------------------|
| `admin_settings` | Admin passcode hash (HMAC), session version | Admin login |
| `companies` | Name, contact, 6-digit passcode hash, status, session version | Company login and isolation |
| `company_settings` | Company-wide settings: linked WhatsApp number, send pacing and daily limit, default country | Shared by all the company's organizations |
| `zoho_orgs` | Each Zoho Books organization of a company (up to 20): its API details and refresh token (encrypted with AES-256-GCM), granted scopes, sync state, PDF template, which document types sync | One company can have several organizations |
| `wa_auth_keys` | The WhatsApp linked-device session keys, each value encrypted | The link survives API restarts |
| `message_templates` | Message texts per organization and document type, one default per type | Picked and edited when sending |
| `invoices` | Local copy of Zoho invoices + WhatsApp send status | Filters, search, dashboard; fewer Zoho API calls |
| `documents` | Local copy of quotations, sales orders, purchase orders and payments + WhatsApp send status | Same as invoices, one table for all five types |
| `contacts_cache` | Customers' and vendors' phone numbers from Zoho | A sync doesn't fetch every contact again |
| `message_events` | Delivery history (sent → delivered → read / failed) | Each receipt arrives only once |
| `login_attempts` | Failed and successful logins per IP | Lockout; a 6-digit code can otherwise be guessed |

Passcodes are never stored, only `HMAC-SHA256(PASSCODE_PEPPER, passcode)`.

Background jobs use [pg-boss](https://github.com/timgit/pg-boss), which keeps its own tables in a `pgboss` schema in
the same database (created on first start). It needs the session pooler or a direct connection, not the
transaction pooler.

## Run locally

Prerequisites: Node 22+ and a Supabase project.

```bash
# 1. Install
cd backend  && npm install
cd ../frontend && npm install

# 2. Configure
cp backend/.env.example backend/.env          # set DATABASE_URL, generate secrets
cp frontend/.env.example frontend/.env.local

# 3. Database
cd backend && npm run db:migrate
cd backend && npm run db:seed    # optional, development only: 3 demo companies (prints their passcodes once)

# 4. Run (two terminals)
cd backend  && npm run dev     # http://localhost:4000
cd frontend && npm run dev     # http://localhost:3000
```

Check that everything is connected: <http://localhost:3000/api/health> should return
`{"status":"ok","db":"up"}`.

### Super admin

- Sign in at <http://localhost:3000/admin/login> with `ADMIN_BOOTSTRAP_PASSCODE` (first login only), then
  change it under **Settings → Admin passcode** and remove the variable from `.env`.
- **Companies** is a Zoho Books-style list with a split detail view: create a company, reset its passcode,
  edit, disable or enable. A new or reset passcode is shown once and is never stored in plain text.
- Disabling a company or resetting its passcode signs that company out everywhere immediately.
- **Zoho Books organizations**: in the company's detail pane the admin adds each organization (up to 20) with its
  own API details (data center, Client ID, Client Secret, Organization ID), and can edit or remove one. Create the
  details in Zoho API Console as a *Server-based Application* whose Authorized Redirect URI is
  `<APP_ORIGIN>/api/zoho/callback` (the same for every organization, shown with a Copy button).
  The company then signs in, opens the organization and selects **Connect Zoho Books**: Zoho asks it to approve
  read-only access, and the callback stores the refresh token encrypted after checking the Organization ID belongs
  to that Zoho account. Once one organization is connected, the company can add the account's other organizations
  from Settings → Zoho Books in one step: they reuse the same details and sign-in, so no Organization ID is typed.
  The Client Secret and token are AES-256-GCM encrypted; the browser only ever sees the secret masked.
- Shortcuts: `/` focuses search, `n` opens "New company", `Esc` closes the detail pane, arrow keys move in the list.

### Company settings (`/app/settings`)

A company signs in at <http://localhost:3000/login>. If it has more than one Zoho Books organization it picks one
(`/app/organizations`); the dropdown in the top bar switches organization at any time without signing in again.
The passcode, the WhatsApp number, the daily send limit and the default country are shared by all organizations;
everything else (Zoho connection, invoices, documents, sync, PDF template, message templates) belongs to one
organization. Then it opens **Settings**. There are four sections:

- **WhatsApp**: select **Show QR code** and scan it from WhatsApp on the business phone (**Linked devices →
  Link a device**), the same way as WhatsApp Web. The page shows the linked number, **Send test message** (the
  default message template with a sample PDF, at most `WA_TEST_MESSAGES_PER_HOUR` per hour), **Reconnect** when
  offline, and **Log out**. The top bar always shows the WhatsApp state.
- **Message templates**: one set per document type (Invoices, plus the types turned on in **Documents**), each
  template with a name, the message text with the type's fields (invoices: `{customer_name}`, `{invoice_number}`,
  `{amount}`, `{balance}`, `{due_date}`; quotations: `{quotation_number}`, `{valid_until}`; payments:
  `{payment_mode}`, …), and one default per type. A live preview shows the message with a sample of that type.
  When sending, the text can be edited per send.
- **Zoho Books**: Connect or disconnect (OAuth, after the admin has saved the API details), and the default
  **invoice PDF template** (listed from Zoho Books).
- **Sync**: one page for everything that comes in from Zoho Books, per organization. Automatic sync on or off
  (off: the organization syncs only when you select **Sync now**), the default country used to read phone numbers
  without a country code, then the invoice statuses and each document type (on or off, with its statuses).
  *Also apply to my other organizations* copies the automatic-sync choice, invoice statuses and document types.

How the invoice sync works:

- **Sync now** in the top bar, and automatically every `ZOHO_SYNC_INTERVAL_MINUTES` (30) for companies with auto
  sync on. One sync per company runs at a time. The top bar shows "Last synced …", and a banner shows why a sync
  failed.
- The first sync, and one a day after that, reads every invoice in the chosen statuses. The others read only
  invoices changed since the last sync (with a 10-minute overlap), so payments and voids come through.
- The customer's number is the primary contact person's mobile, then the contact's mobile, then the phone,
  normalized to E.164. Invoices without a usable mobile number are marked `missing` or `invalid`.
- Voided or deleted invoices are hidden; an invoice's WhatsApp send status is never changed by a sync.
- It stays under Zoho's 100 requests a minute, waits when Zoho says the limit was reached, and stops on the daily
  limit. If Zoho rejects the connection, the company is asked to connect Zoho Books again.
- The workers run inside the API. `WORKERS_ENABLED=false` makes an instance only enqueue jobs.

### Home and invoices (`/app`, `/app/invoices`)

- **Home** shows the setup steps until Zoho Books, WhatsApp and the first sync are done, then a dashboard: what's
  waiting, the last 7 days compared with the 7 before, a 7-day chart (with a table view) and recent activity.
- **Invoices**: views (All, Unsent, Sending, Sent, Delivered, Read, Failed), filters (Overdue, Due this week, No
  WhatsApp number, due-date range) and sortable columns, all kept in the address. Select an invoice to open it beside
  the list: send it, open it in Zoho Books, view the PDF, see the message and its history. ↑/↓ move, Esc closes.
- Press `/` anywhere to search invoices. To send what's overdue, use the **Overdue** and **Due this week** filters on Invoices.
- Dates such as "overdue" use `APP_TIMEZONE` (an IANA name, default `Asia/Colombo`).

### Quotations, orders and payments (`/app/quotations`, `/app/sales-orders`, `/app/payments-received`, `/app/purchase-orders`, `/app/payments-made`)

- Each type turned on in Settings → Sync appears in the sidebar under **Sales** or **Purchases**, with its
  unsent count, and on Home in the "Other documents" card. The types are chosen per organization; *Also apply to
  my other organizations* gives every organization the same choice in one save.
- The pages work like Invoices: views, filters ("Expiring this week" and so on, "No WhatsApp number"), search,
  sorting, ticking rows to send, and the split view with the document, its WhatsApp message and history. Payments
  show the invoices or bills they paid. ↑/↓ move, Esc closes.

### Sending invoices

- Tick invoices (or use **Send** on a row), then **Send on WhatsApp**. In the send window, choose a message template
  and edit the text for this send (optionally saving it to the template), choose the Zoho invoice PDF template, and
  check the preview for each invoice.
- **Attach file** in the send window adds up to 3 PDFs or images (JPEG/PNG, 10 MB each, 20 MB together) from the
  computer. They're sent after the document's PDF, to everyone in that send, and deleted from the portal once the
  send is done or undone.
- Each customer gets the invoice PDF from Zoho with the message as its caption. Sends go one at a time, 10-20
  seconds apart, at most 200 a day per company, after an 8-second **Undo** window.
- Status: queued → sending → sent → delivered → read, or failed with the reason. Problems that may pass (WhatsApp
  offline, Zoho busy) are retried up to 3 times. Invoices without a usable mobile number are skipped and listed.
- There's no Meta webhook: receipts come from the linked device.
- **Another number for one send:** when you send a single item, the send window lets you type another WhatsApp
  number for that send only (also for an item with no usable number in Zoho Books). The number is not saved
  anywhere: not in Zoho Books, not in the database. The API holds it in memory until the message goes out; if the API
  restarts first, the send fails and asks you to type the number again. Not available for bulk sends.
- Quotations, sales orders, purchase orders and payments are sent the same way (`POST /api/app/documents/send`),
  with their own message templates and Zoho's PDF of that document (`Quotation-QT-00012.pdf`, `Receipt-PR-00045.pdf`,
  …). They share the gaps and the daily limit with invoices.

How the WhatsApp link works:

- It uses [Baileys](https://baileys.wiki) (`baileys` 7.2.2+, which fixes a security advisory in 7.1.1 to 7.2.1),
  a library that connects as a **linked device**, like WhatsApp Web. It is **not** Meta's official WhatsApp
  Business API: WhatsApp can restrict a number that sends many messages to people who don't know it. The
  portal spaces out bulk sends, but the risk stays with the company's number.
- The session keys are stored **encrypted** in `wa_auth_keys` (AES-256-GCM with `ENCRYPTION_KEY`). Nothing is
  stored until the phone scans the code. **Log out** unlinks the device and deletes the keys.
- The links live in the API process, which reconnects them when it starts. **Run one API instance**, on a host
  that keeps the process running (Render, Railway, Fly.io or a VPS, not serverless). Disabling a company pauses
  its link; enabling it resumes the link.
- The phone must come online now and then: WhatsApp logs out linked devices when the phone hasn't been used for
  about 14 days.

### Secrets (`backend/.env`, never committed)

| Variable | How to generate |
|----------|-----------------|
| `DATABASE_URL` | Supabase dashboard → **Connect** → *Session pooler* connection string |
| `PASSCODE_PEPPER` | `openssl rand -base64 48` |
| `ENCRYPTION_KEY` | `openssl rand -base64 32` (must decode to exactly 32 bytes) |
| `SESSION_SECRET` | `openssl rand -base64 48` |
| `ADMIN_BOOTSTRAP_PASSCODE` | 8-12 digits; used only on first admin login, then remove it |

### Scripts

| | backend | frontend |
|--|---------|----------|
| dev server | `npm run dev` | `npm run dev` |
| type check | `npm run typecheck` | `npm run typecheck` |
| tests / lint | `npm test` | `npm run lint` |
| demo data (dev only) | `npm run db:seed` | |
| new encryption key | `npm run db:rotate-key` | |
| production build | `npm run build && npm start` | `npm run build && npm start` |

## Deploy

Follow **[DEPLOY.md](DEPLOY.md)**. The short version:

- **Backend** on Render (always-on, one instance, Frankfurt). Set every variable from `backend/.env.example`,
  `APP_ORIGIN` to the frontend's HTTPS address, and check `TRUST_PROXY_HOPS` after the first deploy.
- **Frontend** on Vercel. Set `API_INTERNAL_URL` to the API's URL.
- **Database** on Supabase. Migrations run in Render's pre-deploy step (`npm run db:migrate`).
- Changing `ENCRYPTION_KEY` later: `npm run db:rotate-key` (see `DEPLOY.md`, section 8).
