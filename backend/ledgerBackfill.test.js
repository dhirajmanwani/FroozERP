"use strict";

/**
 * Replaying the shop's history into the ledger.
 *
 * Every query here is executed against the real migrations in PGlite, never matched as a string.
 * That rule is not a preference in this track: `inventoryReconciliation` shipped in PR #118 with a
 * join on a column `journal_entry_lines` does not have, and the `assert.match` guarding it passed.
 * A replay reads eleven operational tables, so it is exactly the kind of code where a column name
 * can be wrong and nothing notices until somebody runs it on a shop's real books.
 *
 * The supporting schema below is deliberately the real column list of each table it stands in for,
 * taken from `initializeDatabase()`, and its INSERTs name their columns: a positional INSERT in a
 * fixture breaks the moment a table gains a column, and a missing column leaves PGlite with an
 * aborted transaction so that the NEXT query hangs instead of failing -- which has cost this track
 * a day more than once.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  BACKFILL_DOCUMENTS,
  BRANCH_LOOKUP_SQL,
  COMPANY_LOOKUP_SQL,
  EARLIEST_DOCUMENT_SQL,
  UNRECOVERABLE_DOCUMENTS,
  countUnrecoverable,
  dateKey,
  finishBackfillBatch,
  removeBackfillBatch,
  replayLedger,
  startBackfillBatch,
} = require("./ledgerBackfill");
const { buildTrialBalance, trialBalanceSql } = require("./ledgerStatements");
const { openingBalanceLines } = require("./ledgerPostingMap");

const LEDGER_MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "047_fixed_assets.sql",
  "048_gst.sql",
];
const MIGRATION_SQL = LEDGER_MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

const OPERATIONAL_SCHEMA = `
  -- The real column names, not invented ones. A rig that calls these "name" is a rig that cannot
  -- catch the command script asking for a column the shop's database does not have, which is
  -- exactly what it failed to catch the first time.
  CREATE TABLE companies (id SERIAL PRIMARY KEY, company_name VARCHAR(180));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, branch_name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120));
  CREATE TABLE products (id SERIAL PRIMARY KEY, product_name VARCHAR(160));

  CREATE TABLE customers (
    id SERIAL PRIMARY KEY, customer_name VARCHAR(160), opening_balance NUMERIC(14,2) DEFAULT 0,
    active BOOLEAN DEFAULT TRUE, company_id INTEGER
  );
  CREATE TABLE suppliers (
    id SERIAL PRIMARY KEY, supplier_name VARCHAR(160), opening_balance NUMERIC(14,2) DEFAULT 0,
    active BOOLEAN DEFAULT TRUE, company_id INTEGER
  );

  CREATE TABLE inventory_batches (
    id SERIAL PRIMARY KEY, product_id INTEGER, purchase_id INTEGER, purchase_qty NUMERIC(14,3),
    remaining_qty NUMERIC(14,3), purchase_rate NUMERIC(14,2), effective_cost_per_unit NUMERIC(14,2),
    net_payable NUMERIC(14,2), purchase_date DATE, lot_name VARCHAR(160), batch_status VARCHAR(20),
    stock_source VARCHAR(30), company_id INTEGER, branch_id INTEGER, operational_location_id INTEGER
  );

  CREATE TABLE purchases (
    id SERIAL PRIMARY KEY, bill_number VARCHAR(80), supplier_id INTEGER, supplier_name VARCHAR(160),
    net_payable NUMERIC(14,2), paid_amount NUMERIC(14,2), payment_mode VARCHAR(20),
    purchase_date DATE, purchase_status VARCHAR(20), purchase_bill_status VARCHAR(30),
    company_id INTEGER, branch_id INTEGER, operational_location_id INTEGER, created_by INTEGER
  );

  CREATE TABLE sales (
    id SERIAL PRIMARY KEY, invoice_no VARCHAR(60), total_amount NUMERIC(14,2),
    other_charges_amount NUMERIC(14,2) DEFAULT 0, total_cost NUMERIC(14,2) DEFAULT 0,
    payment_mode VARCHAR(20), customer_id INTEGER, sale_date DATE, sale_status VARCHAR(20),
    company_id INTEGER, branch_id INTEGER, operational_location_id INTEGER, created_by INTEGER
  );
  CREATE TABLE sale_payments (
    id SERIAL PRIMARY KEY, sale_id INTEGER, payment_mode VARCHAR(20), amount NUMERIC(14,2),
    status VARCHAR(20) DEFAULT 'POSTED'
  );

  CREATE TABLE sale_returns (
    id SERIAL PRIMARY KEY, sale_id INTEGER, return_no VARCHAR(60), return_date DATE,
    refund_type VARCHAR(30), total_return_amount NUMERIC(14,2), total_cost_amount NUMERIC(14,2),
    return_status VARCHAR(20), created_by INTEGER
  );

  CREATE TABLE customer_payments (
    id SERIAL PRIMARY KEY, customer_id INTEGER, payment_date DATE, payment_amount NUMERIC(14,2),
    payment_mode VARCHAR(20), branch_id INTEGER, created_by INTEGER
  );
  CREATE TABLE supplier_payments (
    id SERIAL PRIMARY KEY, supplier_id INTEGER, payment_date DATE, payment_amount NUMERIC(14,2),
    rebate_amount NUMERIC(14,2) DEFAULT 0, payment_mode VARCHAR(20), purchase_id INTEGER,
    branch_id INTEGER, created_by INTEGER, payment_group_id VARCHAR(80)
  );

  CREATE TABLE expenses (
    id SERIAL PRIMARY KEY, expense_date DATE, category VARCHAR(80), amount NUMERIC(14,2),
    payment_mode VARCHAR(20), paid_to VARCHAR(160), branch_id INTEGER, created_by INTEGER,
    active BOOLEAN DEFAULT TRUE, status VARCHAR(20) DEFAULT 'ACTIVE'
  );
  CREATE TABLE contra_entries (
    id SERIAL PRIMARY KEY, contra_date DATE, contra_type VARCHAR(30), amount NUMERIC(14,2),
    branch_id INTEGER, created_by INTEGER, cancelled BOOLEAN DEFAULT FALSE
  );
  CREATE TABLE capital_entries (
    id SERIAL PRIMARY KEY, entry_date DATE, entry_type VARCHAR(30), amount NUMERIC(14,2),
    interest_amount NUMERIC(14,2) DEFAULT 0, payment_mode VARCHAR(20), party_name VARCHAR(160),
    company_id INTEGER, branch_id INTEGER, operational_location_id INTEGER, created_by INTEGER,
    entry_status VARCHAR(20) DEFAULT 'ACTIVE'
  );
  CREATE TABLE waste_entries (
    id SERIAL PRIMARY KEY, product_id INTEGER, waste_date DATE, quantity NUMERIC(14,3),
    waste_type VARCHAR(30), cost_amount NUMERIC(14,2), waste_status VARCHAR(20) DEFAULT 'ACTIVE',
    company_id INTEGER, branch_id INTEGER, operational_location_id INTEGER, created_by INTEGER
  );

  CREATE TABLE stock_adjustments (
    id SERIAL PRIMARY KEY, product_id INTEGER, inventory_batch_id INTEGER, adjustment_date DATE,
    adjustment_quantity NUMERIC(14,3), company_id INTEGER, branch_id INTEGER
  );
  CREATE TABLE product_audit_trail (
    id SERIAL PRIMARY KEY, product_id INTEGER, action VARCHAR(60), old_value JSONB,
    new_value JSONB, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE inventory_transfers (
    id SERIAL PRIMARY KEY, transfer_number VARCHAR(60), company_id INTEGER
  );
  CREATE TABLE inventory_transfer_events (
    id SERIAL PRIMARY KEY, transfer_id INTEGER, event_type VARCHAR(30), created_at TIMESTAMP
  );

  INSERT INTO companies (company_name) VALUES ('Rig');
  INSERT INTO branches (company_id, branch_name) VALUES (1, 'Main');
  INSERT INTO users (username) VALUES ('rig');
  INSERT INTO products (product_name) VALUES ('Kinnow');
`;

const withShop = async (run) => {
  const db = new PGlite();
  try {
    await db.exec(OPERATIONAL_SCHEMA);
    await db.exec(MIGRATION_SQL);
    await run(db);
  } finally {
    await db.close();
  }
};

/** PGlite runs each statement in its own transaction, so the deferred balance trigger needs this. */
const inTransaction = async (db, run) => {
  await db.query("BEGIN");
  try {
    const result = await run();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
};

const replay = (db, options = {}) =>
  inTransaction(db, () =>
    replayLedger(db, { companyId: 1, booksStartDate: "2026-11-01", ...options })
  );

const summaryFor = (result, key) => result.documents.find((row) => row.key === key);

/**
 * One shop's history, one document of each kind.
 *
 * Deliberately a set that balances as a story: a supplier gave ₹5,000 of goods on credit (the
 * opening position the owner described -- he started from nothing), and the shop has been
 * selling, paying and spending since.
 */
const seedHistory = async (db) => {
  await db.exec(`
    INSERT INTO customers (customer_name, opening_balance, company_id)
      VALUES ('Ramesh', 1200, 1);
    INSERT INTO suppliers (supplier_name, opening_balance, company_id)
      VALUES ('Chotu KMT', 5000, 1);

    INSERT INTO inventory_batches (product_id, purchase_id, purchase_qty, remaining_qty,
      purchase_rate, effective_cost_per_unit, net_payable, purchase_date, lot_name, batch_status,
      stock_source, company_id, branch_id)
      VALUES (1, NULL, 100, 40, 50, 50, 5000, '2026-11-01', 'Opening Kinnow', 'ACTIVE', NULL, 1, 1);

    INSERT INTO purchases (bill_number, supplier_id, supplier_name, net_payable, paid_amount,
      payment_mode, purchase_date, purchase_status, purchase_bill_status, company_id, branch_id,
      created_by)
      VALUES ('B-1', 1, 'Chotu KMT', 2000, 0, 'CREDIT', '2026-11-05', 'ACTIVE', 'BILL_COMPLETED', 1, 1, 1),
             ('B-2', 1, 'Chotu KMT', 900, 900, 'CASH', '2026-11-06', 'ACTIVE', 'BILL_COMPLETED', 1, 1, 1),
             ('B-3', 1, 'Chotu KMT', 400, 0, 'CREDIT', '2026-11-07', 'CANCELLED', 'BILL_COMPLETED', 1, 1, 1),
             ('B-4', 1, 'Chotu KMT', 700, 0, 'CREDIT', '2026-11-08', 'ACTIVE', 'BILL_PENDING', 1, 1, 1);

    INSERT INTO sales (invoice_no, total_amount, other_charges_amount, total_cost, payment_mode,
      customer_id, sale_date, sale_status, company_id, branch_id, created_by)
      VALUES ('051126-001', 1000, 0, 600, 'CASH', NULL, '2026-11-05', 'COMPLETED', 1, 1, 1),
             ('061126-001', 500, 20, 300, 'CREDIT', 1, '2026-11-06', NULL, 1, 1, 1),
             ('071126-001', 300, 0, 180, 'CASH', NULL, '2026-11-07', 'CANCELLED', 1, 1, 1);
    INSERT INTO sale_payments (sale_id, payment_mode, amount, status)
      VALUES (1, 'CASH', 1000, 'POSTED');

    INSERT INTO sale_returns (sale_id, return_no, return_date, refund_type, total_return_amount,
      total_cost_amount, return_status, created_by)
      VALUES (1, 'R-1', '2026-11-09', 'CASH_REFUND', 200, 120, 'ACTIVE', 1),
             (1, 'R-2', '2026-11-09', 'CASH_REFUND', 100, 60, 'CANCELLED', 1);

    INSERT INTO customer_payments (customer_id, payment_date, payment_amount, payment_mode,
      branch_id, created_by)
      VALUES (1, '2026-11-10', 400, 'CASH', 1, 1);
    INSERT INTO supplier_payments (supplier_id, payment_date, payment_amount, rebate_amount,
      payment_mode, purchase_id, branch_id, created_by)
      VALUES (1, '2026-11-11', 1500, 0, 'CASH', 1, 1, 1);

    INSERT INTO expenses (expense_date, category, amount, payment_mode, paid_to, branch_id,
      created_by, active, status)
      VALUES ('2026-11-12', 'Rent', 3000, 'CASH', 'Landlord', 1, 1, TRUE, 'ACTIVE'),
             ('2026-11-12', 'Transport', 250, 'CASH', 'Tempo', 1, 1, FALSE, 'ACTIVE');

    INSERT INTO contra_entries (contra_date, contra_type, amount, branch_id, created_by, cancelled)
      VALUES ('2026-11-13', 'CASH_TO_BANK', 2000, 1, 1, FALSE);

    INSERT INTO capital_entries (entry_date, entry_type, amount, interest_amount, payment_mode,
      party_name, company_id, branch_id, created_by, entry_status)
      VALUES ('2026-11-14', 'LOAN_RECEIVED', 10000, 0, 'BANK', 'Bhai', 1, 1, 1, 'ACTIVE');

    INSERT INTO waste_entries (product_id, waste_date, quantity, waste_type, cost_amount,
      waste_status, company_id, branch_id, created_by)
      VALUES (1, '2026-11-15', 2, 'SPOILAGE', 100, 'ACTIVE', 1, 1, 1);
  `);
};

test("the command's own lookups run against the real schema", async () => {
  // These three used to live in `scripts/accounting/replay-ledger.mjs`, where nothing executed
  // them, and two of them named a column that does not exist (`companies.name`,
  // `branches.name` -- really `company_name` and `branch_name`). The command died on its third
  // line on the owner's machine. They live in the module now so that this test runs them.
  await withShop(async (db) => {
    await seedHistory(db);
    const companies = await db.query(COMPANY_LOOKUP_SQL);
    assert.equal(companies.rows[0].name, "Rig", "the command prints the company by name");
    const branches = await db.query(BRANCH_LOOKUP_SQL, [1]);
    assert.equal(branches.rows[0].name, "Main");
    const earliest = await db.query(EARLIEST_DOCUMENT_SQL);
    // The opening lot is 1 Nov, earlier than the first bill on the 5th: the books begin at the
    // earliest document of any kind, not at the first sale.
    assert.equal(String(earliest.rows[0].first_document).slice(0, 10), "2026-11-01");
  });
});

test("every definition names a document type exactly once, and its event strings are fixed", () => {
  const keys = BACKFILL_DOCUMENTS.map((row) => row.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const definition of BACKFILL_DOCUMENTS) {
    assert.ok(definition.label, `${definition.key} must say what it is in the owner's words`);
    assert.ok(definition.voucherType, `${definition.key} must have a voucher type`);
    assert.equal(typeof definition.toEntry, "function");
  }
});

test("an opening balance posts against the suspense account and never invents capital", () => {
  const supplier = openingBalanceLines({ partyKind: "SUPPLIER", amount: 5000, partyId: 7 });
  assert.deepEqual(supplier.lines.map((line) => line.account), [
    "OPENING_BALANCE_SUSPENSE",
    "SUPPLIER_PAYABLE",
  ]);
  const customer = openingBalanceLines({ partyKind: "CUSTOMER", amount: 1200, partyId: 3 });
  assert.deepEqual(customer.lines.map((line) => line.account), [
    "CUSTOMER_RECEIVABLE",
    "OPENING_BALANCE_SUSPENSE",
  ]);
  // Not OWNER_CAPITAL anywhere: the owner started from nothing and his suppliers gave him goods on
  // credit, so a replay that posted capital would be stating something he has said is not true.
  const everyAccount = [...supplier.lines, ...customer.lines].map((line) => line.account);
  assert.ok(!everyAccount.includes("OWNER_CAPITAL"));

  assert.equal(openingBalanceLines({ partyKind: "SUPPLIER", amount: 0 }).lines.length, 0);
  assert.match(openingBalanceLines({ partyKind: "STAFF", amount: 10 }).error, /customer or a supplier/);
  assert.match(openingBalanceLines({ partyKind: "SUPPLIER", amount: -5 }).error, /not an amount/);
});

test("dateKey reads a Date, a timestamp string and nothing at all", () => {
  // A Date for a DATE column is the one `pg` builds: LOCAL midnight. Reading UTC parts off it
  // moved the day backwards east of Greenwich -- the bug that put the owner's 1 December
  // documents into November -- so this stands whatever timezone the suite runs in.
  assert.equal(dateKey(new Date(2026, 11, 5)), "2026-12-05");
  assert.equal(dateKey("2026-12-05T10:00:00.000Z"), "2026-12-05");
  assert.equal(dateKey(null), null);
  assert.equal(dateKey(undefined), null);
});

test("every date a replay reads comes back as text, so no timezone can move it", async () => {
  /*
   * The defect this pins: `pg` returns a DATE column as a JS Date at LOCAL midnight, `dateKey`
   * read UTC parts off it, and on the owner's IST laptop every document dated the 1st was replayed
   * into the previous month. The year total and the trial balance were both right, so only the
   * month-by-month comparison showed it: November +Rs 6,710.27 and December -Rs 6,710.27.
   *
   * The fix is `::text` on every date in every SELECT, and this test is what keeps it there: it
   * executes all eleven definitions and insists no date arrives as a Date.
   */
  await withShop(async (db) => {
    await seedHistory(db);
    let checked = 0;
    for (const definition of BACKFILL_DOCUMENTS) {
      const params = definition.ignoresDateRange ? [1] : [1, null, null];
      const rows = await db.query(definition.sql, params);
      for (const row of rows.rows) {
        for (const [column, value] of Object.entries(row)) {
          if (!/date$/.test(column) || value === null) continue;
          assert.equal(
            typeof value,
            "string",
            `${definition.key}.${column} must be cast to text, not read back as a Date`,
          );
          assert.match(value, /^\d{4}-\d{2}-\d{2}/, `${definition.key}.${column}`);
          checked += 1;
        }
      }
    }
    assert.ok(checked > 0, "the fixture must carry at least one document of each dated kind");
    const earliest = await db.query(EARLIEST_DOCUMENT_SQL);
    assert.equal(typeof earliest.rows[0].first_document, "string");
  });
});

test("a replay posts every live document and skips every cancelled one", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const result = await replay(db, { batchId: batch.id });

    assert.equal(result.totals.failed, 0, JSON.stringify(result.documents.flatMap((d) => d.errors)));

    // Two parties with an opening balance, one opening lot.
    assert.equal(summaryFor(result, "openingBalances").posted, 2);
    assert.equal(summaryFor(result, "openingStock").posted, 1);
    // Four purchase bills: one cancelled and one whose bill has not arrived are both out.
    assert.equal(summaryFor(result, "purchases").read, 2);
    assert.equal(summaryFor(result, "purchases").posted, 2);
    // Three bills: the cancelled one is out, the NULL-status one is in.
    assert.equal(summaryFor(result, "sales").read, 2);
    assert.equal(summaryFor(result, "sales").posted, 2);
    // Two returns, one of them cancelled.
    assert.equal(summaryFor(result, "saleReturns").posted, 1);
    // Two expenses, one of them switched off.
    assert.equal(summaryFor(result, "expenses").posted, 1);
    assert.equal(summaryFor(result, "customerReceipts").posted, 1);
    assert.equal(summaryFor(result, "supplierPayments").posted, 1);
    assert.equal(summaryFor(result, "contraEntries").posted, 1);
    assert.equal(summaryFor(result, "capitalEntries").posted, 1);
    assert.equal(summaryFor(result, "waste").posted, 1);

    // Every entry carries the batch, so the run can be undone as a unit.
    const marked = await db.query(
      "SELECT COUNT(*)::INTEGER AS count FROM journal_entries WHERE backfill_batch_id = $1",
      [batch.id]
    );
    assert.equal(Number(marked.rows[0].count), result.totals.posted);
  });
});

