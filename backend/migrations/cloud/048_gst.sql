-- 048: GST, configurable, and shipped switched OFF.
--
-- READ THIS BEFORE SWITCHING IT ON.
--
-- The owner's specification says, in its own words: "Validate applicable GST rules with a qualified
-- Indian tax professional before production deployment." Nothing here is a substitute for that.
-- `accounting_settings.gst_enabled` has been FALSE since migration 040 and stays FALSE: while it is
-- FALSE not one figure in this shop's books changes, and the screen refuses to turn it on without
-- the owner saying in writing that a CA has seen the rates.
--
-- Two choices a CA has to confirm, written here so nobody has to guess what was assumed:
--
--   1. **Prices are treated as GST-INCLUSIVE.** A fruit shop's board says 80 a kilo and the customer
--      pays 80. So the tax is worked BACK out of the bill: taxable value = total / (1 + rate), and
--      the bill's total never changes. If this shop bills tax on top of its prices instead, this
--      assumption is wrong and every figure that follows is wrong with it.
--   2. **Intra-state unless the bill says otherwise**, which for a single-shop retailer it never
--      does: CGST and SGST at half the rate each. IGST is carried for completeness and is used only
--      when a sale is marked inter-state.
--
-- Also worth a CA's attention: most fresh fruit and vegetables are NIL-rated in India, so a shop
-- whose whole shelf is fresh produce may correctly have nothing to pay. A rate of 0 is a real
-- answer here and is stored as one -- never as "no rate set", which is a different thing.
--
-- Six accounts: what is owed on sales, and what was paid on purchases and can be set against it.

INSERT INTO ledger_accounts (account_code, system_key, account_name, group_code, system_locked) VALUES
  ('2500', 'CGST_PAYABLE', 'CGST Payable', 'LIABILITIES', TRUE),
  ('2510', 'SGST_PAYABLE', 'SGST Payable', 'LIABILITIES', TRUE),
  ('2520', 'IGST_PAYABLE', 'IGST Payable', 'LIABILITIES', TRUE),
  ('1700', 'CGST_INPUT', 'CGST Paid on Purchases', 'ASSETS', TRUE),
  ('1710', 'SGST_INPUT', 'SGST Paid on Purchases', 'ASSETS', TRUE),
  ('1720', 'IGST_INPUT', 'IGST Paid on Purchases', 'ASSETS', TRUE)
ON CONFLICT (system_key) DO NOTHING;

-- What the shop sells, and at what rate. One row per HSN code.
CREATE TABLE IF NOT EXISTS gst_rates (
  id SERIAL PRIMARY KEY,
  hsn_code VARCHAR(12) NOT NULL,
  description VARCHAR(160),
  -- Per cent, not a fraction: 5 means 5%. 0 is a real rate and the right one for most fresh fruit.
  rate_percent NUMERIC(6, 3) NOT NULL CHECK (rate_percent >= 0 AND rate_percent <= 100),
  effective_from DATE NOT NULL,
  effective_to DATE,
  -- Set by the owner once a CA has confirmed the rate. Until then the rate is stored but a run
  -- names it as unconfirmed, so nobody files a return off a figure nobody checked.
  confirmed_by_professional BOOLEAN NOT NULL DEFAULT FALSE,
  confirmation_note TEXT,
  company_id INTEGER,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS gst_rates_hsn_from_idx
  ON gst_rates ((COALESCE(company_id, 0)), hsn_code, effective_from);
CREATE INDEX IF NOT EXISTS gst_rates_active_idx ON gst_rates (active, hsn_code);

-- Which rate a product is sold at. NULL means nobody has said, which is NOT the same as 0% and is
-- reported as "not set" wherever it matters.
--
-- Guarded the way migration 040 guards its seed: several test rigs build only the accounting part
-- of the schema, and a bare ALTER on a table they never created kills the whole migration.
DO $do$
BEGIN
  IF to_regclass('public.products') IS NOT NULL THEN
    ALTER TABLE products ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(12);
  END IF;
END
$do$;

-- The owner's written record that a tax professional has seen the setup. The screen will not switch
-- GST on without it, and every change to it is in financial_audit_log like any other.
ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS gst_reviewed_by_professional BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS gst_review_note TEXT;
ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS gst_reviewed_at TIMESTAMP;
-- Prices include the tax, which is how a retail shop's board works. A CA may say otherwise for this
-- shop, so it is a setting rather than an assumption buried in code.
ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS gst_prices_include_tax BOOLEAN NOT NULL DEFAULT TRUE;
