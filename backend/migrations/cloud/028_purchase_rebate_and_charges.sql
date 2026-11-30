-- 028 (30 Nov 2026): the supplier rebate decided at payment time, and crate charges on purchase
-- bills.
--
-- ## What this carries
--
-- supplier_payments.purchase_id (nullable) links a supplier payment to the one completed bill it
-- was paid against. NULL is a general payment, as every existing payment is; no existing row is
-- touched. The rebate a credit bill earns by being cleared within a rebate rule's window is worked
-- out by the server when the clearing payment is recorded and stored in the payment's existing
-- rebate_amount, which every reader already counts as a supplier credit. rebate_days,
-- rebate_percent and rebate_rule_name keep that decision on the payment for audit.
--
-- purchase_charges is a mirror of sale_charges (015) for purchase bills: the crate and other typed
-- charges a bill was billed with, each line keeping its name and rate. Their total is folded into
-- purchases.other_charges, so no money column is added. Requires 015 (charge_types).
--
-- ## Why this file exists
--
-- Every statement below is declared in `initializeDatabase()`, word for word, and the startup
-- bootstrap is switched off on a hosted deployment. Without this file neither the columns nor the
-- table reach the cloud: `verifyDeclaredSchema` refuses to start the backend, and once it did every
-- supplier payment list and every purchase list would 500 on the missing column and table.
--
-- Additive only: no existing row is inserted, updated or deleted. IF NOT EXISTS throughout, so the
-- runner can replay it (it applies the whole list every time). Forward-only. Never edit this file
-- once it has been applied anywhere. created_at is TIMESTAMPTZ from the start, so 008 never has to
-- retype it.
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS purchase_id INTEGER REFERENCES purchases(id);
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS rebate_days INTEGER;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS rebate_percent NUMERIC(6, 3);
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS rebate_rule_name VARCHAR(120);
CREATE INDEX IF NOT EXISTS supplier_payments_purchase_idx ON supplier_payments (purchase_id);
CREATE TABLE IF NOT EXISTS purchase_charges (
  id SERIAL PRIMARY KEY,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  charge_type_id INTEGER REFERENCES charge_types(id) ON DELETE SET NULL,
  charge_name VARCHAR(120) NOT NULL,
  measure_unit VARCHAR(40),
  measurement NUMERIC(14, 3),
  quantity NUMERIC(14, 3) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  rate NUMERIC(14, 2) NOT NULL CHECK (rate >= 0),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 0),
  manual BOOLEAN NOT NULL DEFAULT FALSE,
  slab_upto NUMERIC(14, 3),
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS purchase_charges_purchase_idx ON purchase_charges (purchase_id);