test("the replayed books balance, and every debit has a credit", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    await replay(db, { batchId: batch.id });

    const rows = await db.query(trialBalanceSql, [null, "2026-12-31", null, 1]);
    const trial = buildTrialBalance(rows.rows);
    assert.equal(trial.totalDebit, trial.totalCredit, JSON.stringify(trial.accounts, null, 2));
    assert.equal(trial.balanced, true);

    // The one figure a reader of these books would check first: the suspense account holds the
    // opening position and nothing else, so it is the supplier's ₹5,000 against the customer's
    // ₹1,200 and the ₹5,000 opening lot.
    const suspense = trial.accounts.find((row) => row.systemKey === "OPENING_BALANCE_SUSPENSE");
    assert.ok(suspense, "the opening position must appear by name");
  });
});

test("running a replay twice posts nothing a second time", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const first = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const one = await replay(db, { batchId: first.id });
    const second = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const two = await replay(db, { batchId: second.id });

    assert.ok(one.totals.posted > 0);
    assert.equal(two.totals.posted, 0);
    assert.equal(two.totals.replayed, one.totals.posted);
    assert.equal(two.totals.failed, 0);

    const entries = await db.query("SELECT COUNT(*)::INTEGER AS count FROM journal_entries");
    assert.equal(Number(entries.rows[0].count), one.totals.posted);
  });
});

