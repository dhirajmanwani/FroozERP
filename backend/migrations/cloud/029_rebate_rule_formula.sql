-- 029 (2 Dec 2026): a rebate slab may carry a formula for what is paid, such as
-- 'amount × 105 / 107', instead of its percent; and the formula that decided a bill's or a
-- payment's rebate is kept beside it.
--
-- ## What this carries
--
-- rebate_rules.formula (nullable TEXT). NULL is a slab that works by its rebate_percent, exactly as
-- every existing slab does; no existing row is touched. The text is checked by the server before it
-- is saved (backend/rebateFormula.js) and is never executed by the database.
--
-- purchases.rebate_formula and supplier_payments.rebate_formula (nullable TEXT): the formula, as
-- the app writes it, that decided that bill's or payment's rebate. NULL when a percent decided it.
-- rebate_percent on those rows then holds the effective percent (rebate / gross, 3 dp).
--
-- rebate_rules itself was created on the hosted database before the migration system (it is in the
-- 2026-09-21 baseline), and no migration declared it. The CREATE TABLE below matches
-- initializeDatabase()'s so a database built from the migrations alone has the table the formula
-- column is added to; on the hosted database it is a no-op. It is copied word for word, TIMESTAMP
-- included, because `schemaDrift.test.js` requires a migration that recreates a bootstrap table to
-- carry its statements as written; 008 retypes updated_at to TIMESTAMPTZ on the runner's next replay.
--
-- ## Why this file exists
--
-- Every column below is declared in `initializeDatabase()`, and the startup bootstrap is switched
-- off on a hosted deployment. Without this file the columns never reach the cloud:
-- `verifyDeclaredSchema` refuses to start the backend, and once it did every rebate-rule save,
-- purchase save and supplier payment would 500 on the missing column.
--
-- Additive only: no existing row is inserted, updated or deleted, and no rule is seeded. IF NOT
-- EXISTS throughout, so the runner can replay it (it applies the whole list every time).
-- Forward-only. Never edit this file once it has been applied anywhere.
CREATE TABLE IF NOT EXISTS rebate_rules (
  id SERIAL PRIMARY KEY,
  rule_name VARCHAR(120) NOT NULL,
  pay_within_days INTEGER NOT NULL CHECK (pay_within_days >= 0),
  rebate_percent NUMERIC(6, 3) NOT NULL CHECK (rebate_percent >= 0),
  active BOOLEAN DEFAULT TRUE,
  updated_by INTEGER REFERENCES users(id),
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE rebate_rules ADD COLUMN IF NOT EXISTS formula TEXT;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS rebate_formula TEXT;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS rebate_formula TEXT;
