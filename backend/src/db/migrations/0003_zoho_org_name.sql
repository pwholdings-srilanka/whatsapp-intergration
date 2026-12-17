-- Name of the selected Zoho Books organization, so the admin and company UIs can show
-- "Connected to <org>" without calling Zoho on every page view.
alter table company_settings add column zoho_org_name text check (length(zoho_org_name) <= 200);
