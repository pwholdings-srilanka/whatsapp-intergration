-- Phase 10: more Zoho Books documents (quotations, sales orders, purchase orders,
-- payments received, payments made) synced into one table, sent like invoices.
-- Invoices keep their own table.

-- ── company_settings: granted Zoho scopes and per-type document settings ─────
-- zoho_scopes: the scopes the last successful Zoho connection asked for and Zoho granted
-- (null = connected before this change, so the new document scopes are missing).
alter table company_settings add column zoho_scopes text[];
-- doc_settings: one entry per document type, kept here instead of a separate table:
--   { "estimate": { "enabled": true, "statuses": ["sent","accepted"], "lastSyncedAt": "…",
--                   "lastFullSyncedAt": "…", "lastError": null, "needsReconnect": false }, … }
alter table company_settings add column doc_settings jsonb not null default '{}'::jsonb
  check (jsonb_typeof(doc_settings) = 'object');

-- ── documents: the light copy of each Zoho document (never line items or PDFs) ──
create table documents (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references companies (id) on delete cascade,
  doc_type            text not null
                      check (doc_type in ('estimate', 'salesorder', 'purchaseorder', 'customerpayment', 'vendorpayment')),
  zoho_id             text not null check (length(zoho_id) <= 40),
  doc_number          text not null check (length(doc_number) <= 100),
  reference_number    text check (length(reference_number) <= 200),
  party_type          text not null check (party_type in ('customer', 'vendor')),
  zoho_contact_id     text check (length(zoho_contact_id) <= 40),
  contact_name        text not null check (length(contact_name) <= 200),
  contact_phone_raw   text check (length(contact_phone_raw) <= 60),
  contact_phone       text check (contact_phone ~ '^\+[1-9]\d{6,14}$'),
  phone_status        text not null default 'missing' check (phone_status in ('ok', 'missing', 'invalid')),
  total               numeric(14, 2) not null default 0,
  currency            text not null default 'LKR' check (currency ~ '^[A-Z]{3}$'),
  doc_date            date,
  -- Quotation expiry_date, sales order shipment_date, purchase order delivery_date; null for payments.
  due_or_expiry_date  date,
  zoho_status         text check (length(zoho_status) <= 40),
  -- Payments: how it was paid (cash, bank transfer…), shown on the receipt.
  payment_mode        text check (length(payment_mode) <= 60),
  zoho_last_modified  timestamptz,
  -- WhatsApp sending: the same states and columns as invoices.
  send_status         text not null default 'unsent'
                      check (send_status in ('unsent', 'queued', 'sending', 'sent', 'delivered', 'read', 'failed')),
  send_prev_status    text check (send_prev_status in ('unsent', 'sent', 'delivered', 'read', 'failed')),
  send_batch_id       uuid,
  send_at             timestamptz,
  send_job_id         text check (length(send_job_id) <= 64),
  send_attempts       integer not null default 0 check (send_attempts >= 0),
  last_wa_message_id  text,
  last_error          text check (length(last_error) <= 500),
  last_error_at       timestamptz,
  sent_at             timestamptz,
  synced_at           timestamptz not null default now(),
  -- Deleted or voided in Zoho: hidden from lists, kept for its message history.
  removed_at          timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (company_id, doc_type, zoho_id)
);
create index documents_company_type_send_idx on documents (company_id, doc_type, send_status);
create index documents_company_type_date_idx on documents (company_id, doc_type, doc_date);
create index documents_company_contact_idx   on documents (company_id, zoho_contact_id);
create index documents_company_batch_idx     on documents (company_id, send_batch_id) where send_batch_id is not null;
create index documents_wa_msg_idx            on documents (company_id, last_wa_message_id) where last_wa_message_id is not null;
create index documents_company_updated_idx   on documents (company_id, updated_at);
create trigger documents_updated_at before update on documents for each row execute function set_updated_at();
alter table documents enable row level security;
revoke all on documents from anon, authenticated;

-- ── message_events: history for documents too (invoice rows keep invoice_id) ──
alter table message_events add column document_id uuid references documents (id) on delete set null;
create index message_events_document_idx on message_events (document_id) where document_id is not null;
