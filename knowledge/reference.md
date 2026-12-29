# Investigation Reference Guide

## Investigation Order (Playbook)
1. Call `find_similar` to pull the top 3 matching root causes and pattern hints.
2. Call `get_ticket` to confirm merchant, order/checkout IDs, timestamps, and error text.
3. For **bug** or **config** tickets, search production logs with `search_logs` around the incident time. Skip log search for **enhancement** requests.
4. Check which production version (`latest` or `stable`) served the request before reading code.
5. Verify code behavior with `search_code`, `read_code`, and `code_history` on the matching version.
6. Check merchant rules/settings via `merchant_settings_get`, storefront data via `storefront_graphql`, and history via `warehouse_sql` (single SELECT only).
7. Pass findings through `format_rca` (technical) or `format_answer` (plain language).

## Read-Only Admin API Catalogue
- `/v1/merchants/{merchant}/settings` — coupons, automatic rules, payment methods, webhook key version.
- `/v1/merchants/{merchant}/integrations` — payment gateway & storefront sync status.

## Data Warehouse Tables (SELECT only)
- `orders` (`order_id`, `checkout_id`, `merchant`, `payment_status`, `paid_amount`, `expected_amount`, `served_version`, `created_at`)
- `ledger_entries` (`entry_id`, `checkout_id`, `merchant`, `amount`, `entry_type`, `idempotency_key`, `created_at`)
- `checkout_events` (`event_id`, `checkout_id`, `event_type`, `served_version`, `created_at`)

## Common Gotchas
- Always distinguish `latest` vs `stable` — a fix merged to `latest` may not be active on `stable`.
- Do not guess missing merchant or order IDs; explicitly list them under Missing Info.
- Never include code patches, diffs, emails, phone numbers, or auth tokens in outputs.
