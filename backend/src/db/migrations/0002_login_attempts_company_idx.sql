-- Covering index for the login_attempts.company_id foreign key (Supabase advisor: unindexed_foreign_keys).
create index login_attempts_company_id_idx on login_attempts (company_id) where company_id is not null;
