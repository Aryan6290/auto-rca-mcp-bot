# Issue Pattern Router

| Symptom | Pattern | Likely Cause | First Check |
|---|---|---|---|
| Paid prepaid order not created and refunded | Order delta mismatch | RC-0001 prepaid discount marker lost | Search logs for ORDER DELTA DETECTED |
| Delayed webhook fails while sync payment succeeds | Cross-version deserialization | RC-0002 payment-mode version mismatch | Compare initial vs retry served_version |
| Coupon not applying on eligible cart | Rule priority conflict | RC-0003 coupon stacking conflict | Inspect merchant_settings_get automations |
| Store credit charged twice | Missing idempotency guard | RC-0004 duplicate debit on retry | Query ledger_entries for duplicate checkout_id |
| Orders stuck in pending after gateway charge | Webhook signature failure | RC-0005 expired webhook signing key | Search logs for HMAC_VERIFICATION_FAILED |
