Sample list items for each Zoho Books module, shaped like the examples in the Zoho Books API v3
docs (field names and types). The values are made up. Replace them with recorded answers from a
real organization (values anonymised) once it has reconnected with the document scopes.

Checked against a real organization on 2026-12-16 (field names and statuses only): list keys match;
customer payment list items do carry `customer_id`, `customer_name` and `last_modified_time`;
estimates, sales orders and purchase orders can also be `pending_approval` or `approved`; vendor
payments are `paid` or `void`; `accept=pdf` works for all five modules, vendor payments included.

`vendorpayment-record.json` (GET /vendorpayments/{id}, used for the Payment Voucher) is made up in the
same way. Not yet checked on a real organization: where the cheque number sits. The voucher reads
`check_details.check_number`, then `cheque_number`, then `check_number`.
