-- 036: cancelling a waste entry.
--
-- A waste entry takes stock out of a lot the moment it is saved -- `remaining_qty` down,
-- `waste_qty` up -- and `waste_entries` had no edit, no cancel and no delete. One mistyped quantity
-- therefore made the shop's stock permanently wrong, with the loss also standing in the balance
-- sheet, the P&L and the dashboard for ever. The owner: "waste entry ko edit nhi kr paa rha".
--
-- The row is never deleted and never rewritten. It is marked CANCELLED, with who cancelled it and
-- why, and the stock it took is returned to the exact lots it came from -- `lot_allocations`
-- (migration 033) records which lot gave how much, so the reversal is read rather than guessed. An
-- entry saved before 033 has no allocations and is refused rather than reversed by guesswork:
-- CLAUDE.md forbids fabricating business data, and a wrong restoration is worse than a refusal that
-- names its reason.
--
-- Every reader of `waste_entries` -- balance sheet, P&L, dashboard tiles, the waste register and
-- the reports -- filters on this column in the same change, because a summary and a detail that
-- disagree about which rows count is the failure this repo has already recorded.
--
-- ACTIVE for every existing row: nothing has ever been cancelled, because nothing could be.
-- Additive, forward-only and idempotent.

ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS waste_status VARCHAR(20) DEFAULT 'ACTIVE';
ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS cancelled_by INTEGER REFERENCES users(id);
ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;

UPDATE waste_entries SET waste_status = 'ACTIVE' WHERE waste_status IS NULL;
