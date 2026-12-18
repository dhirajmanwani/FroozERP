-- Remove cached copies of bills that 030 could not have caught, and close the hole that made them.
--
-- ## Why there is a second one of these
--
-- Migration 030 removed the copies that existed when it ran, and the sign-in cache was taught to
-- skip a list row whose bill this counter already holds. That guard only works in one direction.
-- It asks "is the real bill already here?" -- so when the cached list arrives FIRST and the bill's
-- own `pos_sale` change arrives after it, the copy is already stored and nothing takes it away.
--
-- Seen on the shop's laptop on 2026-12-18: bills 492 to 495, the four newest of the day, were each
-- held twice -- once as `cloud-sale-<id>` from the list and once under the global id their change
-- carried. The Dashboard reads this device's own rows and counted 27 bills where the cloud had 23;
-- Sales History reads the cloud and was right. Every older bill that day had one row, because for
-- those the change had landed before the list was cached.
--
-- The hole itself is closed in `apply_pulled_pos_sale_with_tx`, which now drops the copy when the
-- real bill arrives. This migration clears what is already stored.
--
-- ## Exactly what is deleted
--
-- The same rule as 030, word for word, because it is the right rule and it was carefully drawn:
-- a `cloud-sale-*` row is removed only when another row holds the same `server_sale_id` under an
-- id of its own, and only when the copy carries no local work -- no outbox row, no stock movement,
-- no audit row, no customer ledger entry. The bill itself always survives. Nothing else is touched.
--
-- ## Safety
--
-- Idempotent: once the copies are gone the predicate matches nothing. Forward-only and
-- version-gated in apply_migration() like every migration here. Never edit this file once applied.

CREATE TEMP TABLE IF NOT EXISTS migration_036_copies (id TEXT PRIMARY KEY);
DELETE FROM migration_036_copies;

INSERT INTO migration_036_copies (id)
SELECT c.id
FROM local_pos_invoices c
WHERE c.id LIKE 'cloud-sale-%'
  AND c.server_sale_id IS NOT NULL
  AND TRIM(c.server_sale_id) <> ''
  AND EXISTS (
    SELECT 1 FROM local_pos_invoices t
    WHERE t.server_sale_id = c.server_sale_id
      AND t.id <> c.id
      AND t.id NOT LIKE 'cloud-sale-%'
  )
  AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.entity_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM local_stock_movements m WHERE m.invoice_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM local_sale_audit_log a WHERE a.invoice_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM local_customer_ledger_entries l WHERE l.invoice_id = c.id);

DELETE FROM local_pos_invoice_items WHERE invoice_id IN (SELECT id FROM migration_036_copies);
DELETE FROM local_payment_postings WHERE invoice_id IN (SELECT id FROM migration_036_copies);
DELETE FROM local_sale_charges WHERE sale_id IN (SELECT id FROM migration_036_copies);
DELETE FROM local_pos_invoice_packing WHERE invoice_id IN (SELECT id FROM migration_036_copies);
DELETE FROM local_pos_invoices WHERE id IN (SELECT id FROM migration_036_copies);

DROP TABLE IF EXISTS migration_036_copies;
