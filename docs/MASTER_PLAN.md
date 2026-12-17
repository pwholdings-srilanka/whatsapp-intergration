# MASTER PROMPT: Multi-company WhatsApp Invoice Portal (Zoho Books → WhatsApp)

> Paste everything below the line into Claude Code, opened in the root of the
> `Whatsapp_Portal_Zohobooks` repository. This prompt describes the WHOLE platform
> and the order to build it. Build it phase by phase: finish a phase, show me the
> result, and wait for my "go" before starting the next one.

---

## 0. Role and working rules

Act as a senior full-stack engineer and senior UI/UX designer who specializes in
Zoho Books-style business apps. Work in small, reviewable steps.

- Read the existing repository FIRST and adapt this plan to its real stack. Do not
  rewrite working code just to match this prompt. If the repo already has a
  framework (React/Vite, Next.js, plain HTML, Node/Express…), keep it and tell me
  how you mapped the plan onto it.
- Recommended stack if the repo has none yet: **React + TypeScript + Vite +
  Tailwind** for the frontend, **Supabase** (Postgres + Edge Functions in Deno)
  for the backend, **WhatsApp Cloud API** (official Meta API) for sending.
- Never commit secrets. Never print real tokens in logs. Never send API
  credentials back to the browser after they are saved.
- Commit after each phase with a clear message. Do NOT push unless I ask.
- At the end of each phase give me: what you built, files changed, how to run and
  test it, and anything I must set up by hand (secrets, Meta/Zoho console steps).

## 1. What we are building

A web portal where **many companies** can each send their **Zoho Books invoices to
their customers on WhatsApp** and track the status (sent, delivered, read, failed).

There is **no email signup and no username/password**. Everyone logs in with a
**passcode only**:

| Role | How they log in | What they can do |
|------|-----------------|------------------|
| **Super admin** (me) | Admin passcode on a separate admin login page | Create companies, assign or auto-generate each company's 6-digit passcode, reset passcodes, enable/disable companies, see an audit log, change the admin passcode |
| **Company user** | Their company's 6-digit passcode on the main login page | See only their own company's data. Enter their own Zoho Books API Console details and WhatsApp Cloud API details in Settings, sync invoices, send them on WhatsApp, see status and history |

Every company's data is fully isolated. One company can never see or change
another company's invoices, settings or credentials.

## 2. Design direction (Zoho Books style, our own brand)

Use the `zoho-books-style-ui` skill if available. Borrow Zoho Books layout
patterns and interactions; never use Zoho's logo, name, artwork or assets.

