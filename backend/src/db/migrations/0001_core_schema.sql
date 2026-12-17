-- 0001_core_schema.sql
-- Essential tables only (6). See README → "Database".
--
-- Sessions are signed cookies (JWT), not a table. A session is revoked by bumping
-- `session_version` on the company (or admin_settings): tokens carry the version
-- they were issued with, and any mismatch is rejected.
--
-- Security model: RLS is ENABLED on every table with NO policies, and anon /
-- authenticated have no privileges. The browser never queries Supabase directly;
-- only the backend's privileged Postgres connection reads or writes.

-- ── helpers ────────────────────────────────────────────────────────────────
create or replace function set_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ── admin_settings: single row holding the admin passcode ─────────────────
create table admin_settings (
  id                     smallint primary key default 1 check (id = 1),
  admin_passcode_lookup  text not null,              -- HMAC-SHA256(PASSCODE_PEPPER, passcode), hex
  session_version        integer not null default 1, -- bump to sign out every admin session
  updated_at             timestamptz not null default now()
);

-- ── companies: one row per customer company ───────────────────────────────
create table companies (
  id                        uuid primary key default gen_random_uuid(),
  name                      text not null check (length(trim(name)) between 1 and 200),
  contact_name              text check (length(contact_name) <= 200),
  contact_phone             text check (length(contact_phone) <= 32),
  notes                     text check (length(notes) <= 2000),
  passcode_lookup           text not null unique,     -- HMAC of the 6-digit passcode, never the passcode
  passcode_last_rotated_at  timestamptz not null default now(),
  status                    text not null default 'active' check (status in ('active', 'disabled')),
  session_version           integer not null default 1, -- bump on passcode reset / disable
  last_login_at             timestamptz,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now()
);
create index companies_status_idx on companies (status);

-- ── company_settings: each company's Zoho + WhatsApp connection ───────────
-- *_enc columns hold AES-256-GCM ciphertext "iv:ciphertext:tag" (base64). Never plain secrets.
create table company_settings (
  company_id              uuid primary key references companies (id) on delete cascade,

  -- Zoho Books
  zoho_dc                 text check (zoho_dc in ('com', 'in', 'eu', 'com.au', 'jp', 'ca', 'sa', 'uk')),
  zoho_client_id          text,
  zoho_client_secret_enc  text,
  zoho_refresh_token_enc  text,
  zoho_org_id             text,
  zoho_connected_at       timestamptz,
  zoho_last_synced_at     timestamptz,

  -- WhatsApp Cloud API
  wa_phone_number_id      text,
  wa_business_account_id  text,
  wa_access_token_enc     text,
  wa_app_secret_enc       text,
  wa_verify_token         text,
  wa_template_name        text,
  wa_template_lang        text not null default 'en',
  wa_connected_at         timestamptz,

  -- Display
  currency                text not null default 'LKR' check (currency ~ '^[A-Z]{3}$'),
  logo_url                text,
  default_message         text check (length(default_message) <= 1000),

  updated_at              timestamptz not null default now()
);
-- The shared webhook finds the company by the phone_number_id in Meta's payload.
create unique index company_settings_wa_phone_number_id_key
  on company_settings (wa_phone_number_id) where wa_phone_number_id is not null;

-- ── invoices: local copy of Zoho invoices + WhatsApp send status ──────────
create table invoices (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references companies (id) on delete cascade,
  zoho_invoice_id    text not null,
  invoice_number     text not null,
  customer_name      text not null,
  customer_phone     text,                          -- E.164, null when Zoho has no mobile number
  total              numeric(14, 2) not null default 0,
  balance            numeric(14, 2) not null default 0,
  currency           text not null default 'LKR',
  invoice_date       date,
  due_date           date,
  zoho_status        text,
  send_status        text not null default 'unsent'
                     check (send_status in ('unsent', 'queued', 'sent', 'delivered', 'read', 'failed')),
  last_wa_message_id text,
  last_error         text,
  sent_at            timestamptz,
  synced_at          timestamptz not null default now(),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (company_id, zoho_invoice_id)
);
create index invoices_company_send_status_idx on invoices (company_id, send_status);
create index invoices_company_due_date_idx    on invoices (company_id, due_date);
create index invoices_last_wa_message_id_idx  on invoices (last_wa_message_id) where last_wa_message_id is not null;

-- ── message_events: WhatsApp status history (sent → delivered → read / failed) ──
create table message_events (
  id             bigint generated always as identity primary key,
  company_id     uuid not null references companies (id) on delete cascade,
  invoice_id     uuid references invoices (id) on delete set null,
  wa_message_id  text not null,
  status         text not null check (status in ('queued', 'sent', 'delivered', 'read', 'failed')),
  error_code     text,
  error_text     text,
  payload        jsonb,
  created_at     timestamptz not null default now(),
  unique (wa_message_id, status)                    -- webhook retries are idempotent
);
create index message_events_company_created_idx on message_events (company_id, created_at desc);
create index message_events_invoice_idx         on message_events (invoice_id);

-- ── login_attempts: per-IP lockout against passcode guessing ──────────────
create table login_attempts (
  id          bigint generated always as identity primary key,
  ip          text not null,
  area        text not null check (area in ('admin', 'company')),
  success     boolean not null,
  company_id  uuid references companies (id) on delete set null,
  created_at  timestamptz not null default now()
);
create index login_attempts_ip_area_created_idx on login_attempts (ip, area, created_at desc);
create index login_attempts_failed_created_idx  on login_attempts (created_at) where not success;

-- ── updated_at triggers ────────────────────────────────────────────────────
create trigger admin_settings_updated_at   before update on admin_settings   for each row execute function set_updated_at();
create trigger companies_updated_at        before update on companies        for each row execute function set_updated_at();
create trigger company_settings_updated_at before update on company_settings for each row execute function set_updated_at();
create trigger invoices_updated_at         before update on invoices         for each row execute function set_updated_at();

-- ── lock everything down: RLS on, no policies, no API-role privileges ────
alter table admin_settings   enable row level security;
alter table companies        enable row level security;
alter table company_settings enable row level security;
alter table invoices         enable row level security;
alter table message_events   enable row level security;
alter table login_attempts   enable row level security;

revoke all on admin_settings, companies, company_settings, invoices, message_events, login_attempts
  from anon, authenticated;
revoke execute on function set_updated_at() from public, anon, authenticated;
