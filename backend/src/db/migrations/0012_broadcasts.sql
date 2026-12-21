-- Broadcasts: one message (text, plus up to 3 files) sent from the company's WhatsApp to many
-- numbers: Zoho Books customers and vendors, or numbers from an uploaded Excel/CSV file.
--
-- The same WhatsApp number sends invoices, so broadcasts are paced to lower the risk of a ban
-- (services/broadcast.ts): a random gap between messages, batches of ~30 with a break of ~1 hour,
-- a daily limit of their own, working hours only, invoices first, and a pause after repeated failures.

create table broadcasts (
  id                   uuid primary key default gen_random_uuid(),
  company_id           uuid not null references companies (id) on delete cascade,
  org_id               uuid not null references zoho_orgs (id) on delete cascade,
  source               text not null check (source in ('zoho', 'excel')),
  name                 text not null check (char_length(name) between 1 and 120),
  body                 text not null check (char_length(body) between 1 and 4096),
  -- sending → done; paused (by the company, or after repeated failures) → sending; cancelled.
  status               text not null default 'sending' check (status in ('sending', 'paused', 'done', 'cancelled')),
  -- Why the next message waits (for the UI): gap, batch_break, daily_limit, quiet_hours, invoices, wa_offline.
  wait_reason          text check (length(wait_reason) <= 40),
  next_at              timestamptz,
  pause_reason         text check (length(pause_reason) <= 500),
  consecutive_failures smallint not null default 0,
  -- How many files (send_files with batch_id = this id) go with each message.
  files                smallint not null default 0 check (files between 0 and 3),
  created_at           timestamptz not null default now(),
  finished_at          timestamptz,
  updated_at           timestamptz not null default now()
);
create index broadcasts_company_idx on broadcasts (company_id, created_at desc);
create index broadcasts_org_idx on broadcasts (org_id, created_at desc);
create index broadcasts_active_idx on broadcasts (company_id, created_at) where status in ('sending', 'paused');
create trigger broadcasts_updated_at before update on broadcasts for each row execute function set_updated_at();

create table broadcast_recipients (
  id               uuid primary key default gen_random_uuid(),
  broadcast_id     uuid not null references broadcasts (id) on delete cascade,
  company_id       uuid not null references companies (id) on delete cascade,
  -- Send order (the order the numbers were chosen in).
  position         integer not null,
  phone_e164       text not null check (phone_e164 ~ '^\+[1-9]\d{6,14}$'),
  name             text check (length(name) <= 200),
  zoho_contact_id  text check (length(zoho_contact_id) <= 40),
  status           text not null default 'pending'
                   check (status in ('pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped')),
  skip_reason      text check (skip_reason in ('not_on_whatsapp', 'opted_out', 'cancelled')),
  wa_message_id    text check (length(wa_message_id) <= 128),
  error            text check (length(error) <= 500),
  sent_at          timestamptz,
  updated_at       timestamptz not null default now(),
  unique (broadcast_id, phone_e164)
);
create index broadcast_recipients_next_idx on broadcast_recipients (broadcast_id, position) where status = 'pending';
create index broadcast_recipients_sent_idx on broadcast_recipients (company_id, sent_at) where sent_at is not null;
create unique index broadcast_recipients_message_idx on broadcast_recipients (company_id, wa_message_id) where wa_message_id is not null;
create trigger broadcast_recipients_updated_at before update on broadcast_recipients for each row execute function set_updated_at();

-- The company's place in the current batch of broadcast messages (one WhatsApp number per company).
create table broadcast_pacing (
  company_id    uuid primary key references companies (id) on delete cascade,
  batch_count   smallint not null default 0,
  -- This batch's size: random within the configured range, so batches don't look machine-made.
  batch_target  smallint not null,
  -- End of the break after a full batch.
  resume_at     timestamptz,
  last_sent_at  timestamptz,
  -- Earliest time for the next message: the last one plus a random gap, chosen when it was sent.
  next_send_at  timestamptz
);

-- Whether a number uses WhatsApp, so the same number isn't looked up again and again.
create table wa_number_checks (
  company_id   uuid not null references companies (id) on delete cascade,
  phone_e164   text not null check (phone_e164 ~ '^\+[1-9]\d{6,14}$'),
  on_whatsapp  boolean not null,
  checked_at   timestamptz not null default now(),
  primary key (company_id, phone_e164)
);

-- Numbers that replied STOP: no broadcast goes to them again.
create table wa_opt_outs (
  company_id  uuid not null references companies (id) on delete cascade,
  phone_e164  text not null check (phone_e164 ~ '^\+[1-9]\d{6,14}$'),
  created_at  timestamptz not null default now(),
  primary key (company_id, phone_e164)
);

alter table broadcasts enable row level security;
alter table broadcast_recipients enable row level security;
alter table broadcast_pacing enable row level security;
alter table wa_number_checks enable row level security;
alter table wa_opt_outs enable row level security;
revoke all on broadcasts from anon, authenticated;
revoke all on broadcast_recipients from anon, authenticated;
revoke all on broadcast_pacing from anon, authenticated;
revoke all on wa_number_checks from anon, authenticated;
revoke all on wa_opt_outs from anon, authenticated;
