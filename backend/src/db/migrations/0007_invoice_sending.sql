-- Phase 7: sending invoices on WhatsApp (linked device), with Undo, pacing and delivery receipts.

-- ── invoices: the send in progress ──────────────────────────────────────────
-- send_batch_id: the "Send" click that queued it (Undo puts the whole batch back).
-- send_prev_status: the status before queueing, restored by Undo.
-- send_at: when the send is planned (sends are spaced out per company).
alter table invoices add column send_batch_id    uuid;
alter table invoices add column send_prev_status text
  check (send_prev_status in ('unsent', 'sent', 'delivered', 'read', 'failed'));
alter table invoices add column send_at          timestamptz;
alter table invoices add column send_job_id      text check (length(send_job_id) <= 64);
alter table invoices add column send_attempts    integer not null default 0 check (send_attempts >= 0);
alter table invoices add column last_error_at    timestamptz;
alter table invoices add constraint invoices_last_error_len check (length(last_error) <= 500);

create index invoices_company_batch_idx  on invoices (company_id, send_batch_id) where send_batch_id is not null;
create index invoices_company_wa_msg_idx on invoices (company_id, last_wa_message_id) where last_wa_message_id is not null;
-- "Changes since" polling.
create index invoices_company_updated_idx on invoices (company_id, updated_at);

-- ── message_events: delivery history from WhatsApp receipts ──────────────────
-- The unique (wa_message_id, status) index keeps repeated receipts idempotent.
-- Failures before WhatsApp accepted a message have no message id: they get a synthetic one
-- ("failed:<invoice id>:<attempt>") so the history still shows them.
create index message_events_company_status_idx on message_events (company_id, status, created_at desc);
