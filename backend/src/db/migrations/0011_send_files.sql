-- Extra files sent with a message: a PDF or an image (JPEG/PNG) from the user's computer, sent
-- after the document's own PDF. Kept only until the send that uses them is done (or undone),
-- then deleted; an upload that is never used is deleted after 24 hours.
--
-- The browser uploads a file in parts of up to 3 MB (hosting in front of the API caps request
-- bodies at ~4.5 MB). Each part is stored encrypted (AES-256-GCM, iv | ciphertext | tag).

create table send_files (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references companies (id) on delete cascade,
  org_id      uuid not null references zoho_orgs (id) on delete cascade,
  -- Shown in WhatsApp (documents) and the send window; cleaned of paths and control characters.
  name        text not null check (char_length(name) between 1 and 120),
  kind        text not null check (kind in ('pdf', 'jpeg', 'png')),
  size        integer not null check (size between 1 and 10485760),
  received    integer not null default 0 check (received >= 0 and received <= size),
  -- Set when a send uses the file: the file then belongs to that batch of messages.
  batch_id    uuid,
  created_at  timestamptz not null default now()
);
create index send_files_company_idx on send_files (company_id, created_at);
create index send_files_org_idx on send_files (org_id);
create index send_files_batch_idx on send_files (batch_id) where batch_id is not null;

create table send_file_parts (
  file_id  uuid not null references send_files (id) on delete cascade,
  idx      smallint not null check (idx between 0 and 9),
  data     bytea not null,
  primary key (file_id, idx)
);

alter table send_files enable row level security;
alter table send_file_parts enable row level security;
revoke all on send_files from anon, authenticated;
revoke all on send_file_parts from anon, authenticated;
