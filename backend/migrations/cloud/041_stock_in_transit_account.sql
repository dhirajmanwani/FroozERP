-- 041: one more system account -- Stock in Transit.
--
-- Migration 040 seeded the chart. A transfer between shops leaves the source shop's stock on the
-- day it is dispatched and reaches the destination shop's stock only when somebody there takes it
-- in, which can be the next day. A transfer is not a sale, so for those hours the value belongs to
-- the business and must be somewhere. Without this account the dispatch has nowhere to credit and
-- the books would show stock that has simply stopped existing.
--
-- 040 is merged and applied, so it is not edited. This adds the row, idempotently, the same way
-- 040 seeded the rest, and backend/ledgerChart.js remains the one definition.

INSERT INTO ledger_accounts (account_code, system_key, account_name, group_code, system_locked) VALUES
  ('1350', 'STOCK_IN_TRANSIT', 'Stock in Transit (between shops)', 'ASSETS', TRUE)
ON CONFLICT (system_key) DO NOTHING;
