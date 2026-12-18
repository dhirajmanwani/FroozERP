"use strict";

/**
 * The posting engine, proved against a real Postgres (PGlite) with migration 040 applied as it
 * ships -- the file itself, not a hand-written copy of it. A copy would let the schema the
 * tests trust drift away from the schema the cloud gets, which is the exact shape of the two
 * outages this repository already has on record.
 *
 * What each test here is guarding, in the audit's words:
 *
 * - the ledger has no ledger today, so the first thing to prove is that an entry cannot exist
 *   unbalanced -- in the module AND at COMMIT, because a test can be skipped and a trigger cannot
 * - ~15 money routes have no idempotency, so a replayed document must post once and only once
 * - past figures are restatable today, so a closed period must refuse a posting outright
 * - local money is float, so every stored amount must be whole paise
 * - a posted entry is never edited: the only correction is the opposite entry, linked both ways
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const {
  POSTING_CODES,
  ensureAccountingPeriod,
  financialYearOf,
  periodOf,
  postJournalEntry,
  readJournalLines,
  reverseJournalEntry,
  toPaise,
  toRupees,
} = require("./ledgerPosting");
const { LEDGER_ACCOUNTS, LEDGER_ACCOUNT_GROUPS, SYSTEM_ACCOUNT_KEYS } = require("./ledgerChart");

const ACCOUNT_BY_KEY = new Map(LEDGER_ACCOUNTS.map((account) => [account.system_key, account]));

// Every migration that defines part of the chart, in run order. A later migration may only add
// to it: 040 is applied, so it is never edited, and an account added to backend/ledgerChart.js
// has to arrive through one of these or the assertions below fail.
const CHART_MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  // 042 is not a chart migration, but it adds a column `postJournalEntry` writes
  // (`backfill_batch_id`), so a rig that leaves it out tests a schema the product does not have.
  "042_ledger_backfill.sql",
  // 043 adds the two accounts a counted drawer can differ into, and the cash_sessions table.
  "043_cash_sessions.sql",
  "047_fixed_assets.sql",
  "048_gst.sql",
];
const MIGRATION_SQL = CHART_MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

// The few operational tables migration 040 points at. Only the columns the foreign keys need.
const SUPPORTING_SCHEMA = `
  CREATE TABLE companies (id SERIAL PRIMARY KEY, name VARCHAR(120));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120));
  INSERT INTO companies (id, name) VALUES (1, 'THE PEP');
  INSERT INTO branches (id, company_id, name) VALUES (1, 1, 'Main shop');
  INSERT INTO users (id, username) VALUES (1, 'owner');
`;

const COMPANY = 1;
const BRANCH = 1;
const DAY = "2026-12-16";

const withLedger = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(SUPPORTING_SCHEMA);
    await db.exec(MIGRATION_SQL);
    return await run(db);
  } finally {
    await db.close();
  }
};

/**
 * Every posting runs inside a transaction, because the real caller's does: the entry must commit
 * with the document it describes or not at all, and the balance trigger is deferred to that commit.
 * Statement by statement, outside a transaction, the trigger would fire on the entry row before its
 * lines exist -- which is exactly what it is there to catch.
 */
const inTransaction = async (db, run) => {
  await db.exec("BEGIN");
  try {
    const result = await run();
    await db.exec("COMMIT");
    return result;
  } catch (error) {
    await db.exec("ROLLBACK").catch(() => {});
    throw error;
  }
};

/** A sale of 1,234.56 taken in cash: one debit, one credit, in paise. */
const cashSaleLines = (amountPaise = 123456) => [
  { account: "CASH_IN_HAND", debit_paise: amountPaise },
  { account: "SALES", credit_paise: amountPaise },
];

const postCashSale = (db, overrides = {}) =>
  inTransaction(db, () => postJournalEntry(db, {
    companyId: COMPANY,
    branchId: BRANCH,
    voucherType: "SALES",
    transactionDate: DAY,
    sourceModule: "sales",
    sourceRef: "901",
    narration: "Bill 161226-001",
    createdBy: 1,
    lines: cashSaleLines(),
    ...overrides,
  }));

