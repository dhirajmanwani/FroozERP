-- 038: a sale return can be cancelled.
--
-- A return that was entered wrongly had nowhere to go: `sale_returns` had no status column, so
-- the stock it put back and the refund it recorded were permanent. This adds the same shape the
-- waste register already uses -- a status, who cancelled it, when and why -- plus the lot trail a
-- cancellation needs to take exactly the right stock back out of exactly the right lots.
--
-- Forward-only and re-runnable: the whole migration list replays inside one transaction on every
-- run, so every statement is IF NOT EXISTS. No data is rewritten except filling the new status
-- on existing rows, which all become ACTIVE -- the state they have always been in.

ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS return_status VARCHAR(20) DEFAULT 'ACTIVE';
ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS cancelled_by INTEGER REFERENCES users(id);
ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;

UPDATE sale_returns SET return_status = 'ACTIVE' WHERE return_status IS NULL;

-- Which lot each returned unit went back into. Returns recorded before this column existed carry
-- no trail; the cancel route refuses those rather than guessing which lot to take stock from.
ALTER TABLE sale_return_items ADD COLUMN IF NOT EXISTS lot_allocations JSONB;

-- The register and every report read returns by shop and date and now also by status.
CREATE INDEX IF NOT EXISTS sale_returns_branch_status_date_idx
  ON sale_returns (branch_id, return_status, return_date, id);
