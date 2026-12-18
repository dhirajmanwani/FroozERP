-- 043: the cash day -- what the drawer should hold, what it actually held, and the difference.
--
-- Until now nothing recorded that anybody counted the drawer. The books could say what cash ought
-- to be there, and the shop could have a different amount in it, and no screen would ever put the
-- two side by side. A shortage that happens every Tuesday is the kind of thing a shop only finds
-- out by counting and writing it down.
--
-- One row per shop per business day: what the day opened with, what was counted at the end, what
-- the books expected, and the difference. The difference is posted as a journal entry when the
-- day is closed -- short money is an expense of the shop (6700), extra money has to be visible
-- somewhere too (4400) -- so the ledger's cash balance always agrees with the drawer after a
-- close, which is the whole point of counting.
--
-- Why a DAY and not a shift: a journal entry carries a DATE, not a clock time, so the ledger
-- cannot say which half of a day a cash movement belongs to. A session shorter than a day would
-- have an expected figure the books cannot actually support. One counter per shop, one count a
-- day, is what this shop does and what the ledger can prove.
--
-- Forward-only and re-runnable: the whole migration list replays inside one transaction on every
-- run. No existing row is read or rewritten, and no figure on any screen changes until a day is
-- counted.

CREATE TABLE IF NOT EXISTS cash_sessions (
  id SERIAL PRIMARY KEY,
  business_date DATE NOT NULL,
  branch_id INTEGER REFERENCES branches(id),
  company_id INTEGER,
  operational_location_id INTEGER,
  -- What the drawer started the day with. Normally the previous counted close, carried forward.
  opening_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (opening_amount >= 0),
  -- Filled in at the close: what was counted, what the books said, and counted minus expected.
  -- Negative difference = short. NULL while the day is still open, never 0.
  counted_amount NUMERIC(14, 2) CHECK (counted_amount IS NULL OR counted_amount >= 0),
  expected_amount NUMERIC(14, 2),
  difference_amount NUMERIC(14, 2),
  -- The notes and coins, when whoever counted chose to record them. Never required.
  denomination_counts JSONB,
  -- How many times this day has been counted. The journal entry of the second count
  -- cannot reuse the first one's event name -- (source_module, source_ref, source_event)
  -- is unique -- so the event carries this number.
  close_count INTEGER NOT NULL DEFAULT 0,
  session_status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  opened_by INTEGER REFERENCES users(id),
  opened_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  closed_by INTEGER REFERENCES users(id),
  closed_at TIMESTAMP,
  close_remarks TEXT,
  -- A close that was taken back, so the day could be counted again.
  reopened_by INTEGER REFERENCES users(id),
  reopened_at TIMESTAMP,
  reopen_reason TEXT
);

-- One cash day per shop. Written as COALESCE so that a row with no shop still collides with
-- another row with no shop; an ON CONFLICT on this index must be spelled the same way.
CREATE UNIQUE INDEX IF NOT EXISTS cash_sessions_branch_day_idx
  ON cash_sessions ((COALESCE(branch_id, 0)), business_date);

-- The register reads a shop's days newest first.
CREATE INDEX IF NOT EXISTS cash_sessions_branch_date_idx
  ON cash_sessions (branch_id, business_date DESC, id);

-- The two accounts a count can land in. 040 seeded the chart and is applied, so it is not edited;
-- backend/ledgerChart.js remains the one definition and these rows are its other half.
INSERT INTO ledger_accounts (account_code, system_key, account_name, group_code, system_locked) VALUES
  ('6700', 'CASH_SHORTAGE', 'Cash Short on Counting', 'OPERATING_EXPENSES', TRUE),
  ('4400', 'CASH_SURPLUS', 'Cash Over on Counting', 'INCOME', TRUE)
ON CONFLICT (system_key) DO NOTHING;