test("rupees become whole paise at the one boundary", () => {
  assert.equal(toPaise("1234.56"), 123456);
  assert.equal(toPaise(0.1 + 0.2), 30, "the float that made the ledger integer in the first place");
  assert.equal(toPaise("1234.565"), 123457, "a half paise rounds, it does not reach the column");
  assert.equal(toPaise("abc"), null, "a figure that is not a figure is not silently zero");
  assert.equal(toRupees(123456), 1234.56);
});

test("the financial year is April to March, and a period is one month inside it", () => {
  assert.deepEqual(financialYearOf("2026-12-16"), {
    label: "2026-27",
    startDate: "2026-04-01",
    endDate: "2027-03-31",
  });
  assert.equal(financialYearOf("2027-03-31").label, "2026-27", "March is still the old year");
  assert.equal(financialYearOf("2027-04-01").label, "2027-28", "April starts the new one");
  const february = periodOf("2028-02-10");
  assert.equal(february.code, "2028-02");
  assert.equal(february.endDate, "2028-02-29", "a leap February ends on the 29th");
  assert.equal(periodOf("2026-02-10").endDate, "2026-02-28");
  assert.equal(periodOf("not a date"), null);
});

test("lines are refused unless every one of them is a single whole-paise side", () => {
  assert.match(readJournalLines([{ account: "CASH_IN_HAND", debit_paise: 100 }]).error, /at least two lines/);
  assert.match(
    readJournalLines([
      { account: "", debit_paise: 100 },
      { account: "SALES", credit_paise: 100 },
    ]).error,
    /names no account/
  );
  assert.match(
    readJournalLines([
      { account: "CASH_IN_HAND", debit_paise: 100.5 },
      { account: "SALES", credit_paise: 100.5 },
    ]).error,
    /whole paise/
  );
  assert.match(
    readJournalLines([
      { account: "CASH_IN_HAND", debit_paise: 100, credit_paise: 100 },
      { account: "SALES", credit_paise: 100 },
    ]).error,
    /either a debit or a credit/
  );
  assert.match(
    readJournalLines([
      { account: "CASH_IN_HAND", debit_paise: 100 },
      { account: "SALES", credit_paise: 90 },
    ]).error,
    /does not balance/
  );
  assert.match(
    readJournalLines([
      { account: "CASH_IN_HAND", debit_paise: 0 },
      { account: "SALES", credit_paise: 0 },
    ]).error,
    /either a debit or a credit/
  );
  const read = readJournalLines(cashSaleLines());
  assert.equal(read.debitTotal, 123456);
  assert.equal(read.creditTotal, 123456);
  assert.deepEqual(read.lines.map((line) => line.line_no), [1, 2]);
});

test("the migration seeds the whole chart of accounts, and the module and the SQL cannot drift", async () => {
  await withLedger(async (db) => {
    const groups = await db.query("SELECT group_code FROM ledger_account_groups ORDER BY group_code");
    assert.deepEqual(
      groups.rows.map((row) => row.group_code).sort(),
      LEDGER_ACCOUNT_GROUPS.map((group) => group.code).sort(),
      "every group the module defines is seeded"
    );
    const accounts = await db.query(
      "SELECT system_key, account_code, account_name, group_code, system_locked FROM ledger_accounts ORDER BY account_code"
    );
    assert.equal(accounts.rows.length, SYSTEM_ACCOUNT_KEYS.length);
    for (const row of accounts.rows) {
      const defined = ACCOUNT_BY_KEY.get(row.system_key);
      assert.ok(defined, `${row.system_key} is seeded but the module does not define it`);
      assert.equal(row.account_code, defined.code, `${row.system_key} has a different code in the SQL`);
      assert.equal(row.group_code, defined.group_code, `${row.system_key} sits in a different group in the SQL`);
      assert.equal(row.account_name, defined.name, `${row.system_key} is named differently in the SQL`);
      assert.equal(row.system_locked, true, "a seeded account is locked: it cannot be deleted or reclassified");
    }
    const settings = await db.query("SELECT company_id, posting_enabled FROM accounting_settings");
    assert.equal(settings.rows.length, 1, "one settings row per company");
    assert.equal(settings.rows[0].posting_enabled, false, "posting starts off: Phase 2b writes nothing");
  });
});

