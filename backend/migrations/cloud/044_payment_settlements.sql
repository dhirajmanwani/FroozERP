-- 044: UPI and card money arriving in the bank.
--
-- A UPI or card bill does not put money in the bank that day. The gateway holds it, keeps its
-- charge, and pays the rest in a day or two. Since migration 040 the books have said so -- a UPI
-- bill debits "UPI Receivable (not yet settled)" (1120) and a card bill 1125 -- but nothing ever
-- took the money OUT of those accounts, so they could only grow. Six months on, the balance sheet
-- would show lakhs "not yet settled" for money that reached the bank long ago.
--
-- One row per settlement: what the gateway paid in, what it kept, and which account it cleared.
-- The posting is three legs -- bank up by the net, charges to the expense (6500), clearing down by
-- the gross -- so the clearing account empties as the money actually arrives and what the gateway
-- kept is visible as a cost instead of disappearing into a smaller deposit.
--
-- Forward-only and re-runnable: the whole migration list replays inside one transaction on every
-- run. No existing row is read or rewritten; nothing changes on any screen until a settlement is
-- recorded.

CREATE TABLE IF NOT EXISTS payment_settlements (
  id SERIAL PRIMARY KEY,
  settlement_date DATE NOT NULL DEFAULT CURRENT_DATE,
  -- Which clearing account this empties: UPI or CARD. The payment mode of the bills it settles.
  settlement_mode VARCHAR(20) NOT NULL,
  -- What the gateway settled in total, what it kept, and what reached the bank. net = gross -
  -- charges, checked here rather than trusted from a request body.
  gross_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (gross_amount >= 0),
  charges_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (charges_amount >= 0),
  net_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (net_amount >= 0),
  -- The period the settlement covers, when the gateway says so. Both optional: a shop often has
  -- only the deposit and its reference.
  period_from DATE,
  period_to DATE,
  bank_reference VARCHAR(160),
  remarks TEXT,
  branch_id INTEGER REFERENCES branches(id),
  company_id INTEGER,
  operational_location_id INTEGER,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  settlement_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  cancelled_at TIMESTAMP,
  cancelled_by INTEGER REFERENCES users(id),
  cancellation_reason TEXT
);

-- The register and the cash book read these by shop and date.
CREATE INDEX IF NOT EXISTS payment_settlements_branch_date_idx
  ON payment_settlements (branch_id, settlement_date DESC, id);
