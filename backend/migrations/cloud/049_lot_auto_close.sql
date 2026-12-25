-- 049: a lot that a sale has all but emptied closes itself, and the few grams left are written off
-- as a weighing difference.
--
-- A 10 kg papaya lot sells 9.970 kg. The basket is empty, the shop has nothing left to weigh out of
-- it, and 0.030 kg stands on the books for ever: in the stock list, in POS, and in the valuation.
-- The owner: "thda thda ekdum minimal count krta he".
--
-- When a sale leaves under 50 g in a lot of a product sold by the kilo, the lot is closed in that
-- same transaction -- `remaining_qty` to 0 -- and the leftover becomes a `waste_entries` row of the
-- new type WEIGHING_DIFFERENCE ("tol ka farak"), at landed cost, with the lot trail every other
-- waste entry carries. So the loss is visible in the waste reports and in the P&L instead of being
-- quietly dropped, which is what deleting the grams would have been.
--
-- `auto_close_sale_id` is what makes it reversible. A bill edit, a cancel or a sale return must put
-- the lot back exactly where it would have been had the close never happened, and that means
-- finding the entry the sale created. NULL on every hand-entered waste entry, which is all of them
-- up to now: the column says "the system wrote this, because of that bill", and nothing else.
--
-- `auto_closed_lot_id` records the lot itself. `lot_allocations` already names it, and the
-- reversal reads the allocations; the column is here so "which lot did this close" is a query
-- rather than a JSONB walk, for the lot history and for anybody reading the table by hand.
--
-- Additive, forward-only, idempotent. Nothing is backfilled: no entry that exists was written by
-- an auto-close, and inventing one would be fabricating business data.

ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS auto_close_sale_id INTEGER REFERENCES sales(id);
ALTER TABLE waste_entries ADD COLUMN IF NOT EXISTS auto_closed_lot_id INTEGER REFERENCES inventory_batches(id);

-- The reversal looks an entry up by the bill it belongs to, on every bill edit, cancel and return.
CREATE INDEX IF NOT EXISTS waste_entries_auto_close_sale_idx
  ON waste_entries (auto_close_sale_id)
  WHERE auto_close_sale_id IS NOT NULL;