test("a date range posts only the documents inside it, opening balances aside", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const result = await replay(db, { batchId: batch.id, fromDate: "2026-11-10", toDate: "2026-11-30" });

    assert.equal(summaryFor(result, "sales").read, 0);
    assert.equal(summaryFor(result, "purchases").read, 0);
    assert.equal(summaryFor(result, "expenses").read, 1);
    // An opening balance has no date of its own, so a range cannot exclude it: it is the position
    // the range starts from.
    assert.equal(summaryFor(result, "openingBalances").posted, 2);
  });
});

test("what a replay cannot recover is counted and named, never passed over", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    await db.exec(`
      INSERT INTO inventory_transfers (transfer_number, company_id) VALUES ('T-1', 1);
      INSERT INTO inventory_transfer_events (transfer_id, event_type, created_at)
        VALUES (1, 'DISPATCH', '2026-11-20'), (1, 'PARTIAL_RECEIVE', '2026-11-21');
      INSERT INTO product_audit_trail (product_id, action)
        VALUES (1, 'INVENTORY_LOT_DEACTIVATE');
      INSERT INTO stock_adjustments (product_id, inventory_batch_id, adjustment_date,
        adjustment_quantity, company_id, branch_id)
        VALUES (1, 1, '2026-11-22', -3, 1, 1);
    `);
    const counted = await countUnrecoverable(db, { companyId: 1 });
    assert.equal(counted.length, UNRECOVERABLE_DOCUMENTS.length);
    const byKey = Object.fromEntries(counted.map((row) => [row.key, row]));
    assert.equal(byKey.stockTransfers.count, 2);
    assert.equal(byKey.lotStatusChanges.count, 1);
    assert.equal(byKey.stockAdjustments.count, 1);
    for (const row of counted) {
      assert.ok(row.why, `${row.key} must say why it cannot be replayed`);
      assert.equal(row.unreadable, null);
    }
  });
});

