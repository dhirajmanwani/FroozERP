-- 037: the indexes every money report needs.
--
-- Each financial report asks the same question -- this branch, these dates -- and `sales` and
-- `purchases` carried no index on a date column or on the branch at all: their only indexes were
-- the three uniques on global_id, offline_invoice_ref and invoice_no. Every P&L, balance sheet,
-- cash book and day-to-day report therefore scanned the whole table, and the scan grows with the
-- shop. The other five tables each had a date index with no branch in it.
--
-- Indexes only. No table, no column, no data is touched, and nothing here changes a figure.
--
-- Forward-only. Never edit this file once it has been applied anywhere.
-- Re-runnable: every statement is CREATE INDEX IF NOT EXISTS.

CREATE INDEX IF NOT EXISTS sales_branch_date_idx
  ON sales (branch_id, sale_date, id);

CREATE INDEX IF NOT EXISTS purchases_branch_date_idx
  ON purchases (branch_id, purchase_date, id);

CREATE INDEX IF NOT EXISTS expenses_branch_date_idx
  ON expenses (branch_id, expense_date, id);

CREATE INDEX IF NOT EXISTS sale_returns_branch_date_idx
  ON sale_returns (branch_id, return_date, id);

CREATE INDEX IF NOT EXISTS waste_entries_branch_date_idx
  ON waste_entries (branch_id, waste_date, id);

CREATE INDEX IF NOT EXISTS supplier_payments_branch_date_idx
  ON supplier_payments (branch_id, payment_date, id);

CREATE INDEX IF NOT EXISTS customer_payments_branch_date_idx
  ON customer_payments (branch_id, payment_date, id);
