-- Phase 6: Zoho invoice sync.
-- Adds the invoice fields the sync fills in, a contact phone cache, and per-company sync state.
-- Background jobs (pg-boss) keep their own tables in the "pgboss" schema, created by pg-boss itself.

-- ── invoices ─────────────────────────────────────────────────────────────────
alter table invoices add column zoho_customer_id   text check (length(zoho_customer_id) <= 40);
alter table invoices add column customer_phone_raw text check (length(customer_phone_raw) <= 60);
alter table invoices add column phone_status       text not null default 'missing'
  check (phone_status in ('ok', 'missing', 'invalid'));
alter table invoices add column zoho_last_modified timestamptz;
-- Set when Zoho voids or deletes the invoice: hidden from the unsent list, history kept.
alter table invoices add column removed_at         timestamptz;

-- "sending" = a WhatsApp send is in progress (Phase 7).
alter table invoices drop constraint invoices_send_status_check;
alter table invoices add constraint invoices_send_status_check
  check (send_status in ('unsent', 'queued', 'sending', 'sent', 'delivered', 'read', 'failed'));

create index invoices_company_zoho_customer_idx on invoices (company_id, zoho_customer_id);

-- ── contacts_cache: customer phone numbers, refetched only when the contact changes ──
create table contacts_cache (
  company_id         uuid not null references companies (id) on delete cascade,
  zoho_customer_id   text not null check (length(zoho_customer_id) <= 40),
  phone_raw          text check (length(phone_raw) <= 60),
  phone_e164         text check (phone_e164 ~ '^\+[1-9]\d{6,14}$'),
  zoho_last_modified timestamptz,
  fetched_at         timestamptz not null default now(),
  primary key (company_id, zoho_customer_id)
);
alter table contacts_cache enable row level security;
revoke all on contacts_cache from anon, authenticated;

-- ── company_settings: sync run state ────────────────────────────────────────
-- idle → queued → running → idle. A run that never finishes is treated as stale after 30 minutes.
alter table company_settings add column sync_state        text not null default 'idle'
  check (sync_state in ('idle', 'queued', 'running'));
alter table company_settings add column sync_job_id       text check (length(sync_job_id) <= 64);
alter table company_settings add column sync_started_at   timestamptz;
alter table company_settings add column sync_finished_at  timestamptz;
alter table company_settings add column sync_counts       jsonb;
-- Last full (non-incremental) sync; a full sync also finds invoices deleted in Zoho.
alter table company_settings add column zoho_full_synced_at timestamptz;
-- Zoho rejected the saved authorization: the company must connect again.
alter table company_settings add column zoho_needs_reconnect boolean not null default false;