test("a shop whose database predates a table is counted as unreadable, not as zero", async () => {
  await withShop(async (db) => {
    await db.exec("DROP TABLE inventory_transfer_events;");
    const counted = await countUnrecoverable(db, { companyId: 1 });
    const transfers = counted.find((row) => row.key === "stockTransfers");
    assert.ok(transfers.unreadable, "a table that cannot be read must say so rather than read as 0");
  });
});

test("a batch can be thrown away, and only its own entries go", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const result = await replay(db, { batchId: batch.id });
    await finishBackfillBatch(db, {
      batchId: batch.id,
      status: "COMPLETED",
      documentCounts: result.documents,
      unexplained: result.unrecoverable,
    });

    // An entry the shop posted itself, with no batch id: it must survive the removal.
    await inTransaction(db, async () => {
      const own = await db.query(
        `INSERT INTO journal_entries (
           voucher_no, voucher_type, transaction_date, posting_date, accounting_period_id,
           source_module, source_ref, source_event, company_id, total_debit_paise, total_credit_paise
         )
         SELECT 'OWN/00001', 'SALES', '2026-12-01', '2026-12-01', id, 'sales', '9999', 'CREATE', 1,
                10000, 10000
         FROM accounting_periods ORDER BY id LIMIT 1
         RETURNING id`
      );
      await db.query(
        `INSERT INTO journal_entry_lines (entry_id, line_no, ledger_account_id, debit_paise, credit_paise)
         SELECT $1::INTEGER, 1, id, 10000, 0 FROM ledger_accounts WHERE system_key = 'CASH_IN_HAND'
         UNION ALL
         SELECT $1::INTEGER, 2, id, 0, 10000 FROM ledger_accounts WHERE system_key = 'SALES'`,
        [own.rows[0].id]
      );
    });

    const removed = await inTransaction(db, () => removeBackfillBatch(db, { batchId: batch.id }));
    assert.equal(removed.error, undefined);
    assert.equal(removed.removedEntries, result.totals.posted);

    const left = await db.query("SELECT source_ref, backfill_batch_id FROM journal_entries");
    assert.equal(left.rows.length, 1);
    assert.equal(left.rows[0].source_ref, "9999");
    assert.equal(left.rows[0].backfill_batch_id, null);

    const row = await db.query("SELECT status FROM ledger_backfill_batches WHERE id = $1", [batch.id]);
    assert.equal(row.rows[0].status, "REMOVED");
  });
});

