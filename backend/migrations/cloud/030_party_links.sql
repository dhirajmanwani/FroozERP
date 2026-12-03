-- 030 (2 Dec 2026): one firm that is both a customer and a supplier, and the set-off between them.
--
-- ## What this carries
--
-- party_links: the owner links one customer and one supplier as the same firm, in Accounts. Nothing
-- links them automatically. An unlink stamps unlinked_at/unlinked_by and keeps the row, so a past
-- set-off still names the link it was made under. The two partial unique indexes allow each
-- customer and each supplier in at most one active link. company_id is bare (no REFERENCES), word
-- for word as `initializeDatabase()` declares it: on suppliers and customers the company
-- constraint belongs to 009, and startup cannot name companies at all.
--
-- customer_payments / supplier_payments .party_link_id and .set_off_ref: a set-off is one customer
-- receipt and one supplier payment, both mode 'SET_OFF', each carrying the link and one shared
-- reference. payment_mode has no CHECK constraint on either table (the allowed modes are checked by
-- the routes), so no constraint changes. A set-off moves no money: every cash, bank and
-- payment-mode figure leaves 'SET_OFF' out, and both balances come down together.
--
-- ## Why this file exists
--
-- Every statement below is declared in `initializeDatabase()`, word for word, and the startup
-- bootstrap is switched off on a hosted deployment. Without this file `verifyDeclaredSchema`
-- refuses to start the backend, and once it did the Accounts list (which reads party_links) and
-- every payment list would 500.
--
-- Additive only: no existing row is inserted, updated or deleted. IF NOT EXISTS throughout, so the
-- runner can replay it. Forward-only. Never edit this file once it has been applied anywhere.
-- Requires the customers, suppliers, users, customer_payments and supplier_payments tables
-- (baseline).
CREATE TABLE IF NOT EXISTS party_links (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  unlinked_at TIMESTAMPTZ,
  unlinked_by INTEGER REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS party_links_active_customer_uidx ON party_links (customer_id) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS party_links_active_supplier_uidx ON party_links (supplier_id) WHERE unlinked_at IS NULL;
CREATE INDEX IF NOT EXISTS party_links_company_idx ON party_links (company_id);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS party_link_id INTEGER REFERENCES party_links(id);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS set_off_ref VARCHAR(64);
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS party_link_id INTEGER REFERENCES party_links(id);
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS set_off_ref VARCHAR(64);
CREATE INDEX IF NOT EXISTS customer_payments_set_off_ref_idx ON customer_payments (set_off_ref);
CREATE INDEX IF NOT EXISTS supplier_payments_set_off_ref_idx ON supplier_payments (set_off_ref);
