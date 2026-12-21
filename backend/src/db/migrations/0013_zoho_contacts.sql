-- Zoho Books customers and vendors, for broadcasts. Synced only for organizations that use
-- broadcasts (contacts_enabled, turned on from the Broadcast page): each sync then asks Zoho for
-- the contacts changed since the last one (two requests when nothing changed), and once a day for
-- all of them, which also finds contacts deleted in Zoho.

create table zoho_contacts (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references zoho_orgs (id) on delete cascade,
  company_id          uuid not null references companies (id) on delete cascade,
  zoho_contact_id     text not null check (length(zoho_contact_id) <= 40),
  contact_type        text not null check (contact_type in ('customer', 'vendor')),
  name                text not null check (char_length(name) between 1 and 200),
  company_name        text check (length(company_name) <= 200),
  phone_raw           text check (length(phone_raw) <= 60),
  phone_e164          text check (phone_e164 ~ '^\+[1-9]\d{6,14}$'),
  phone_status        text not null check (phone_status in ('ok', 'missing', 'invalid')),
  -- Inactive in Zoho: kept, but not offered for broadcasts.
  active              boolean not null default true,
  zoho_last_modified  timestamptz,
  synced_at           timestamptz not null default now(),
  -- Deleted in Zoho (not returned by a full sync).
  removed_at          timestamptz,
  unique (org_id, zoho_contact_id)
);
create index zoho_contacts_list_idx on zoho_contacts (org_id, contact_type, name) where removed_at is null;
create index zoho_contacts_phone_idx on zoho_contacts (org_id, phone_e164) where phone_e164 is not null;

alter table zoho_orgs add column contacts_enabled        boolean not null default false;
alter table zoho_orgs add column contacts_synced_at      timestamptz;
alter table zoho_orgs add column contacts_full_synced_at timestamptz;

alter table zoho_contacts enable row level security;
revoke all on zoho_contacts from anon, authenticated;