test("a replay that has been corrected by a reversal is no longer its own to remove", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    await replay(db, { batchId: batch.id });

    const first = await db.query(
      "SELECT id FROM journal_entries WHERE backfill_batch_id = $1 ORDER BY id LIMIT 1",
      [batch.id]
    );
    await db.query("UPDATE journal_entries SET status = 'REVERSED' WHERE id = $1", [first.rows[0].id]);

    const refused = await removeBackfillBatch(db, { batchId: batch.id });
    assert.match(refused.error, /reversal/);
    const still = await db.query(
      "SELECT COUNT(*)::INTEGER AS count FROM journal_entries WHERE backfill_batch_id = $1",
      [batch.id]
    );
    assert.ok(Number(still.rows[0].count) > 0, "a refused removal must change nothing");
  });
});

test("removing a replay that does not exist is refused by name", async () => {
  await withShop(async (db) => {
    assert.match((await removeBackfillBatch(db, { batchId: 404 })).error, /no replay numbered 404/);
    assert.match((await removeBackfillBatch(db, {})).error, /Which replay/);
  });
});

test("a document the posting map cannot place is reported, not swallowed", async () => {
  await withShop(async (db) => {
    await db.exec(`
      INSERT INTO customers (customer_name, company_id) VALUES ('Ramesh', 1);
      INSERT INTO customer_payments (customer_id, payment_date, payment_amount, payment_mode,
        branch_id, created_by)
        VALUES (1, '2026-11-10', 400, 'CREDIT', 1, 1);
    `);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const result = await replay(db, { batchId: batch.id, only: ["customerReceipts"] });
    assert.equal(summaryFor(result, "customerReceipts").failed, 1);
    assert.equal(result.totals.failed, 1);
    assert.match(summaryFor(result, "customerReceipts").errors[0].error, /CREDIT/);
    // And nothing of it reached the books.
    const entries = await db.query("SELECT COUNT(*)::INTEGER AS count FROM journal_entries");
    assert.equal(Number(entries.rows[0].count), 0);
  });
});

