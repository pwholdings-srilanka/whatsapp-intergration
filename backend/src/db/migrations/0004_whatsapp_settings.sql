-- Phase 5b: WhatsApp connection details entered by the company, plus invoice-sync preferences.

-- Per-company webhook URL key (/api/whatsapp/webhook/<key>): random, URL-safe, unique.
alter table company_settings add column wa_webhook_key text check (wa_webhook_key ~ '^[A-Za-z0-9_-]{43}$');
create unique index company_settings_wa_webhook_key_key on company_settings (wa_webhook_key) where wa_webhook_key is not null;

-- The verify token is stored encrypted like the other WhatsApp values (the old plain column was never used).
alter table company_settings drop column wa_verify_token;
alter table company_settings add column wa_verify_token_enc text;

-- What Meta reports for the number (filled by "Test connection").
alter table company_settings add column wa_display_number text check (length(wa_display_number) <= 40);
alter table company_settings add column wa_verified_name  text check (length(wa_verified_name) <= 200);
alter table company_settings add column wa_quality_rating text check (wa_quality_rating in ('GREEN', 'YELLOW', 'RED', 'UNKNOWN'));

-- Last WhatsApp problem (expired token etc.), shown as "WhatsApp needs attention".
alter table company_settings add column wa_last_error    text check (length(wa_last_error) <= 500);
alter table company_settings add column wa_last_error_at timestamptz;

-- Invoice sync preferences (zoho_last_synced_at is the "last synced" time).
alter table company_settings add column sync_auto       boolean not null default true;
alter table company_settings add column sync_statuses   text[]  not null default '{sent,overdue,partially_paid,unpaid}'
  check (sync_statuses <@ array['sent', 'overdue', 'partially_paid', 'unpaid', 'paid', 'draft']::text[] and cardinality(sync_statuses) > 0);
alter table company_settings add column default_country text    not null default 'LK' check (default_country ~ '^[A-Z]{2}$');
alter table company_settings add column last_sync_error text    check (length(last_sync_error) <= 500);
