-- 047: the shop's own equipment, and what it loses in value each month.
--
-- A juicer, a chiller, a weighing scale and the shop fittings are not stock and not an expense.
-- Before this, buying one of them left the books with no honest place to put it: entered as an
-- expense it wiped out a month's profit for a thing the shop still owns, and entered nowhere it
-- made the balance sheet smaller than the shop.
--
-- Three accounts and two tables:
--
--   1600 FIXED_ASSETS               what the equipment cost
--   1650 ACCUMULATED_DEPRECIATION   what has been written off it so far (a negative asset)
--   6800 DEPRECIATION_EXPENSE       this month's share of that
--   4500 ASSET_SALE_GAIN            sold for more than its book value
--   6900 ASSET_SALE_LOSS            sold for less
--
--   fixed_assets            one row per thing the shop owns
--   depreciation_charges    one row per asset per month, so a month is never charged twice
--
-- `journal_entry_lines` carries no asset column -- it never has -- so what has been written off ONE
-- asset is read from `depreciation_charges`, never from the control account, which holds every
-- asset's together. The two must agree, and a test checks that they do.

INSERT INTO ledger_accounts (account_code, system_key, account_name, group_code, system_locked) VALUES
  ('1600', 'FIXED_ASSETS', 'Equipment and Fittings', 'ASSETS', TRUE),
  ('1650', 'ACCUMULATED_DEPRECIATION', 'Less: Written Off So Far', 'ASSETS', TRUE),
  ('6800', 'DEPRECIATION_EXPENSE', 'Equipment Written Off This Year', 'OPERATING_EXPENSES', TRUE),
  ('4500', 'ASSET_SALE_GAIN', 'Gain on Selling Equipment', 'INCOME', TRUE),
  ('6900', 'ASSET_SALE_LOSS', 'Loss on Selling Equipment', 'OPERATING_EXPENSES', TRUE)
ON CONFLICT (system_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS fixed_assets (
  id SERIAL PRIMARY KEY,
  asset_name VARCHAR(160) NOT NULL,
  asset_category VARCHAR(60),
  purchase_date DATE NOT NULL,
  -- What it cost, landed: the price plus anything paid to get it working. Rupees, like every other
  -- operational table, and the ledger converts to paise at its own boundary.
  cost_amount NUMERIC(14, 2) NOT NULL CHECK (cost_amount > 0),
  -- What it will still be worth when the shop is done with it. Nothing is written off below this.
  salvage_value NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (salvage_value >= 0),
  useful_life_months INTEGER NOT NULL CHECK (useful_life_months > 0),
  -- Straight line only, for now, and named so a second method can be added without a migration
  -- that has to guess what the old rows meant.
  depreciation_method VARCHAR(20) NOT NULL DEFAULT 'STRAIGHT_LINE'
    CHECK (depreciation_method IN ('STRAIGHT_LINE')),
  payment_mode VARCHAR(20),
  supplier_name VARCHAR(160),
  remarks TEXT,
  company_id INTEGER,
  branch_id INTEGER REFERENCES branches(id),
  operational_location_id INTEGER,
  asset_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
    CHECK (asset_status IN ('ACTIVE', 'DISPOSED', 'CANCELLED')),
  disposal_date DATE,
  disposal_amount NUMERIC(14, 2),
  disposal_note TEXT,
  disposed_by INTEGER REFERENCES users(id),
  cancelled_by INTEGER REFERENCES users(id),
  cancelled_at TIMESTAMP,
  cancellation_reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS fixed_assets_branch_status_idx
  ON fixed_assets ((COALESCE(branch_id, 0)), asset_status, purchase_date);

CREATE TABLE IF NOT EXISTS depreciation_charges (
  id SERIAL PRIMARY KEY,
  asset_id INTEGER NOT NULL REFERENCES fixed_assets(id),
  -- The month, as the ledger writes it: "2026-12". One charge per asset per month.
  period_code VARCHAR(10) NOT NULL,
  charge_date DATE NOT NULL,
  charge_amount NUMERIC(14, 2) NOT NULL CHECK (charge_amount > 0),
  journal_entry_id INTEGER REFERENCES journal_entries(id),
  company_id INTEGER,
  branch_id INTEGER REFERENCES branches(id),
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
-- The guard that makes a monthly run safe to press twice.
CREATE UNIQUE INDEX IF NOT EXISTS depreciation_charges_asset_period_idx
  ON depreciation_charges (asset_id, period_code);
CREATE INDEX IF NOT EXISTS depreciation_charges_period_idx
  ON depreciation_charges (period_code, id);
