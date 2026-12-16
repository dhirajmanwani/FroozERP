-- 040: the accounting foundation -- a real ledger.
--
-- The audit (docs/accounting-engine-plan.md) found there is no ledger at all: every figure in
-- every statement is SUM-ed live out of the operational tables at query time. There is no
-- journal, no chart of accounts, no voucher record, no accounting period and no financial year.
-- This migration builds that foundation. **Nothing posts into it yet** -- Phase 3 wires the
-- document write paths to it, one at a time, behind a per-company switch.
--
-- Four choices worth knowing before reading the SQL:
--
--  1. **Names avoid the existing `accounts` table**, which holds parties (customers, suppliers,
--     agents, staff), not a chart of accounts. Hence `ledger_accounts`.
--  2. **Money is BIGINT paise, never NUMERIC.** The money defect this engine exists to end is
--     JavaScript double arithmetic, not column precision. Integer paise force the posting code
--     to be integer too, and make debit = credit an exact test instead of a tolerance. The
--     repository already does this in `deliveries.quoted_paise`.
--  3. **Balance is enforced by the database.** A deferred constraint trigger refuses a COMMIT
--     where an entry's debits and credits differ. A test can be skipped, a trigger cannot.
--  4. **A document posts once.** UNIQUE (source_module, source_ref, source_event) is the guard,
--     so a replayed sync push finds the entry already there instead of booking a second one.
--
-- Forward-only and re-runnable: the whole migration list replays inside one transaction on every
-- run, so every CREATE is IF NOT EXISTS and the trigger is dropped before it is created. No
-- existing row is read or rewritten, and no figure on any screen changes.

CREATE TABLE IF NOT EXISTS ledger_account_groups (
  id SERIAL PRIMARY KEY,
  group_code VARCHAR(40) NOT NULL UNIQUE,
  group_name VARCHAR(120) NOT NULL,
  -- Which side increases an account in this group. This is how the posting code knows a debit to
  -- Inventory is more stock while a debit to Sales is less revenue.
  normal_side VARCHAR(10) NOT NULL CHECK (normal_side IN ('DEBIT', 'CREDIT')),
  statement VARCHAR(20) NOT NULL CHECK (statement IN ('BALANCE_SHEET', 'PROFIT_AND_LOSS')),
  parent_group_id INTEGER REFERENCES ledger_account_groups(id),
  system_locked BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  id SERIAL PRIMARY KEY,
  account_code VARCHAR(20) NOT NULL,
  -- How code finds an account without hardcoding an id or a name. A shop may rename any account, and
  -- the key is what the posting map refers to. NULL for an account a shop adds itself.
  system_key VARCHAR(60) UNIQUE,
  account_name VARCHAR(160) NOT NULL,
  group_code VARCHAR(40) NOT NULL REFERENCES ledger_account_groups(group_code),
  -- A system account cannot be deleted or moved to another group once anything has posted
  -- against it: a reclassified account silently rewrites every past statement.
  system_locked BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  company_id INTEGER,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_company_code_idx
  ON ledger_accounts (COALESCE(company_id, 0), account_code);

CREATE TABLE IF NOT EXISTS accounting_periods (
  id SERIAL PRIMARY KEY,
  company_id INTEGER,
  -- India's financial year: 1 April to 31 March, written as "2026-27".
  financial_year VARCHAR(10) NOT NULL,
  period_code VARCHAR(10) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  -- OPEN accepts postings. CLOSED is the month the owner has signed off. LOCKED is CLOSED that
  -- not even an Owner may reopen. A posting into anything but OPEN is refused -- there is no
  -- flag to force it, because restating a past month is the defect this engine exists to end.
  status VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'LOCKED')),
  closed_by INTEGER REFERENCES users(id),
  closed_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS accounting_periods_company_code_idx
  ON accounting_periods (COALESCE(company_id, 0), period_code);

