-- 042: the ledger has to be able to state history, and history cannot be invented.
--
-- Phases 2b to 5 built the engine, wired every live write path to it and read the statements back
-- out, with the switch off the whole way. That leaves one thing between the shop and real books:
-- everything that happened BEFORE the switch is turned on. A ledger that starts the day it is
-- switched on can only state the days after it, and "Ledger vs Reports" -- the screen the owner
-- verifies the ledger with -- would show every historical figure as a difference.
--
-- So history is replayed: each document already in the operational tables is read and the journal
-- entry it would have produced is posted, through the same posting map the live paths use. Two
-- things are needed for that, and nothing else:
--
--   * a record of each replay run, so an unsatisfactory one can be identified and removed; and
--   * a mark on every entry a run produced, so "removed" means those rows and no others.
--
-- Removing a batch is the only deletion of a posted journal row this track permits, it applies
-- only to rows a replay created itself, and only before the owner has cut any statement over to
-- the ledger. Everything else is corrected by a reversal entry, for ever.

CREATE TABLE IF NOT EXISTS ledger_backfill_batches (
  id SERIAL PRIMARY KEY,
  company_id INTEGER,
  -- RUNNING while the replay is in flight, COMPLETED when it finished, REMOVED once its entries
  -- have been deleted. A batch row is never deleted even when its entries are, so a shop can
  -- always see that a replay happened and was thrown away.
  status VARCHAR(20) NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'REMOVED')),
  from_date DATE,
  to_date DATE,
  -- What was read and what was posted, per document type, as the run reported it. Kept as written
  -- rather than recomputed: the point of it is to say what the run itself saw.
  document_counts JSONB,
  -- Differences the replay could not close and did not paper over.
  unexplained JSONB,
  notes TEXT,
  started_by INTEGER REFERENCES users(id),
  started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP
);

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS backfill_batch_id INTEGER REFERENCES ledger_backfill_batches(id);

-- Asked for in two directions: every entry of one batch (to remove it), and whether a given entry
-- came from a replay at all (so a statement can say how much of it is history and how much is the
-- shop's own posting).
CREATE INDEX IF NOT EXISTS journal_entries_backfill_batch_idx
  ON journal_entries (backfill_batch_id)
  WHERE backfill_batch_id IS NOT NULL;

-- When the switch was turned on, and by whom. `accounting_settings.books_start_date` (040) already
-- says which history the books claim to cover -- these two say when the shop's own documents
-- started posting themselves, which is a different fact and the one an auditor asks for first.
ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS posting_enabled_at TIMESTAMP;
ALTER TABLE accounting_settings ADD COLUMN IF NOT EXISTS posting_enabled_by INTEGER REFERENCES users(id);