test("the migration replays whole without error, as every run of the runner does", async () => {
  await withLedger(async (db) => {
    await db.exec(MIGRATION_SQL);
    await db.exec(MIGRATION_SQL);
    const accounts = await db.query("SELECT COUNT(*)::int AS n FROM ledger_accounts");
    assert.equal(accounts.rows[0].n, SYSTEM_ACCOUNT_KEYS.length, "a replay does not seed the chart twice");
    const settings = await db.query("SELECT COUNT(*)::int AS n FROM accounting_settings");
    assert.equal(settings.rows[0].n, 1);
  });
});

test("a balanced entry posts, with a voucher number, a period and integer paise", async () => {
  await withLedger(async (db) => {
    const result = await postCashSale(db);
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.replayed, false);
    assert.equal(result.entry.voucher_no, "2026-12/00001", "numbered inside its period, not invented in a SELECT list");
    assert.equal(result.entry.status, "POSTED");
    assert.equal(String(result.entry.total_debit_paise), "123456");
    assert.equal(String(result.entry.total_credit_paise), "123456");
    assert.equal(result.lines.length, 2);
    for (const line of result.lines) {
      assert.ok(Number.isInteger(Number(line.debit_paise)) && Number.isInteger(Number(line.credit_paise)));
    }

    const period = await db.query("SELECT period_code, financial_year, status FROM accounting_periods");
    assert.deepEqual(period.rows, [{ period_code: "2026-12", financial_year: "2026-27", status: "OPEN" }]);

    const totals = await db.query(
      "SELECT SUM(debit_paise)::bigint AS d, SUM(credit_paise)::bigint AS c FROM journal_entry_lines"
    );
    assert.equal(String(totals.rows[0].d), String(totals.rows[0].c), "the books balance");

    const second = await postCashSale(db, { sourceRef: "902" });
    assert.equal(second.entry.voucher_no, "2026-12/00002", "the next voucher in the same month");
  });
});

test("a document posts once: a replayed push gets the entry that is already there", async () => {
  await withLedger(async (db) => {
    const first = await postCashSale(db, { idempotencyKey: "op-7" });
    const replay = await postCashSale(db, { idempotencyKey: "op-7" });
    assert.equal(replay.replayed, true, "a resent sync push is answered, not posted again");
    assert.equal(replay.entry.id, first.entry.id);
    assert.equal(replay.lines.length, 2);
    const count = await db.query("SELECT COUNT(*)::int AS n FROM journal_entries");
    assert.equal(count.rows[0].n, 1, "no second entry for the same document");

    // A different event on the same document is a different entry, which is how a cancellation
    // posts against a bill that has already posted.
    const cancel = await inTransaction(db, () => postJournalEntry(db, {
      companyId: COMPANY,
      branchId: BRANCH,
      voucherType: "SALES",
      transactionDate: DAY,
      sourceModule: "sales",
      sourceRef: "901",
      sourceEvent: "CANCEL",
      lines: [
        { account: "SALES", debit_paise: 123456 },
        { account: "CASH_IN_HAND", credit_paise: 123456 },
      ],
    }));
    assert.equal(cancel.replayed, false);
    assert.notEqual(cancel.entry.id, first.entry.id);
  });
});