CREATE TABLE IF NOT EXISTS journal_entries (
  id SERIAL PRIMARY KEY,
  voucher_no VARCHAR(40) NOT NULL,
  voucher_type VARCHAR(40) NOT NULL,
  transaction_date DATE NOT NULL,
  posting_date DATE NOT NULL,
  accounting_period_id INTEGER NOT NULL REFERENCES accounting_periods(id),
  -- Which document this entry describes. The three together are the duplicate guard below.
  source_module VARCHAR(40) NOT NULL,
  source_ref VARCHAR(80) NOT NULL,
  source_event VARCHAR(40) NOT NULL DEFAULT 'CREATE',
  status VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
  -- A posted entry is never edited and never deleted. A correction is the opposite entry, in an
  -- open period, linked both ways.
  reversal_of_entry_id INTEGER REFERENCES journal_entries(id),
  reversed_by_entry_id INTEGER REFERENCES journal_entries(id),
  company_id INTEGER,
  branch_id INTEGER REFERENCES branches(id),
  operational_location_id INTEGER,
  created_by INTEGER REFERENCES users(id),
  -- The sync operation_id of the push that brought the document, so a replayed push posts once.
  idempotency_key VARCHAR(120),
  narration TEXT,
  total_debit_paise BIGINT NOT NULL DEFAULT 0,
  total_credit_paise BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_source_idx
  ON journal_entries (source_module, source_ref, source_event);
CREATE INDEX IF NOT EXISTS journal_entries_company_branch_date_idx
  ON journal_entries (company_id, branch_id, transaction_date, id);
CREATE INDEX IF NOT EXISTS journal_entries_period_idx
  ON journal_entries (accounting_period_id, id);

CREATE TABLE IF NOT EXISTS journal_entry_lines (
  id SERIAL PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  ledger_account_id INTEGER NOT NULL REFERENCES ledger_accounts(id),
  -- Whole paise. Exactly one of the two is non-zero: a line that is both, or neither, is a line
  -- somebody has to interpret, and a ledger that needs interpreting is not a ledger.
  debit_paise BIGINT NOT NULL DEFAULT 0 CHECK (debit_paise >= 0),
  credit_paise BIGINT NOT NULL DEFAULT 0 CHECK (credit_paise >= 0),
  CONSTRAINT journal_entry_lines_one_side CHECK ((debit_paise > 0) <> (credit_paise > 0)),
  -- The dimensions a shop's questions are asked along: which customer, which fruit, which lot.
  party_type VARCHAR(20),
  party_id INTEGER,
  product_id INTEGER,
  inventory_batch_id INTEGER,
  narration TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS journal_entry_lines_entry_line_idx
  ON journal_entry_lines (entry_id, line_no);
CREATE INDEX IF NOT EXISTS journal_entry_lines_account_idx
  ON journal_entry_lines (ledger_account_id, entry_id);
CREATE INDEX IF NOT EXISTS journal_entry_lines_party_idx
  ON journal_entry_lines (party_type, party_id) WHERE party_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS accounting_settings (
  id SERIAL PRIMARY KEY,
  company_id INTEGER UNIQUE,
  -- Every policy the owner's specification calls configurable lives here, never in code.
  costing_method VARCHAR(20) NOT NULL DEFAULT 'FIFO_LANDED',
  waste_presentation VARCHAR(30) NOT NULL DEFAULT 'SEPARATE_LINE_BELOW_GROSS',
  -- Phase 3 reads this. While it is FALSE no document posts, which is what makes the engine
  -- switchable off: with it off, the product behaves exactly as it does today.
  posting_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  upi_clearing_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  card_clearing_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  gst_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  books_start_date DATE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS financial_audit_log (
  id SERIAL PRIMARY KEY,
  action VARCHAR(40) NOT NULL,
  entry_id INTEGER REFERENCES journal_entries(id),
  ledger_account_id INTEGER REFERENCES ledger_accounts(id),
  accounting_period_id INTEGER REFERENCES accounting_periods(id),
  company_id INTEGER,
  actor_id INTEGER REFERENCES users(id),
  reason TEXT,
  detail JSONB,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS financial_audit_log_entry_idx ON financial_audit_log (entry_id, id);

-- The balance rule, in the database.
--
-- Deferred to the end of the transaction on purpose: the header is written before its lines, so
-- a trigger that fired per statement would refuse every entry at the moment it is created. This
-- fires once, at COMMIT, when the entry is whole.
CREATE OR REPLACE FUNCTION journal_entry_must_balance() RETURNS TRIGGER AS $$
DECLARE
  debits BIGINT;
  credits BIGINT;
BEGIN
  SELECT COALESCE(SUM(debit_paise), 0), COALESCE(SUM(credit_paise), 0)
    INTO debits, credits
    FROM journal_entry_lines WHERE entry_id = NEW.id;
  IF debits <> credits THEN
    RAISE EXCEPTION 'Journal entry % does not balance: debits % paise against credits % paise',
      NEW.voucher_no, debits, credits
      USING ERRCODE = 'check_violation';
  END IF;
  IF debits = 0 THEN
    RAISE EXCEPTION 'Journal entry % has no lines', NEW.voucher_no
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS journal_entry_balance_check ON journal_entries;
CREATE CONSTRAINT TRIGGER journal_entry_balance_check
  AFTER INSERT OR UPDATE ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_must_balance();

-- The chart of accounts. Generated from backend/ledgerChart.js, which is the one definition.
-- backend/ledgerPosting.test.js reads this file as text and holds it to that module, so the
-- database and the code cannot drift into disagreeing about what "Cash in Hand" is.
INSERT INTO ledger_account_groups (group_code, group_name, normal_side, statement) VALUES
  ('ASSETS', 'Assets', 'DEBIT', 'BALANCE_SHEET'),
  ('LIABILITIES', 'Liabilities', 'CREDIT', 'BALANCE_SHEET'),
  ('EQUITY', 'Capital & Equity', 'CREDIT', 'BALANCE_SHEET'),
  ('INCOME', 'Income', 'CREDIT', 'PROFIT_AND_LOSS'),
  ('DIRECT_COSTS', 'Direct Costs', 'DEBIT', 'PROFIT_AND_LOSS'),
  ('OPERATING_EXPENSES', 'Operating Expenses', 'DEBIT', 'PROFIT_AND_LOSS'),
  ('INVENTORY_LOSSES', 'Inventory Losses', 'DEBIT', 'PROFIT_AND_LOSS')
ON CONFLICT (group_code) DO NOTHING;

INSERT INTO ledger_accounts (account_code, system_key, account_name, group_code, system_locked) VALUES
  ('1100', 'CASH_IN_HAND', 'Cash in Hand', 'ASSETS', TRUE),
  ('1110', 'BANK', 'Bank Account', 'ASSETS', TRUE),
  ('1120', 'UPI_CLEARING', 'UPI Receivable (not yet settled)', 'ASSETS', TRUE),
  ('1125', 'CARD_CLEARING', 'Card Receivable (not yet settled)', 'ASSETS', TRUE),
  ('1200', 'CUSTOMER_RECEIVABLE', 'Customer Receivables', 'ASSETS', TRUE),
  ('1300', 'INVENTORY', 'Inventory (Stock in Hand)', 'ASSETS', TRUE),
  ('1400', 'DEPOSITS_RECEIVABLE', 'Security Deposits Paid', 'ASSETS', TRUE),
  ('1500', 'PACKING_INVENTORY', 'Packing Material Stock', 'ASSETS', TRUE),
  ('2100', 'SUPPLIER_PAYABLE', 'Supplier Payables', 'LIABILITIES', TRUE),
  ('2200', 'OUTSTANDING_EXPENSES', 'Outstanding Expenses', 'LIABILITIES', TRUE),
  ('2300', 'LOANS_PAYABLE', 'Loans Payable', 'LIABILITIES', TRUE),
  ('2400', 'CUSTOMER_ADVANCES', 'Customer Advances', 'LIABILITIES', TRUE),
  ('3100', 'OWNER_CAPITAL', 'Owner''s Capital', 'EQUITY', TRUE),
  ('3200', 'OWNER_DRAWINGS', 'Owner''s Drawings', 'EQUITY', TRUE),
  ('3300', 'RETAINED_EARNINGS', 'Retained Earnings', 'EQUITY', TRUE),
  ('3900', 'OPENING_BALANCE_SUSPENSE', 'Opening Position (not yet explained)', 'EQUITY', TRUE),
  ('4100', 'SALES', 'Sales', 'INCOME', TRUE),
  ('4150', 'SALES_RETURNS', 'Sales Returns', 'INCOME', TRUE),
  ('4200', 'OTHER_OPERATING_INCOME', 'Crate, Labour and Delivery Charged', 'INCOME', TRUE),
  ('4300', 'PURCHASE_REBATE_RECEIVED', 'Supplier Rebate Received', 'INCOME', TRUE),
  ('5100', 'COST_OF_GOODS_SOLD', 'Cost of Goods Sold', 'DIRECT_COSTS', TRUE),
  ('5200', 'PACKING_CONSUMED', 'Packing Material Consumed', 'DIRECT_COSTS', TRUE),
  ('6100', 'GENERAL_EXPENSES', 'General Expenses', 'OPERATING_EXPENSES', TRUE),
  ('6200', 'SALARY_EXPENSE', 'Salaries and Wages', 'OPERATING_EXPENSES', TRUE),
  ('6300', 'RENT_EXPENSE', 'Rent', 'OPERATING_EXPENSES', TRUE),
  ('6400', 'FREIGHT_EXPENSE', 'Freight and Transport', 'OPERATING_EXPENSES', TRUE),
  ('6500', 'GATEWAY_CHARGES', 'Payment Gateway Charges', 'OPERATING_EXPENSES', TRUE),
  ('6600', 'INTEREST_EXPENSE', 'Interest Paid', 'OPERATING_EXPENSES', TRUE),
  ('7100', 'WASTAGE', 'Wastage and Spoilage', 'INVENTORY_LOSSES', TRUE),
  ('7200', 'STOCK_ADJUSTMENT', 'Stock Adjustment', 'INVENTORY_LOSSES', TRUE)
ON CONFLICT (system_key) DO NOTHING;

-- One settings row per company that exists, with posting off. A company added later gets its row
-- from the startup bootstrap in backend/server.js.
DO $do$
BEGIN
  -- Only once the company table exists: this same block runs in rigs that build a partial schema,
  -- and a settings row for a company nobody has created yet is a row about nothing.
  IF to_regclass('public.companies') IS NOT NULL THEN
    INSERT INTO accounting_settings (company_id)
    SELECT id FROM companies
    ON CONFLICT (company_id) DO NOTHING;
  END IF;
END
$do$;
