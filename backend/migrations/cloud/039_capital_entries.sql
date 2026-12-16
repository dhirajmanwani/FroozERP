-- 039: capital, drawings, loans and deposits.
--
-- The books had nowhere to record money that is neither a sale, a purchase nor an expense: the
-- owner's own money going in or coming out, a loan taken or repaid, a deposit paid for the shop.
-- That is why the balance sheet's "owner capital" was not a figure but a remainder worked
-- backwards from everything else, and why the day book carried labels for "Owner Capital" and
-- "Drawings" that no row could ever have.
--
-- One table, the same shape as contra_entries, with the document type saying which way the money
-- went and what the entry is on the balance sheet (backend/capitalEntries.js is the only place
-- those two facts are decided).
--
-- Forward-only and re-runnable: the whole migration list replays inside one transaction on every
-- run. No existing row is read or rewritten; nothing in any report changes until an entry exists.

CREATE TABLE IF NOT EXISTS capital_entries (
  id SERIAL PRIMARY KEY,
  entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
  entry_type VARCHAR(30) NOT NULL,
  amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  interest_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (interest_amount >= 0),
  payment_mode VARCHAR(20) NOT NULL DEFAULT 'CASH',
  party_name VARCHAR(160),
  reference_number VARCHAR(120),
  remarks TEXT,
  branch_id INTEGER REFERENCES branches(id),
  company_id INTEGER,
  operational_location_id INTEGER,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  entry_status VARCHAR(20) DEFAULT 'ACTIVE',
  cancelled_at TIMESTAMP,
  cancelled_by INTEGER REFERENCES users(id),
  cancellation_reason TEXT
);

-- The register, the cash book, the day book and the balance sheet all read these by shop and date.
CREATE INDEX IF NOT EXISTS capital_entries_branch_date_idx
  ON capital_entries (branch_id, entry_date, id);
