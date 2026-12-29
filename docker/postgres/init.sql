-- Local production-like schema for live testing auto-rca's PostgresWarehouseAdapter

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL,
  merchant TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  paid_amount NUMERIC(12, 2) NOT NULL,
  expected_amount NUMERIC(12, 2) NOT NULL,
  served_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_checkout_id ON orders (checkout_id);
CREATE INDEX IF NOT EXISTS idx_orders_merchant_created_at ON orders (merchant, created_at);

CREATE TABLE IF NOT EXISTS ledger_entries (
  entry_id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL,
  merchant TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  entry_type TEXT NOT NULL,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_checkout_id ON ledger_entries (checkout_id);
CREATE INDEX IF NOT EXISTS idx_ledger_merchant_created_at ON ledger_entries (merchant, created_at);

CREATE TABLE IF NOT EXISTS checkout_events (
  event_id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  served_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_checkout_id ON checkout_events (checkout_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  subscription_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  merchant TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subs_merchant_created_at ON subscriptions (merchant, created_at);

-- Restricted table that auto_rca_ro MUST NOT be able to read
CREATE TABLE IF NOT EXISTS api_keys (
  key_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  owner_email TEXT NOT NULL
);

-- Seed data matching demo incidents
INSERT INTO orders (order_id, checkout_id, merchant, payment_status, paid_amount, expected_amount, served_version, created_at)
VALUES
  ('ORD-9001', 'chk_9001', 'Northwind Retail', 'REFUNDED', 1900.00, 2000.00, 'stable', '2026-12-22T10:15:00Z'),
  ('ORD-9002', 'chk_9002', 'Cedar Home', 'PAID', 1499.00, 1499.00, 'latest', '2026-12-22T11:30:00Z')
ON CONFLICT (order_id) DO NOTHING;

INSERT INTO ledger_entries (entry_id, checkout_id, merchant, amount, entry_type, idempotency_key, created_at)
VALUES
  ('led_1', 'chk_7002', 'Harbor Outfitters', 1200.00, 'DEBIT', NULL, '2026-12-22T09:14:01Z'),
  ('led_2', 'chk_7002', 'Harbor Outfitters', 1200.00, 'DEBIT', NULL, '2026-12-22T09:14:02Z')
ON CONFLICT (entry_id) DO NOTHING;

INSERT INTO checkout_events (event_id, checkout_id, event_type, served_version, created_at)
VALUES
  ('evt_1', 'chk_9001', 'ADDRESS_UPDATED', 'stable', '2026-12-22T10:14:40Z'),
  ('evt_2', 'chk_9001', 'PAYMENT_CAPTURED', 'stable', '2026-12-22T10:15:01Z'),
  ('evt_3', 'chk_9001', 'ORDER_DELTA_ERROR', 'stable', '2026-12-22T10:15:02Z')
ON CONFLICT (event_id) DO NOTHING;

INSERT INTO subscriptions (subscription_id, item_id, merchant, status, created_at)
VALUES
  ('sub_1', 'item_coffee_500g', 'Solis Coffee', 'ACTIVE', '2026-12-20T08:00:00Z'),
  ('sub_2', 'item_whey_1kg', 'Northwind Retail', 'ACTIVE', '2026-12-18T09:00:00Z')
ON CONFLICT (subscription_id) DO NOTHING;

INSERT INTO api_keys (key_id, key_hash, owner_email)
VALUES ('k1', 'deadbeef', 'admin@acme.com')
ON CONFLICT (key_id) DO NOTHING;

-- Dedicated least-privilege read-only role
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'auto_rca_ro') THEN
    CREATE ROLE auto_rca_ro WITH LOGIN PASSWORD 'auto_rca_ro_local';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE app_prod TO auto_rca_ro;
GRANT USAGE ON SCHEMA public TO auto_rca_ro;
GRANT SELECT ON orders, ledger_entries, checkout_events, subscriptions TO auto_rca_ro;
ALTER ROLE auto_rca_ro SET default_transaction_read_only = on;
ALTER ROLE auto_rca_ro SET statement_timeout = '5s';
ALTER ROLE auto_rca_ro SET lock_timeout = '1s';
ALTER ROLE auto_rca_ro SET idle_in_transaction_session_timeout = '10s';
