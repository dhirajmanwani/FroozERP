-- 045: ticking the bank statement against the books.
--
-- The books can say what the bank balance ought to be. The bank says what it is. They disagree for
-- ordinary reasons -- a cheque written but not presented, a deposit made after the statement was
-- printed, a bank charge nobody entered -- and the only way to tell an ordinary difference from a
-- missing entry is to go line by line and tick what has appeared.
--
-- Two tables, and neither touches the ledger:
--
--   bank_reconciliations   one per statement date: what the bank said, what the books said, and
--                          what was still to clear when it was agreed.
--   bank_statement_marks   which journal line has appeared on a statement, and on what date.
--
-- A posted journal line is never edited in this track -- that is the whole point of it -- so
-- "cleared" is a mark beside the line, not a column on it. It also means unticking something
-- changes no figure in any statement, which is what makes the screen safe to use.
--
-- Forward-only and re-runnable: the whole migration list replays inside one transaction on every
-- run. Nothing here changes a reported figure; a reconciliation is a record of agreement, not an
-- entry.

CREATE TABLE IF NOT EXISTS bank_reconciliations (
  id SERIAL PRIMARY KEY,
  statement_date DATE NOT NULL,
  -- What the bank's own statement says the balance is on that date.
  statement_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
  -- What the books said at the moment it was agreed, and what had not cleared yet. Kept rather
  -- than recomputed: a reconciliation is a statement about a moment, and recomputing it later
  -- would quietly rewrite what was agreed.
  ledger_balance NUMERIC(14, 2),
  uncleared_amount NUMERIC(14, 2),
  difference_amount NUMERIC(14, 2),
  notes TEXT,
  branch_id INTEGER REFERENCES branches(id),
  company_id INTEGER,
  reconciliation_status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  agreed_by INTEGER REFERENCES users(id),
  agreed_at TIMESTAMP
);

-- One open reconciliation per shop per statement date. Written as COALESCE so a row with no shop
-- still collides with another with no shop; an ON CONFLICT must be spelled the same way.
CREATE UNIQUE INDEX IF NOT EXISTS bank_reconciliations_branch_date_idx
  ON bank_reconciliations ((COALESCE(branch_id, 0)), statement_date);

CREATE TABLE IF NOT EXISTS bank_statement_marks (
  id SERIAL PRIMARY KEY,
  -- The ledger line that has appeared on the statement. The line, not the voucher: one voucher can
  -- touch the bank once and the cash drawer twice, and only the bank leg clears.
  line_id INTEGER NOT NULL REFERENCES journal_entry_lines(id) ON DELETE CASCADE,
  reconciliation_id INTEGER REFERENCES bank_reconciliations(id) ON DELETE SET NULL,
  cleared_on DATE NOT NULL DEFAULT CURRENT_DATE,
  company_id INTEGER,
  marked_by INTEGER REFERENCES users(id),
  marked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- A line is either cleared or it is not: one mark per line, so a double tap cannot tick it twice.
CREATE UNIQUE INDEX IF NOT EXISTS bank_statement_marks_line_idx
  ON bank_statement_marks (line_id);

CREATE INDEX IF NOT EXISTS bank_statement_marks_reconciliation_idx
  ON bank_statement_marks (reconciliation_id, id);
