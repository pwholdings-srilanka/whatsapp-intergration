-- Phase 5c: WhatsApp connects by QR code (a linked device on the company's own phone)
-- instead of the Cloud API, companies keep several editable message templates, and
-- choose which Zoho Books invoice template (PDF layout) is attached.

-- ── Cloud API columns are no longer used ──────────────────────────────────
-- (dropping a column also drops the unique indexes built on it)
alter table company_settings
  drop column wa_phone_number_id,
  drop column wa_business_account_id,
  drop column wa_access_token_enc,
  drop column wa_app_secret_enc,
  drop column wa_template_name,
  drop column wa_template_lang,
  drop column wa_webhook_key,
  drop column wa_verify_token_enc,
  drop column wa_verified_name,
  drop column wa_quality_rating,
  drop column default_message;           -- replaced by message_templates

-- Kept: wa_display_number (the linked number), wa_connected_at (when it was linked),
-- wa_last_error / wa_last_error_at (e.g. "logged out from the phone").
alter table company_settings add column wa_profile_name text check (length(wa_profile_name) <= 200);

-- Zoho Books invoice template used for the PDF (default; can be changed per send).
alter table company_settings add column zoho_template_id   text check (zoho_template_id ~ '^\d{1,30}$');
alter table company_settings add column zoho_template_name text check (length(zoho_template_name) <= 200);

-- ── wa_auth_keys: the linked-device session (Signal keys), encrypted ──────
-- One row per (type, id) record the WhatsApp library stores; 'creds'/'creds' holds the
-- account credentials. Every value is AES-256-GCM encrypted with ENCRYPTION_KEY.
create table wa_auth_keys (
  company_id  uuid not null references companies (id) on delete cascade,
  key_type    text not null check (length(key_type) between 1 and 40),
  key_id      text not null check (length(key_id) between 1 and 400),
  value_enc   text not null,
  updated_at  timestamptz not null default now(),
  primary key (company_id, key_type, key_id)
);

-- ── message_templates: the text sent with each invoice ────────────────────
create table message_templates (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies (id) on delete cascade,
  name        text not null check (length(btrim(name)) between 1 and 60),
  body        text not null check (length(btrim(body)) between 1 and 1000),
  is_default  boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index message_templates_company_name_key on message_templates (company_id, lower(btrim(name)));
create unique index message_templates_one_default_key  on message_templates (company_id) where is_default;

create trigger message_templates_updated_at before update on message_templates for each row execute function set_updated_at();

-- ── lock down like every other table ──────────────────────────────────────
alter table wa_auth_keys      enable row level security;
alter table message_templates enable row level security;
revoke all on wa_auth_keys, message_templates from anon, authenticated;
