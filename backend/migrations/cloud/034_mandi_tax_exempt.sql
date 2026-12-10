-- 034: the "no mandi tax on this one" tick, on a purchase and on a sale.
--
-- Mandi tax is worked out on the server from the shop's rules, never from a number the app sends.
-- That is right, but it left the owner no way to say "not on this bill". The tick is now stored, not
-- only obeyed once, because the money is recomputed more than once: editing a bill, and the evening
-- rate entry that prices a credit purchase, both run the rules again. Without a stored flag each of
-- those would quietly put the tax back on a bill that was billed without it.
--
-- FALSE, not NULL: every bill already in the cloud was charged by the rules, so none of them is
-- exempt. Forward-only and idempotent.

ALTER TABLE purchases ADD COLUMN IF NOT EXISTS mandi_tax_exempt BOOLEAN DEFAULT FALSE;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS mandi_tax_exempt BOOLEAN DEFAULT FALSE;
