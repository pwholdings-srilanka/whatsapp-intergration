# ADMIN PAGE PROMPT: Super admin area (build this first)

> Paste everything below the line into Claude Code, opened in the root of the
> `Whatsapp_Portal_Zohobooks` repository. If you also have `01-master-prompt.md`,
> put it in the repo as `docs/MASTER_PLAN.md` first so Claude Code can read the
> whole plan; this prompt builds only the admin part.

---

## Role

Act as a senior full-stack engineer and senior UI/UX designer specializing in
Zoho Books-style admin interfaces. Use the `zoho-books-style-ui` skill if it is
available. Borrow Zoho Books layout and interaction patterns; never use Zoho's
logo, name or artwork. Read `docs/MASTER_PLAN.md` if it exists.

## Goal

Build the **super admin area** of a multi-company WhatsApp invoice portal. There
is no signup and no username/password. The admin logs in with an **admin
passcode**, then manages **companies**. Each company gets a **unique 6-digit
passcode** that the company later uses to log in to its own portal (the company
portal is NOT part of this task, but create a placeholder `/app` page that shows
"Welcome, <Company name>" so we can test company login end to end).

## Step 1: Inspect the repo and fix hygiene

1. Explore the repo and tell me the stack you found and how you'll fit this work into it. Keep the existing stack if there is one. If there's none, use **React + TypeScript + Vite + Tailwind** and **Supabase** (Postgres + Edge Functions).
2. **There is no `.gitignore` yet. Create it first** with at least: `node_modules/`, `.pnpm-store/`, `.env`, `.env.*`, `!.env.example`, `*.pem`, `*.key`, `dist/`, `build/`, `.next/`, `out/`, `.vercel/`, `.netlify/`, `coverage/`, `supabase/.temp/`, `supabase/.branches/`, `*.log`, `npm-debug.log*`, `.cache/`, `.eslintcache`, `*.tsbuildinfo`, `.DS_Store`, `Thumbs.db`, `.vscode/*`, `!.vscode/extensions.json`, `.idea/`.
3. If any of those paths are already tracked, untrack them with `git rm -r --cached` and tell me. If a secret was ever committed, tell me so I can rotate it.
4. Create `.env.example` with every variable used (frontend: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` / publishable key, `VITE_FUNCTIONS_URL`; server secrets listed as comments: `PASSCODE_PEPPER`, `ENCRYPTION_KEY`, `ADMIN_BOOTSTRAP_PASSCODE`, `APP_ORIGIN`).

## Step 2: Design system (only what the admin area needs, built to be reused)

Brand tokens (CSS variables + Tailwind theme):

```css
:root{
  --accent:#D10A0A; --accent-hover:#B30808; --accent-rgb:209,10,10;
  --ink:#03090D; --text:#03090D; --text-2:#2B333B; --muted:#5F6871;
  --bg:#F4F5F7; --surface:#FFFFFF;
  --border:#E4E7EE; --border-strong:#D5D9E2; --divider:#EEF0F5;
  --pane-dark:#0B1117; --pane-dark-text:#D9DDEA;
  --ok:#16A34A; --ok-bg:#E6F6EC; --bad:#B42318; --bad-bg:#FDECEA;
  --draft:#475467; --draft-bg:#EEF0F4; --warn:#B45309; --warn-bg:#FEF3C7;
  --radius-sm:6px; --radius:8px; --radius-card:12px;
  --shadow-card:0 1px 3px rgba(16,24,40,.06);
}
```

- Font **Inter**; 13-14px body, 16px section titles, 20px page titles, 24-28px KPI numbers; tabular figures for numbers.
- Outline icons (Lucide), 1.8px stroke; tooltip on every icon-only button.
- Components (put them in `src/components/ui/` so the company portal reuses them): `AppShell`, `Sidebar`, `TopBar`, `Button` (primary/secondary/ghost/danger, loading spinner inside), `Input`, `PasscodeInput` (N boxes, auto-advance, paste, backspace, numeric keypad on mobile, `autocomplete="one-time-code"`), `Modal`, `ConfirmDialog`, `Toast` (with Undo, `role="status"`), `StatusBadge` (pill + dot + word), `FilterChips` (`aria-pressed`), `DataTable` (sortable, skeleton rows, empty state), `SplitView`, `ActionBar`, `Alert`, `KpiCard`, `EmptyState`, `PatternBackground`, `CopyButton`.
- `PatternBackground`: original inline-SVG tile (~200×130) of thin outline icons (invoice, chat bubble, phone, check circle, coin, building) rotated −15° to +15°, small dots and rings in the gaps, stroke `rgba(var(--accent-rgb), .08)`, 1.5px, no fills, `aria-hidden="true"`. Never behind tables or forms.

## Step 3: Database (Supabase migrations)

Create migrations in `supabase/migrations/` for the tables the admin area needs (use the same names as the master plan so later phases fit):

- `companies`: `id uuid pk default gen_random_uuid()`, `name text not null`, `contact_name text`, `contact_phone text`, `notes text`, `passcode_lookup text not null unique`, `passcode_last_rotated_at timestamptz`, `status text not null default 'active' check (status in ('active','disabled'))`, `last_login_at timestamptz`, `created_at`, `updated_at`.
- `company_settings`: `company_id uuid pk references companies on delete cascade` (empty columns for Zoho/WhatsApp are added in a later phase; create the row when a company is created). Add `zoho_connected_at timestamptz`, `wa_connected_at timestamptz` now so the admin list can show setup status.
- `admin_settings`: single row (`id int pk check (id = 1)`), `admin_passcode_lookup text`, `updated_at`.
- `sessions`: `id`, `token_hash text unique`, `role text check (role in ('admin','company'))`, `company_id uuid null references companies on delete cascade`, `created_at`, `expires_at`, `last_seen_at`, `revoked_at`, `ip`, `user_agent`.
- `login_attempts`: `id`, `ip`, `area text check (area in ('admin','company'))`, `success bool`, `company_id uuid null`, `created_at`; index on `(ip, area, created_at)`.
- `audit_log`: `id`, `actor_role`, `company_id uuid null`, `action text`, `details jsonb`, `ip`, `created_at`.

**Enable RLS on every table with NO policies for `anon` or `authenticated`.** The browser never queries tables directly; everything goes through Edge Functions using the service-role key.

## Step 4: Server-side auth and admin API (Supabase Edge Functions, Deno)

Shared module `supabase/functions/_shared/`:
- `passcode.ts`: `lookupHash(passcode) = HMAC-SHA256(PASSCODE_PEPPER, passcode)` as hex, constant-time compare. (A 6-digit code has only 1M values, so a server-only pepper is what makes the stored value safe; it also lets us look up and enforce uniqueness.) `generatePasscode()` uses `crypto.getRandomValues`, 6 digits, allows leading zeros, rejects weak codes (`000000`, `123456`, `111111`, all same digit, straight runs up/down) and retries until the lookup hash is unique.
- `session.ts`: create a random 32-byte token, store only `SHA-256(token)`; admin sessions expire after 2 hours (sliding), company sessions after 12 hours. `requireAdmin(req)` and `requireCompany(req)` helpers.
- `ratelimit.ts`: lockout by IP: **5 failed attempts in 15 minutes → blocked for 15 minutes** on company login; **5 failures → 30 minutes** on admin login. Return `retryAfterSeconds`. Global guard: if failures across all IPs pass 100/minute, block logins for 5 minutes and write an audit entry.
- `cors.ts`: allow only `APP_ORIGIN`. `validate.ts`: zod schemas for every input.
- Token transport: `HttpOnly; Secure; SameSite=Strict` cookie when the app and functions share a domain; otherwise return the token, keep it in memory + `sessionStorage`, and send `Authorization: Bearer`. Pick one, explain why.

Functions:

| Function | Who | What |
|----------|-----|------|
| `admin-login` | public | `{ passcode }` (8-12 digits). On first run, if `admin_settings` is empty, seed it from `ADMIN_BOOTSTRAP_PASSCODE` and tell me to delete that secret afterwards. Generic error "Incorrect passcode"; lockout as above. |
| `auth-login` | public | `{ passcode }` (exactly 6 digits). Finds the company by lookup hash. Disabled company → "This account is disabled. Contact your administrator." Generic error otherwise. Updates `last_login_at`. |
| `auth-session` | any | Returns `{ role, company? }` or 401. |
| `auth-logout` | any | Revokes the current session. |
| `admin-companies-list` | admin | Search by name/contact, filter by status and setup state, sort, paginate. Returns name, contact, status, created, last login, Zoho connected?, WhatsApp connected?. Never returns any passcode data. |
| `admin-companies-get` | admin | One company + its recent audit entries. |
| `admin-companies-create` | admin | `{ name, contactName?, contactPhone?, notes?, passcodeMode: 'auto' | 'manual', passcode? }`. Manual passcode must be 6 digits, not weak, and not already used (error "This passcode is already in use. Choose another or auto-generate."). Creates `company_settings` row. Returns the plain passcode **once** in this response only. |
| `admin-companies-update` | admin | Name, contact, notes. |
| `admin-companies-reset-passcode` | admin | Auto or manual, same rules. Revokes all sessions of that company. Returns the new passcode once. |
| `admin-companies-set-status` | admin | `active` / `disabled`. Disabling revokes all that company's sessions. |
| `admin-audit-list` | admin | Paginated audit log with filters (company, action, date range). |
| `admin-change-passcode` | admin | `{ currentPasscode, newPasscode }` (8-12 digits, confirm twice). Revokes all other admin sessions. |

Every admin action writes to `audit_log` (`company.created`, `company.passcode_reset`, `company.disabled`, `company.enabled`, `company.updated`, `admin.login`, `admin.login_failed`, `admin.passcode_changed`). **Never log or store a plain passcode or token anywhere.**

## Step 5: Admin screens (Zoho Books style)

### 5.1 `/admin/login`
- Light split screen: left half `PatternBackground` with the product name and a one-line tagline; right half a white card "Admin sign in", `PasscodeInput` (8 boxes, or a single masked numeric field if 8-12 digits), "Sign in" primary button enabled only when complete, show/hide toggle.
- Errors inline under the boxes: just "Incorrect passcode." (don't show how many attempts are left; it helps attackers pace their guesses). Lockout shows "Too many attempts. Try again in 14:52" with a live countdown and disabled input.
- Not linked from the company login page.

### 5.2 Admin shell
- Dark left sidebar (232px, collapsible to 64px, state saved in `localStorage`): product logo/name + small "Admin" tag, nav: **Companies**, **Activity log**, **Settings**. `aria-current` on the active item.
- White top bar: global search (`/` focuses it, searches companies), primary "+ New company" button, profile menu (Change passcode, Log out). Session expiry warning toast 2 minutes before timeout with "Stay signed in".

### 5.3 Companies page `/admin/companies` (main screen)
- Header: title "Companies" with a view switcher ("All companies ▾"), "+ New company" primary, ⋯ menu (Export CSV).
- KPI strip (4 `KpiCard`s): Total companies, Active, Disabled, Fully set up (Zoho + WhatsApp connected).
- Filter chips: All, Active, Disabled, Needs setup. Search box.
- Table columns: checkbox, **Company name** (red accent link), Contact, Status (`StatusBadge`: Active green, Disabled grey), Setup (two small pills: "Zoho ✓/—", "WhatsApp ✓/—"), Last login (relative time, full date on hover), Created. Sortable headers, skeleton rows while loading, pagination.
- Bulk-action bar when rows are selected: Disable, Enable (confirm dialog listing the companies).
- Empty state: pattern background, "No companies yet", "Create your first company" primary.
- Keyboard: `n` opens New company, arrow keys move between rows, `Enter` opens.

### 5.4 Split list-detail `/admin/companies/:id`
- Clicking a row collapses the list to a ~370px left pane (name bold, contact muted, status colored text on the right; selected row tinted with a 3px red left border, `aria-current`). Right pane shows the company:
- Sticky action bar: **Reset passcode** (primary), Edit, Disable/Enable, ⋯ (Copy company ID). `Esc` closes the detail.
- Alert banner when disabled ("This company is disabled. Its users can't sign in.") or not set up ("Waiting for the company to connect Zoho Books and WhatsApp.").
- Tabs: **Overview** (name, contact, notes, created, last login, passcode last changed, setup status for Zoho and WhatsApp with connected dates; NEVER show the passcode, show "•••••• set on 15 Dec 2026"), **Activity** (this company's audit entries as a timeline).

### 5.5 New company modal / drawer
- Fields: Company name (required), Contact name, Contact phone (WhatsApp format hint, `+94…`), Notes.
- Passcode section with two radio options: **Auto-generate (recommended)** and **Set manually** (6-box `PasscodeInput`, inline checks: 6 digits, not weak, uniqueness checked on submit).
- Footer: Cancel, **Create company** (primary, spinner inside while saving). Warn on unsaved changes when closing.
- **Success screen inside the modal:** "Company created" + the passcode in large tabular digits (`482 913`) + `CopyButton` + "Share on WhatsApp" link (`https://wa.me/<contact phone>?text=…` with a short message containing the login URL and passcode) + a clear warning: "This passcode is shown only once. Copy it now. You can reset it later, but you can't view it again." Button "Done".

### 5.6 Reset passcode dialog
- Explains that the old passcode stops working and the company is signed out everywhere. Same Auto/Manual choice. Confirm → same show-once success screen with Copy and Share.

### 5.7 Disable / Enable
- Disable uses a `ConfirmDialog` ("Disable Acme Traders? Its users are signed out and can't sign in until you enable it again."). Enable needs no confirm but shows a toast with **Undo**.

### 5.8 Activity log `/admin/activity`
- Table: time, action (readable text, e.g. "Passcode reset for Acme Traders"), company link, IP. Filters: company, action type, date range. Pagination.

### 5.9 Settings `/admin/settings`
- Two-level layout (left categories, right form): **Security** → Change admin passcode (current, new, confirm; 8-12 digits) and "Sign out all other admin sessions".

### 5.10 Company login `/login` + placeholder `/app`
- Same light split-screen design with a 6-box `PasscodeInput`. On success go to `/app`, which for now shows the app shell with "Welcome, <Company name>" and a Log out button. Route guards: `/admin/*` needs an admin session, `/app/*` a company session; otherwise redirect to the right login page.

## Step 6: States, accessibility, responsive

- Every screen handles loading (skeletons), empty, error (inline message + Retry), and long text (truncate with full value in a tooltip).
- WCAG 2.2 AA: contrast ≥4.5:1 (check `--muted` on `--bg` and white on `--accent`), labels on all inputs, visible red focus ring, `role="status"` toasts, `aria-pressed` chips, `prefers-reduced-motion`.
- Responsive: ≥1280 full sidebar + split view; 1024-1279 icon sidebar; 760-1023 split view stacks (list above detail); <760 drawer nav, table becomes cards, sticky bottom primary button.

## Step 7: Tests and hand-off

- Unit tests: passcode generator (6 digits, no weak codes, leading zeros allowed), HMAC lookup, rate limiter (5 failures → lock, unlock after window), session expiry.
- Integration tests against the local Supabase stack (`supabase start`): create company → log in with its passcode → reset passcode → old one fails, new one works, old session is revoked → disable → login blocked. A company session calling any `admin-*` function gets 403.
- Seed script for local dev: admin passcode `12345678` and 3 demo companies (dev only, never in production).
- Commit with clear messages. **Do not push.**
- Report back: stack decision, files created, how to run locally (`supabase start`, `supabase functions serve`, `npm run dev`), which secrets I must set (`supabase secrets set PASSCODE_PEPPER=… ENCRYPTION_KEY=… ADMIN_BOOTSTRAP_PASSCODE=… APP_ORIGIN=…`) and how to generate them (`openssl rand -base64 32`), plus screenshots or a short description of each screen.

## Out of scope for this task

Zoho Books connection, WhatsApp sending, invoices, and the company dashboard. Just leave the `company_settings` columns and the `/app` placeholder ready for them.
