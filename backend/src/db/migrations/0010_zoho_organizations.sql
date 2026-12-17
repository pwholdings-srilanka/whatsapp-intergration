-- Several Zoho Books organizations per company.
--
-- The admin adds each organization with its own API details (data center, Client ID, Client
-- Secret, Organization ID); the company connects each one from its portal. The company keeps one
-- passcode and one WhatsApp account, used for every organization.
--
-- Moves every Zoho value (connection, sync state, document settings, PDF template, sync choices)
-- from company_settings to a new zoho_orgs table, and ties the Zoho data (invoices, documents,
-- contacts, message templates, message history) to an organization. Existing data becomes the
-- company's first organization: nothing has to be connected again.
-- company_settings keeps the company-wide values: WhatsApp, default country, currency.

-- ── zoho_orgs: one row per Zoho Books organization of a company ──────────────
-- *_enc columns hold AES-256-GCM ciphertext "iv:ciphertext:tag" (base64). Never plain secrets.
-- Column names match the old company_settings columns.
create table zoho_orgs (
  id                      uuid primary key default gen_random_uuid(),
  company_id              uuid not null references companies (id) on delete cascade,

  -- API details from the admin
  zoho_dc                 text check (zoho_dc in ('com', 'in', 'eu', 'com.au', 'jp', 'ca', 'sa', 'uk')),
  zoho_client_id          text check (length(zoho_client_id) <= 200),
  zoho_client_secret_enc  text,
  zoho_org_id             text check (zoho_org_id ~ '^\d{1,30}$'),

  -- the company's connection
  zoho_refresh_token_enc  text,
  zoho_org_name           text check (length(zoho_org_name) <= 200),
  zoho_connected_at       timestamptz,
  zoho_needs_reconnect    boolean not null default false,
  zoho_scopes             text[],

  -- PDF template (invoices) and the other document types' settings
  zoho_template_id        text check (zoho_template_id ~ '^\d{1,30}$'),
  zoho_template_name      text check (length(zoho_template_name) <= 200),
  doc_settings            jsonb not null default '{}'::jsonb check (jsonb_typeof(doc_settings) = 'object'),

  -- invoice sync choices and state
  sync_auto               boolean not null default true,
  sync_statuses           text[]  not null default '{sent,overdue,partially_paid,unpaid}',
  sync_state              text not null default 'idle' check (sync_state in ('idle', 'queued', 'running')),
  sync_job_id             text check (length(sync_job_id) <= 64),
  sync_started_at         timestamptz,
  sync_finished_at        timestamptz,
  sync_counts             jsonb,
  zoho_last_synced_at     timestamptz,
  zoho_full_synced_at     timestamptz,
  last_sync_error         text,

  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
create index zoho_orgs_company_idx on zoho_orgs (company_id, created_at);
-- The same Zoho organization can't be added twice to one company.
create unique index zoho_orgs_company_org_key on zoho_orgs (company_id, zoho_org_id) where zoho_org_id is not null;
create trigger zoho_orgs_updated_at before update on zoho_orgs for each row execute function set_updated_at();
alter table zoho_orgs enable row level security;
revoke all on zoho_orgs from anon, authenticated;

-- ── existing data → each company's first organization ───────────────────────
-- Every company with Zoho details or any Zoho data gets one (details may be empty: the admin
-- fills them in later).
insert into zoho_orgs (company_id, zoho_dc, zoho_client_id, zoho_client_secret_enc, zoho_org_id,
                       zoho_refresh_token_enc, zoho_org_name, zoho_connected_at, zoho_needs_reconnect, zoho_scopes,
                       zoho_template_id, zoho_template_name, doc_settings, sync_auto, sync_statuses, sync_state,
                       sync_job_id, sync_started_at, sync_finished_at, sync_counts, zoho_last_synced_at,
                       zoho_full_synced_at, last_sync_error)
select s.company_id, s.zoho_dc, s.zoho_client_id, s.zoho_client_secret_enc,
       case when s.zoho_org_id ~ '^\d{1,30}$' then s.zoho_org_id end,
       s.zoho_refresh_token_enc, s.zoho_org_name, s.zoho_connected_at, s.zoho_needs_reconnect, s.zoho_scopes,
       s.zoho_template_id, s.zoho_template_name, s.doc_settings, s.sync_auto, s.sync_statuses,
       -- a run in progress is lost with the old job: start idle
       'idle', null, s.sync_started_at, s.sync_finished_at, s.sync_counts, s.zoho_last_synced_at,
       s.zoho_full_synced_at, s.last_sync_error
  from company_settings s
 where s.zoho_dc is not null or s.zoho_client_id is not null or s.zoho_org_id is not null
    or exists (select 1 from invoices i where i.company_id = s.company_id)
    or exists (select 1 from documents d where d.company_id = s.company_id)
    or exists (select 1 from contacts_cache c where c.company_id = s.company_id)
    or exists (select 1 from message_templates t where t.company_id = s.company_id);

-- ── the Zoho data belongs to an organization ─────────────────────────────────
alter table invoices          add column org_id uuid references zoho_orgs (id) on delete cascade;
alter table documents         add column org_id uuid references zoho_orgs (id) on delete cascade;
alter table contacts_cache    add column org_id uuid references zoho_orgs (id) on delete cascade;
alter table message_templates add column org_id uuid references zoho_orgs (id) on delete cascade;
-- History: the organization of the invoice or document it is about.
alter table message_events    add column org_id uuid references zoho_orgs (id) on delete cascade;

update invoices x          set org_id = o.id from zoho_orgs o where o.company_id = x.company_id;
update documents x         set org_id = o.id from zoho_orgs o where o.company_id = x.company_id;
update contacts_cache x    set org_id = o.id from zoho_orgs o where o.company_id = x.company_id;
update message_templates x set org_id = o.id from zoho_orgs o where o.company_id = x.company_id;
update message_events x    set org_id = o.id from zoho_orgs o where o.company_id = x.company_id;

alter table invoices          alter column org_id set not null;
alter table documents         alter column org_id set not null;
alter table contacts_cache    alter column org_id set not null;
alter table message_templates alter column org_id set not null;

-- company_id always follows the organization (one place decides it; a row can't point at
-- another company's organization).
create or replace function set_company_from_org() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  select o.company_id into new.company_id from public.zoho_orgs o where o.id = new.org_id;
  if new.company_id is null then
    raise exception 'unknown organization' using errcode = '23503';
  end if;
  return new;
end;
$$;
create trigger invoices_company_from_org          before insert or update of org_id, company_id on invoices
  for each row execute function set_company_from_org();
create trigger documents_company_from_org         before insert or update of org_id, company_id on documents
  for each row execute function set_company_from_org();
create trigger contacts_cache_company_from_org    before insert or update of org_id, company_id on contacts_cache
  for each row execute function set_company_from_org();
create trigger message_templates_company_from_org before insert or update of org_id, company_id on message_templates
  for each row execute function set_company_from_org();

-- message_events: the organization comes from the invoice or document.
create or replace function set_event_org() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.org_id is null then
    if new.invoice_id is not null then
      select i.org_id into new.org_id from public.invoices i where i.id = new.invoice_id;
    elsif new.document_id is not null then
      select d.org_id into new.org_id from public.documents d where d.id = new.document_id;
    end if;
  end if;
  return new;
end;
$$;
create trigger message_events_org before insert on message_events for each row execute function set_event_org();
revoke execute on function set_company_from_org(), set_event_org() from public, anon, authenticated;

-- ── keys and indexes per organization ────────────────────────────────────────
alter table invoices drop constraint invoices_company_id_zoho_invoice_id_key;
alter table invoices add constraint invoices_org_zoho_invoice_key unique (org_id, zoho_invoice_id);
alter table documents drop constraint documents_company_id_doc_type_zoho_id_key;
alter table documents add constraint documents_org_type_zoho_key unique (org_id, doc_type, zoho_id);
alter table contacts_cache drop constraint contacts_cache_pkey;
alter table contacts_cache add primary key (org_id, zoho_customer_id);

drop index message_templates_company_type_name_key;
drop index message_templates_one_default_per_type_key;
create unique index message_templates_org_type_name_key on message_templates (org_id, doc_type, lower(btrim(name)));
create unique index message_templates_one_default_per_org_type_key on message_templates (org_id, doc_type) where is_default;

create index invoices_org_send_status_idx  on invoices (org_id, send_status);
create index invoices_org_due_date_idx     on invoices (org_id, due_date);
create index invoices_org_updated_idx      on invoices (org_id, updated_at);
create index invoices_org_zoho_customer_idx on invoices (org_id, zoho_customer_id);
create index documents_org_type_send_idx   on documents (org_id, doc_type, send_status);
create index documents_org_type_date_idx   on documents (org_id, doc_type, doc_date);
create index documents_org_updated_idx     on documents (org_id, updated_at);
create index documents_org_contact_idx     on documents (org_id, zoho_contact_id);
create index message_events_org_created_idx on message_events (org_id, created_at desc);

-- ── company_settings keeps only the company-wide values ──────────────────────
alter table company_settings
  drop column zoho_dc,
  drop column zoho_client_id,
  drop column zoho_client_secret_enc,
  drop column zoho_refresh_token_enc,
  drop column zoho_org_id,
  drop column zoho_org_name,
  drop column zoho_connected_at,
  drop column zoho_last_synced_at,
  drop column zoho_full_synced_at,
  drop column zoho_needs_reconnect,
  drop column zoho_scopes,
  drop column zoho_template_id,
  drop column zoho_template_name,
  drop column doc_settings,
  drop column sync_auto,
  drop column sync_statuses,
  drop column sync_state,
  drop column sync_job_id,
  drop column sync_started_at,
  drop column sync_finished_at,
  drop column sync_counts,
  drop column last_sync_error;
