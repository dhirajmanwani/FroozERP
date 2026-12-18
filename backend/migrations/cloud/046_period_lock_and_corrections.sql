-- 046: closing a month, and the one way a closed month can still be corrected.
--
-- `accounting_periods` has existed since 040 and the posting engine has always refused to post
-- into a period that is not OPEN. What did not exist is any way to close one, or any record of a
-- month having been reopened. This adds both.
--
-- Three states, which 040 already defines:
--
--   OPEN     accepts postings.
--   CLOSED   the owner has signed the month off. Nothing posts into it. An Owner may reopen it.
--   LOCKED   CLOSED that nobody reopens, ever. There is no route that moves LOCKED back.
--
-- The columns here are the trail: who closed it and why, who reopened it and why, who locked it.
-- A month that was closed, reopened and closed again says so, because an owner reading a figure
-- months later needs to know whether the month under it ever moved.
--
-- `journal_corrections` is the workflow of spec section 31. A posted entry is never edited and
-- never deleted, so correcting one means posting its opposite -- which the engine has always been
-- able to do. What was missing is the asking: who wanted it changed, why, who allowed it, and
-- which entry answered it. Without that row a reversal in the ledger is a reversal nobody can
-- explain.

ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS closing_note TEXT;
ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS locked_by INTEGER REFERENCES users(id);
ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS locked_at TIMESTAMP;
ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS reopened_by INTEGER REFERENCES users(id);
ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMP;
ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS reopen_reason TEXT;
-- How many times this month has been reopened. Zero is the ordinary answer; anything else is a
-- month an owner should look at twice.
ALTER TABLE accounting_periods ADD COLUMN IF NOT EXISTS reopen_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS journal_corrections (
  id SERIAL PRIMARY KEY,
  -- The entry being questioned. It is never modified: if the correction is allowed, the engine
  -- posts the opposite entry and links the two, and `reversal_entry_id` below is that entry.
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id),
  reversal_entry_id INTEGER REFERENCES journal_entries(id),
  -- REQUESTED is somebody asking. APPROVED means the reversal has been posted, which is the only
  -- state in which a reversal exists. REJECTED is a decision, kept because an owner refusing a
  -- correction is as much a part of the record as allowing one.
  correction_status VARCHAR(20) NOT NULL DEFAULT 'REQUESTED'
    CHECK (correction_status IN ('REQUESTED', 'APPROVED', 'REJECTED')),
  reason TEXT NOT NULL,
  decision_note TEXT,
  company_id INTEGER,
  branch_id INTEGER REFERENCES branches(id),
  requested_by INTEGER REFERENCES users(id),
  requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  decided_by INTEGER REFERENCES users(id),
  decided_at TIMESTAMP
);

-- One open request per entry at a time. Two people asking to correct the same bill would otherwise
-- each get their own reversal, and the second would take the money off twice.
CREATE UNIQUE INDEX IF NOT EXISTS journal_corrections_open_entry_idx
  ON journal_corrections (entry_id)
  WHERE correction_status = 'REQUESTED';
CREATE INDEX IF NOT EXISTS journal_corrections_status_idx
  ON journal_corrections (correction_status, id DESC);
