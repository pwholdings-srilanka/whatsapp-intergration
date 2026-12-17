-- Phase 11: message templates per document type (invoices keep theirs as 'invoice').
-- A company keeps up to 20 templates per type; names are unique and one is the default per type.

alter table message_templates
  add column doc_type text not null default 'invoice'
    check (doc_type in ('invoice', 'estimate', 'salesorder', 'purchaseorder', 'customerpayment', 'vendorpayment'));

drop index message_templates_company_name_key;
drop index message_templates_one_default_key;
create unique index message_templates_company_type_name_key on message_templates (company_id, doc_type, lower(btrim(name)));
create unique index message_templates_one_default_per_type_key on message_templates (company_id, doc_type) where is_default;

