-- 031 (3 Dec 2026): one payment over a supplier's bills, and a rebate the owner types.
--
-- ## What this carries
--
-- purchases.rebate_manual and supplier_payments.rebate_manual (BOOLEAN DEFAULT FALSE): TRUE when
-- the row's rebate_amount was typed by the Owner or an Admin instead of being picked by the
-- automatic rebate rules. rebate_rule_name is then "Manual rebate" and rebate_percent the effective
-- percent. Every existing row reads FALSE: its rebate was decided automatically, as before.
--
-- supplier_payments.payment_group_id (nullable TEXT): one payment typed once against several bills
-- is written as one row per bill sharing this id (a UUID). Cancelling one row of a group cancels
-- every row of it. NULL is a payment made on its own, which is every existing row.
--
-- ## Why this file exists
--
-- Every column below is declared in `initializeDatabase()`, and the startup bootstrap is switched
-- off on a hosted deployment. Without this file the columns never reach the cloud:
-- `verifyDeclaredSchema` refuses to start the backend, and once it did every purchase save and
-- supplier payment would 500 on the missing column.
--
-- Additive only: no existing row is inserted, updated or deleted. IF NOT EXISTS throughout, so the
-- runner can replay it (it applies the whole list every time). Forward-only. Never edit this file
-- once it has been applied anywhere. Must run after 028 (supplier_payments.purchase_id).
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS rebate_manual BOOLEAN DEFAULT FALSE;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS rebate_manual BOOLEAN DEFAULT FALSE;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS payment_group_id TEXT;
CREATE INDEX IF NOT EXISTS supplier_payments_group_idx ON supplier_payments (payment_group_id);