**Brand tokens (replace the skill's defaults with these):**

```css
:root{
  --accent:#D10A0A; --accent-hover:#B30808; --accent-rgb:209,10,10;
  --ink:#03090D;            /* headings, dark sidebar base */
  --text:#03090D; --text-2:#2B333B; --muted:#5F6871;
  --bg:#F4F5F7; --surface:#FFFFFF;
  --border:#E4E7EE; --border-strong:#D5D9E2; --divider:#EEF0F5;
  --pane-dark:#0B1117; --pane-dark-text:#D9DDEA;
  --ok:#16A34A; --ok-bg:#E6F6EC;
  --bad:#B42318; --bad-bg:#FDECEA;
  --info:#1D4ED8; --info-bg:#E8EFFE;
  --draft:#475467; --draft-bg:#EEF0F4;
  --warn:#B45309; --warn-bg:#FEF3C7;
  --radius-sm:6px; --radius:8px; --radius-card:12px;
  --shadow-card:0 1px 3px rgba(16,24,40,.06);
}
```

- Font: **Inter** (system fallback). Body 13-14px, section titles 16px, page titles 20px, KPIs 24-28px.
- Currency: `LKR 1,116,250` (Western grouping, currency code shown, `tabular-nums`, right-aligned).
- **App shell:** dark collapsible left sidebar (232px → 64px), white top bar 60-64px with global search (`/` shortcut), one primary "+ New"/main action, profile menu with Log out. Light grey content area, white cards.
- **Signature patterns to use:** list view with filter chips and bulk-action bar; **split list-detail view** (list collapses to ~370px on the left, record opens on the right with a sticky action bar); status pills with dot + word; diagonal status ribbon on invoice previews (PAID, OVERDUE, FAILED, SENT); empty states with a decorative outline-icon pattern (invoice, chat bubble, WhatsApp-style phone, check circle, coin) at 6-16% red opacity; toasts with **Undo** for reversible actions; confirm dialogs for destructive ones.
- **WhatsApp status is always visible** in the top bar for company users: green dot "WhatsApp connected" or red dot "WhatsApp not set up / offline" with a link to Settings.
- Accessibility: WCAG 2.2 AA contrast, real buttons/labels/tables, visible red focus ring, `aria-current` on active nav, `role="status"` for toasts, `prefers-reduced-motion` respected.
- Responsive: ≥1280 full sidebar + split view; 1024-1279 icon sidebar; 760-1023 split view stacks; <760 drawer nav and card lists.
- If the repo (or my design files) already contain the Zoho-style prototype (`zoho-style/portal.html`, `zoho-style/login.html`) or the light split-screen login, reuse their markup and styles instead of redesigning.

## 3. Phase 0: Repo inspection and hygiene (do this first)

1. Explore the repo and report: framework, language, package manager, folder layout, existing pages, any backend, any committed secrets.
2. **The repo has no `.gitignore` yet. Create one now**, covering at least:
   ```gitignore
   # dependencies
   node_modules/
   .pnpm-store/
   # env and secrets
   .env
   .env.*
   !.env.example
   *.pem
   *.key
   # build output
   dist/
   build/
   .next/
   out/
   .vercel/
   .netlify/
   coverage/
   # supabase local
   supabase/.temp/
   supabase/.branches/
   # logs and caches
   *.log
   npm-debug.log*
   yarn-debug.log*
   pnpm-debug.log*
   .cache/
   .eslintcache
   *.tsbuildinfo
   # OS and editor
   .DS_Store
   Thumbs.db
   .vscode/*
   !.vscode/extensions.json
   .idea/
   ```
3. If `node_modules/`, `dist/`, `.env` or any secret is already tracked, untrack it with `git rm -r --cached <path>` (keep the local files) and tell me. If a real secret was ever committed, tell me which one so I can rotate it.
4. Create `.env.example` listing every variable the app needs, with placeholder values and a comment for each.
5. Add a short `README.md` section: how to install, run locally, and deploy.

## 4. Phase 1: Foundation and design system

- Set up the stack (or keep the existing one), Tailwind theme mapped to the tokens above, Inter font.
- Build the shared components once and reuse them everywhere: `AppShell`, `Sidebar` (NavItem, NavGroup), `TopBar`, `Button`, `Input`, `PasscodeInput` (6 boxes, auto-advance, paste, backspace), `Modal`, `ConfirmDialog`, `Toast` (with Undo), `StatusBadge`, `FilterChips`, `DataTable` (checkbox column, sortable headers, skeleton rows, empty state), `SplitView` (ListPane, DetailPane), `ActionBar`, `Alert`, `KpiCard`, `EmptyState`, `PatternBackground`, `MaskedSecret` (shows `••••••ab12` + "Replace" button).
- Router with three areas: public (`/login`, `/admin/login`), admin (`/admin/*`), company (`/app/*`). Route guards based on the server session role.

## 5. Phase 2: Database (Supabase Postgres)

Create migrations (in `supabase/migrations/`) for:

| Table | Key columns |
|-------|-------------|
| `companies` | `id uuid pk`, `name text`, `passcode_lookup text unique` (HMAC, see §6), `passcode_last_rotated_at`, `status text check (status in ('active','disabled'))`, `contact_name`, `contact_phone`, `notes`, `created_at`, `updated_at` |
| `company_settings` | `company_id pk/fk`, Zoho: `zoho_dc` (com, in, eu, com.au, jp, ca, sa, uk), `zoho_client_id`, `zoho_client_secret_enc`, `zoho_refresh_token_enc`, `zoho_org_id`, `zoho_connected_at`; WhatsApp: `wa_phone_number_id`, `wa_business_account_id`, `wa_access_token_enc`, `wa_app_secret_enc`, `wa_verify_token`, `wa_template_name`, `wa_template_lang`, `wa_connected_at`; display: `currency` default `LKR`, `logo_url` |
| `sessions` | `id uuid pk`, `token_hash text unique`, `role text check (role in ('admin','company'))`, `company_id uuid null`, `created_at`, `expires_at`, `last_seen_at`, `revoked_at`, `ip`, `user_agent` |
| `login_attempts` | `id`, `ip`, `area ('admin'|'company')`, `success bool`, `company_id null`, `created_at` |
| `invoices` | `id`, `company_id`, `zoho_invoice_id`, `invoice_number`, `customer_name`, `customer_phone`, `total`, `balance`, `currency`, `invoice_date`, `due_date`, `zoho_status`, `send_status ('unsent','queued','sent','delivered','read','failed')`, `last_error`, `synced_at`; unique `(company_id, zoho_invoice_id)` |
| `message_events` | `id`, `company_id`, `invoice_id`, `wa_message_id`, `status`, `error_code`, `error_text`, `payload jsonb`, `created_at` |
| `audit_log` | `id`, `actor_role`, `company_id null`, `action`, `details jsonb`, `ip`, `created_at` |
| `admin_settings` | single row: `admin_passcode_lookup`, `updated_at` |

- **Enable RLS on every table and add NO policies for `anon`/`authenticated`.** The browser never talks to tables directly. All reads and writes go through Edge Functions using the service-role key, which check the session and always filter by the session's `company_id`.
- Add indexes on `company_id`, `send_status`, `due_date`, `sessions.token_hash`, `login_attempts (ip, created_at)`.

## 6. Phase 3: Passcode auth (server side only)

**Secrets (Supabase Edge Function secrets, never in the frontend):**
`PASSCODE_PEPPER` (32+ random bytes), `ENCRYPTION_KEY` (32 bytes, base64, for AES-256-GCM), `ADMIN_PASSCODE` only for first-time bootstrap (then stored hashed in `admin_settings` and the secret can be removed).

**Hashing:** a 6-digit code has only 1,000,000 values, so a plain salted hash can't be looked up and a plain unsalted hash is trivially reversible. Use
`passcode_lookup = HMAC-SHA256(PASSCODE_PEPPER, passcode)` (hex). This is deterministic (so we can look a company up by passcode and enforce uniqueness) but useless to an attacker without the server-only pepper. Compare with a constant-time function.

**Edge functions:**
- `auth-login` `{ passcode }` → looks up `companies.passcode_lookup`; if found and `status='active'`, creates a session. Never says whether a passcode "exists"; always returns the same generic error "Incorrect passcode".
- `admin-login` `{ passcode }` → checks against `admin_settings.admin_passcode_lookup`. Admin passcode is **8+ digits** so it can never collide with a company code. Admin login lives at `/admin/login`, not linked from the main login.
- `auth-session` → returns `{ role, company: { id, name } }` for the current token, or 401.
- `auth-logout` → revokes the session.
- **Lockout:** a wrong passcode doesn't tell us which company was targeted, so lock by client: after **5 failed attempts from the same IP within 15 minutes, block that IP for 15 minutes** (admin area: 5 attempts → 30 minutes). Also add a global safety limit (e.g. 100 failures/minute across all IPs → temporary block + audit entry). Show "Too many attempts. Try again in 14 min." with a countdown.
- **Sessions:** random 32-byte token; store only `SHA-256(token)`. Send it as an `HttpOnly; Secure; SameSite=Strict` cookie if frontend and functions share a domain; otherwise return it and keep it in memory + `sessionStorage` and send as `Authorization: Bearer`. Company sessions expire after 12 hours (sliding), admin sessions after 2 hours. Disabling a company or resetting its passcode **revokes all of that company's sessions** immediately.
- Every function validates input (zod or equivalent), sets CORS to the app's origin only, and logs to `audit_log` (never logging passcodes or tokens).

## 7. Phase 4: Admin area (`/admin/*`)

Built in detail by the separate **Admin page prompt** (`02-admin-page-prompt.md`). Summary: Companies list + split detail view, Create company (name, contact, assign or auto-generate a unique 6-digit passcode, shown ONCE with Copy), Reset passcode, Disable/Enable, audit log, change admin passcode.

## 8. Phase 5: Company Settings (`/app/settings`)

Two-level Zoho-style settings: left categories, right forms, search box.

**8.1 Zoho Books connection**
- Fields: Data center (dropdown: zoho.com, zoho.in, zoho.eu, zoho.com.au, zoho.jp, zohocloud.ca, zoho.sa, zoho.uk), Client ID, Client Secret.
- Short in-page guide: "Create a *Server-based Application* in Zoho API Console, set the Authorized Redirect URI to `<our callback URL>` (show it with a Copy button), then paste the Client ID and Secret here."
- "Connect Zoho Books" button → OAuth authorization (scope `ZohoBooks.invoices.READ,ZohoBooks.contacts.READ,ZohoBooks.settings.READ`, `access_type=offline`, `prompt=consent`) → edge function `zoho-oauth-callback` exchanges the code, stores the **encrypted refresh token**, then lists organizations so the user picks one (`zoho_org_id`).
- Fallback option "Use a Self Client grant code" for users who prefer it: paste a grant code, server exchanges it.
- Use the right accounts/API domain for the chosen data center. Refresh access tokens server-side; cache them in memory only.

**8.2 WhatsApp Cloud API connection**
- Fields: Phone number ID, WhatsApp Business Account ID, Permanent access token (System User token), App secret, Template name + language (default `en`).
- Show the webhook URL and a generated Verify token, each with Copy, plus a short guide for setting them in the Meta app.
- "Test connection" button: calls the Graph API for the phone number and shows the display number and quality rating; "Send test message" to a number the user types.

**8.3 Rules for all credentials**
- Encrypt secrets with AES-256-GCM (`ENCRYPTION_KEY`, random 12-byte IV per value, store `iv:ciphertext:tag`).
- After saving, the API returns only masked values (`••••••ab12`) and `connected_at`. A "Replace" button clears the field for a new value. Secrets are never returned to the browser.
- "Disconnect" (confirm dialog) wipes the stored credentials.
- Other settings: company display name, logo, default message text, currency format.

## 9. Phase 6: Zoho invoice sync

- Edge function `zoho-sync`: pulls invoices (paginated) for the company's org, upserts into `invoices` by `(company_id, zoho_invoice_id)`, pulls customer mobile numbers from contacts / contact persons, normalizes them to E.164 (default country Sri Lanka +94), flags invoices with no number.
- Manual "Sync now" button in the top bar with last-synced time; optional scheduled sync (pg_cron every 30 min per connected company).
- Fetch the invoice PDF on demand when sending (don't store PDFs long term unless needed; if stored, use a private Storage bucket per company with signed URLs).

## 10. Phase 7: WhatsApp sending and status tracking

- Edge function `wa-send` `{ invoiceIds[] }`: for each invoice, get the PDF from Zoho, upload it to the WhatsApp media endpoint (or use a short-lived signed URL), send the approved **template message** with a document header (the PDF) and body variables (customer name, invoice number, amount `LKR 1,116,250`, due date). Store the returned `wa_message_id`, set `send_status='sent'`, write `message_events`.
- Bulk send: queue + small concurrency (e.g. 5 at a time) with retry on rate limits; show progress.
- Undo: "Sent 12 invoices. Undo" toast delays the real send by ~5 seconds.
- Edge function `wa-webhook` (one shared URL): `GET` handles the verify challenge (per-company verify token); `POST` verifies the `X-Hub-Signature-256` with the matching company's app secret, finds the company by `phone_number_id` in the payload, and updates `sent → delivered → read` or `failed` (with Meta's error code/text). Idempotent on `wa_message_id + status`.
- Failed sends show the reason and a Retry button.

## 11. Phase 8: Company portal screens (`/app/*`)

- **Dashboard:** setup state ("Finish setting up": Connect Zoho, Connect WhatsApp, First sync) until both are connected; live state with KPIs (Unsent, Sent, Delivered, Failed, each with change vs last 7 days), 7-day sends chart (with text summary), waiting-to-send list, recent activity.
- **Invoices:** filter chips (All, Unsent, Sent, Delivered, Read, Failed, Overdue, Due this week, No WhatsApp number), search, bulk "Send on WhatsApp", sortable table, pagination.
- **Invoice detail (split view):** list on the left, right pane with sticky action bar (Send on WhatsApp primary, Retry, Open in Zoho, ⋯), alert (overdue / failed / no number), document-style invoice preview with ribbon, WhatsApp message preview, send history timeline.
- **Templates:** preview of the approved template and the variables used.
- **WhatsApp page:** connection status, phone number, quality rating, test message.
- **Settings:** as in Phase 5.
- Live updates: poll every 15 seconds on lists/dashboard (or Supabase Realtime broadcast on a per-company channel), plus a manual refresh.

## 12. Phase 9: Testing, security review, deploy

- Unit tests for: HMAC passcode, AES encrypt/decrypt, lockout logic, phone normalization, LKR formatting, webhook signature check.
- Integration test: company A's session can never read company B's invoices or settings (try every endpoint).
- Run a security review of the whole diff: secrets, CORS, input validation, RLS, error messages that leak info.
- Test with Zoho sandbox/test org and the WhatsApp Cloud API test number before going live.
- Deploy: frontend (Vercel/Netlify/Cloudflare Pages), Supabase project, set all secrets, set Meta webhook URL. Write a `DEPLOY.md` checklist.

## 13. Definition of done (every phase)

- Works on desktop and mobile widths, no console errors.
- Empty, loading, error and long-text states handled.
- Keyboard: `/` search, `Esc` closes panels/modals, arrows move in split lists, focus visible.
- No secrets in git, `.env.example` up to date, README updated.
- Short report to me with how to test.

**Start now with Phase 0 (repo inspection + `.gitignore`) and Phase 1. Stop after Phase 1 and report.**