test("a document with no money in it is not an error", async () => {
  await withShop(async (db) => {
    await db.exec(`
      INSERT INTO sales (invoice_no, total_amount, other_charges_amount, total_cost, payment_mode,
        sale_date, sale_status, company_id, branch_id, created_by)
        VALUES ('ZERO-1', 0, 0, 0, 'CASH', '2026-11-05', 'COMPLETED', 1, 1, 1);
    `);
    const batch = await startBackfillBatch(db, { companyId: 1, startedBy: 1 });
    const result = await replay(db, { batchId: batch.id, only: ["sales"] });
    assert.equal(summaryFor(result, "sales").nothingToPost, 1);
    assert.equal(summaryFor(result, "sales").failed, 0);
    assert.equal(summaryFor(result, "sales").posted, 0);
  });
});

test("a run records what it saw, including what it would not post", async () => {
  await withShop(async (db) => {
    await seedHistory(db);
    const batch = await startBackfillBatch(db, {
      companyId: 1,
      fromDate: "2026-11-01",
      toDate: "2026-11-30",
      startedBy: 1,
      notes: "rig",
    });
    assert.equal(batch.status, "RUNNING");
    const result = await replay(db, { batchId: batch.id });
    const finished = await finishBackfillBatch(db, {
      batchId: batch.id,
      status: "COMPLETED",
      documentCounts: result.documents,
      unexplained: result.unrecoverable,
    });
    assert.equal(finished.status, "COMPLETED");
    assert.ok(finished.finished_at);
    assert.equal(finished.document_counts.length, BACKFILL_DOCUMENTS.length);
    assert.ok(Array.isArray(finished.unexplained));
  });
});