test("the database itself refuses an unbalanced entry at COMMIT, whatever the code does", async () => {
  await withLedger(async (db) => {
    // Going round the module on purpose: this is the belt the trigger is the braces for. The entry
    // is posted properly and a line is then taken away inside the same transaction, so at COMMIT the
    // books no longer add up. The deferred trigger must refuse the whole transaction.
    await db.exec("BEGIN");
    const posted = await postJournalEntry(db, {
      companyId: COMPANY,
      branchId: BRANCH,
      voucherType: "SALES",
      transactionDate: DAY,
      sourceModule: "sales",
      sourceRef: "910",
      lines: cashSaleLines(),
    });
    assert.equal(posted.error, undefined, posted.error);
    await db.query("DELETE FROM journal_entry_lines WHERE entry_id = $1 AND line_no = 2", [posted.entry.id]);
    await assert.rejects(() => db.exec("COMMIT"), /does not balance/i, "an unbalanced entry cannot be committed");
    await db.exec("ROLLBACK").catch(() => {});

    assert.equal(
      (await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n,
      0,
      "the refusal takes the whole entry with it, it does not leave a header behind"
    );

    // And an entry with no lines at all is refused the same way, by the same trigger.
    await db.exec("BEGIN");
    const empty = await postJournalEntry(db, {
      companyId: COMPANY,
      branchId: BRANCH,
      voucherType: "SALES",
      transactionDate: DAY,
      sourceModule: "sales",
      sourceRef: "911",
      lines: cashSaleLines(),
    });
    await db.query("DELETE FROM journal_entry_lines WHERE entry_id = $1", [empty.entry.id]);
    await assert.rejects(() => db.exec("COMMIT"), /has no lines/i);
    await db.exec("ROLLBACK").catch(() => {});
  });
});

test("a line must carry exactly one side in the database too", async () => {
  await withLedger(async (db) => {
    const posted = await postCashSale(db);
    await assert.rejects(
      () =>
        db.query(
          `INSERT INTO journal_entry_lines (entry_id, line_no, ledger_account_id, debit_paise, credit_paise)
           VALUES ($1, 3, (SELECT id FROM ledger_accounts WHERE system_key = 'SALES'), 100, 100)`,
          [posted.entry.id]
        ),
      /journal_entry_lines_one_side|constraint/i
    );
  });
});

test("a period that is not open refuses a posting, with no flag to force it", async () => {
  await withLedger(async (db) => {
    await postCashSale(db);
    await db.query("UPDATE accounting_periods SET status = 'CLOSED' WHERE period_code = '2026-12'");
    const refused = await postCashSale(db, { sourceRef: "903" });
    assert.equal(refused.code, POSTING_CODES.PERIOD_NOT_OPEN);
    assert.match(refused.error, /closed/);
    assert.match(refused.error, /current month/, "it says what to do instead");
    const count = await db.query("SELECT COUNT(*)::int AS n FROM journal_entries");
    assert.equal(count.rows[0].n, 1, "nothing was written into the closed month");

    // A locked period is refused the same way, and the next month opens on its own first use.
    await db.query("UPDATE accounting_periods SET status = 'LOCKED' WHERE period_code = '2026-12'");
    assert.equal((await postCashSale(db, { sourceRef: "904" })).code, POSTING_CODES.PERIOD_NOT_OPEN);
    const january = await postCashSale(db, { sourceRef: "905", transactionDate: "2027-01-04" });
    assert.equal(january.error, undefined, january.error);
    assert.equal(january.entry.voucher_no, "2027-01/00001");
  });
});

test("ensureAccountingPeriod creates a month once and answers with it after that", async () => {
  await withLedger(async (db) => {
    const first = await ensureAccountingPeriod(db, { companyId: COMPANY, transactionDate: DAY });
    const again = await ensureAccountingPeriod(db, { companyId: COMPANY, transactionDate: "2026-12-29" });
    assert.equal(first.periodId, again.periodId, "the same month is not created twice");
    assert.equal(first.period.financialYear, "2026-27");
    const bad = await ensureAccountingPeriod(db, { companyId: COMPANY, transactionDate: "oops" });
    assert.match(bad.error, /not a date/);
  });
});

test("an account the chart cannot name is refused, not posted to a guess", async () => {
  await withLedger(async (db) => {
    const refused = await postCashSale(db, {
      lines: [
        { account: "CASH_IN_HAND", debit_paise: 100 },
        { account: "MYSTERY_ACCOUNT", credit_paise: 100 },
      ],
    });
    assert.equal(refused.code, POSTING_CODES.UNKNOWN_ACCOUNT);
    assert.match(refused.error, /MYSTERY_ACCOUNT/);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n, 0);
  });
});

