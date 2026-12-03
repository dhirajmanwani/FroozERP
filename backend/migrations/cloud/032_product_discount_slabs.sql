-- 032 (3 Dec 2026): product slabs -- money off a fruit by quantity on the bill line.
--
-- ## What this carries
--
-- product_discount_slabs: one row per quantity range of one product ("5 kg or more: 10% off",
-- "10 kg or more: ₹5 off per kg"). max_qty NULL is "and above". discount_type is PERCENTAGE or
-- PER_UNIT_AMOUNT; discount_value is above 0 and a percentage is at most 100. Active slabs of one
-- product never overlap: the save route refuses it (PRODUCT_SLAB_OVERLAP) under a table lock.
-- Rows go with their product (ON DELETE CASCADE); a bill never depends on the row.
--
-- sale_items.product_slab_id / product_slab_type / product_slab_value / product_slab_min_qty
-- (all nullable): the slab a line was priced by, as verified when it was billed. No foreign key,
-- on purpose: a slab may be edited or deleted later and the bill keeps its own copy. Every
-- existing row reads NULL: no line was priced by a slab before this.
--
-- ## Why this file exists
--
-- Everything below is declared in `initializeDatabase()`, and the startup bootstrap is switched
-- off on a hosted deployment. Without this file none of it reaches the cloud:
-- `verifyDeclaredSchema` refuses to start the backend, and once it did every bill would 500 on the
-- missing sale_items columns and `/settings` on the missing table.
--
-- Additive only: no existing row is inserted, updated or deleted. IF NOT EXISTS throughout, so the
-- runner can replay it (it applies the whole list every time). Forward-only. Never edit this file
-- once it has been applied anywhere. Needs only baseline tables (products, sale_items).
CREATE TABLE IF NOT EXISTS product_discount_slabs (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  min_qty NUMERIC(12, 3) NOT NULL CHECK (min_qty > 0),
  max_qty NUMERIC(12, 3) CHECK (max_qty IS NULL OR max_qty > min_qty),
  discount_type VARCHAR(20) NOT NULL CHECK (discount_type IN ('PERCENTAGE', 'PER_UNIT_AMOUNT')),
  discount_value NUMERIC(12, 2) NOT NULL CHECK (discount_value > 0 AND (discount_type <> 'PERCENTAGE' OR discount_value <= 100)),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by INTEGER,
  updated_by INTEGER,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS product_discount_slabs_product_idx ON product_discount_slabs (product_id);
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS product_slab_id INTEGER;
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS product_slab_type VARCHAR(20);
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS product_slab_value NUMERIC(12, 2);
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS product_slab_min_qty NUMERIC(12, 3);
