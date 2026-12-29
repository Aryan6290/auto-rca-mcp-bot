# Root Cause Index

| ID | Title | Status | Seen | Last Seen | Services | Tickets |
|---|---|---|---|---|---|---|
| [RC-0001](./root-causes/RC-0001.md) | Prepaid discount marker dropped after address change causing AMOUNT_ERROR | fixed | 2 | 2026-12-10 | checkout-api | SUP-071, SUP-084 |
| [RC-0002](./root-causes/RC-0002.md) | Payment-mode version mismatch causes null CartAlteration on webhook retry | open | 1 | 2026-12-12 | checkout-api, order-worker | SUP-089 |
| [RC-0003](./root-causes/RC-0003.md) | Coupon stacking rule conflicts with automatic free-shipping rule | config | 3 | 2026-12-15 | checkout-api | SUP-076 |
| [RC-0004](./root-causes/RC-0004.md) | Duplicate store-credit debit on concurrent checkout retries | fixed | 2 | 2026-12-08 | order-worker | SUP-063, SUP-079 |
| [RC-0005](./root-causes/RC-0005.md) | Expired webhook signing key causes gateway status sync failures | config | 1 | 2026-11-29 | order-worker | SUP-055 |
| [RC-0006](./root-causes/RC-0006.md) | UPI Autopay pre-debit notification window missed before execution | fixed | 4 | 2026-12-18 | subscriptions-api | SUP-111, SUP-118 |
| [RC-0007](./root-causes/RC-0007.md) | Recurring debit attempted on customer-revoked UPI mandate | open | 2 | 2026-12-19 | subscriptions-api | SUP-121 |
| [RC-0008](./root-causes/RC-0008.md) | Gateway read timeout leaves billing cycle stuck in pending recon | fixed | 3 | 2026-12-20 | order-worker | SUP-124, SUP-129 |
| [RC-0009](./root-causes/RC-0009.md) | Partial refund rounding mismatch on split tax lines | fixed | 2 | 2026-12-17 | checkout-api | SUP-132 |
| [RC-0010](./root-causes/RC-0010.md) | Reverse proxy strips Idempotency-Key header on checkout retry | fixed | 2 | 2026-12-21 | checkout-api | SUP-136 |
| [RC-0011](./root-causes/RC-0011.md) | Stale catalog price cache served after flash-sale ends | open | 3 | 2026-12-21 | checkout-api | SUP-140 |
| [RC-0012](./root-causes/RC-0012.md) | Webhook retry burst exhausts PostgreSQL connection pool | fixed | 2 | 2026-12-19 | order-worker | SUP-142, SUP-143 |
| [RC-0013](./root-causes/RC-0013.md) | Split-COD payment tile incorrectly shown on subscription carts | config | 1 | 2026-12-16 | checkout-api | SUP-145 |
| [RC-0014](./root-causes/RC-0014.md) | Settlement CSV export fails on Unicode merchant names | fixed | 1 | 2026-12-14 | order-worker | SUP-147 |
| [RC-0015](./root-causes/RC-0015.md) | Gateway OAuth token refresh race causes intermittent 401 failures | fixed | 3 | 2026-12-22 | checkout-api | SUP-149, SUP-151 |