test("an unbalanced or empty entry is refused before anything is written", async () => {
  await withLedger(async (db) => {
    const unbalanced = await postCashSale(db, {
      lines: [
        { account: "CASH_IN_HAND", debit_paise: 100 },
        { account: "SALES", credit_paise: 90 },
      ],
    });
    assert.equal(unbalanced.code, POSTING_CODES.UNBALANCED);
    const nothing = await postCashSale(db, {
      lines: [
        { account: "CASH_IN_HAND", debit_paise: 0 },
        { account: "SALES", credit_paise: 0 },
      ],
    });
    assert.equal(nothing.code, POSTING_CODES.INVALID_LINES);
    const nameless = await postCashSale(db, { voucherType: null });
    assert.equal(nameless.code, POSTING_CODES.INVALID_LINES);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n, 0);
  });
});

test("a correction is the opposite entry, in today's month, linked both ways", async () => {
  await withLedger(async (db) => {
    const posted = await postCashSale(db);
    const reversal = await inTransaction(db, () =>
      reverseJournalEntry(db, {
        entryId: posted.entry.id,
        reason: "Bill cancelled",
        createdBy: 1,
        transactionDate: "2027-01-04",
      })
    );
    assert.equal(reversal.error, undefined, reversal.error);
    assert.equal(reversal.entry.transaction_date.toISOString().slice(0, 10), "2027-01-04", "dated the day it is made");
    assert.equal(reversal.entry.source_event, "REVERSE:CREATE");
    assert.equal(reversal.entry.reversal_of_entry_id, posted.entry.id);

    const original = await db.query("SELECT status, reversed_by_entry_id FROM journal_entries WHERE id = $1", [
      posted.entry.id,
    ]);
    assert.equal(original.rows[0].status, "REVERSED");
    assert.equal(original.rows[0].reversed_by_entry_id, reversal.entry.id, "linked both ways");

    const sides = await db.query(
      `SELECT a.system_key, l.debit_paise, l.credit_paise
       FROM journal_entry_lines l JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE l.entry_id = $1 ORDER BY l.line_no`,
      [reversal.entry.id]
    );
    assert.deepEqual(
      sides.rows.map((row) => [row.system_key, String(row.debit_paise), String(row.credit_paise)]),
      [
        ["CASH_IN_HAND", "0", "123456"],
        ["SALES", "123456", "0"],
      ],
      "every side is the other way round"
    );

    const net = await db.query(
      "SELECT SUM(debit_paise)::bigint AS d, SUM(credit_paise)::bigint AS c FROM journal_entry_lines"
    );
    assert.equal(String(net.rows[0].d), String(net.rows[0].c));

    const twice = await inTransaction(db, () =>
      reverseJournalEntry(db, { entryId: posted.entry.id, reason: "again" })
    );
    assert.equal(twice.code, POSTING_CODES.ALREADY_REVERSED);
    const missing = await inTransaction(db, () =>
      reverseJournalEntry(db, { entryId: 9999, reason: "whatever" })
    );
    assert.equal(missing.code, POSTING_CODES.NOT_FOUND);
    const unexplained = await inTransaction(db, () => reverseJournalEntry(db, { entryId: posted.entry.id }));
    assert.match(unexplained.error, /why/, "a correction without a reason is not a correction");
  });
});

test("the original entry is never edited or deleted to correct it", async () => {
  await withLedger(async (db) => {
    const posted = await postCashSale(db);
    await inTransaction(db, () => reverseJournalEntry(db, { entryId: posted.entry.id, reason: "Bill cancelled" }));
    const lines = await db.query(
      "SELECT debit_paise, credit_paise FROM journal_entry_lines WHERE entry_id = $1 ORDER BY line_no",
      [posted.entry.id]
    );
    assert.deepEqual(
      lines.rows.map((row) => [String(row.debit_paise), String(row.credit_paise)]),
      [
        ["123456", "0"],
        ["0", "123456"],
      ],
      "the entry that was posted still says exactly what it said"
    );
  });
});
