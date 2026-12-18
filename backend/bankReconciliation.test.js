"use strict";

/**
 * Ticking the bank statement against the books, proved against the real migrations in PGlite.
 *
 * What these tests are guarding:
 *
 * - the arithmetic: books balance less what has not cleared is what the bank should be showing,
 *   and the difference from the statement is never rounded away or shown as agreement
 * - "nobody has typed what the bank says" is null, never a difference of zero
 * - a mark is beside the line, never on it: unticking changes no reported figure
 * - only a BANK line can be ticked, because a cash line cannot appear on a bank statement
 * - a reversal pair stays on the list as the two lines it is, and nets to nothing
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  BANK_RECONCILIATION_CODES,
  listBankReconciliations,
  markLineCleared,
  readBankReconciliation,
  saveBankReconciliation,
  unmarkLineCleared,
} = require("./bankReconciliation");
const { postJournalEntry, reverseJournalEntry } = require("./ledgerPosting");

const MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "044_payment_settlements.sql",
  "045_bank_reconciliation.sql",
];
const MIGRATION_SQL = MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

const SUPPORTING_SCHEMA = `
  CREATE TABLE companies (id SERIAL PRIMARY KEY, company_name VARCHAR(120));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, branch_name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120), full_name VARCHAR(160));
  INSERT INTO companies (id, company_name) VALUES (1, 'THE PEP');
  INSERT INTO branches (id, company_id, branch_name) VALUES (1, 1, 'Main shop');
  INSERT INTO users (id, username, full_name) VALUES (1, 'owner', 'Owner');
`;

const COMPANY = 1;
const BRANCH = 1;
const DAY = "2026-12-18";

const withShop = async (run) => {
  const db = new PGlite();
  try {
    await db.exec(SUPPORTING_SCHEMA);
    await db.exec(MIGRATION_SQL);
    await db.exec(`
      INSERT INTO accounting_settings (company_id, posting_enabled) VALUES (1, TRUE)
      ON CONFLICT (company_id) DO UPDATE SET posting_enabled = TRUE;
    `);
    return await run(db);
  } finally {
    await db.close();
  }
};

const inTransaction = async (db, run) => {
  await db.exec("BEGIN");
  try {
    const result = await run();
    await db.exec("COMMIT");
    return result;
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
};

/** Money into (positive) or out of (negative) the bank. */
const postBank = (db, { day = DAY, rupees, other = "CASH_IN_HAND", ref, event = "CREATE" }) =>
  inTransaction(db, () =>
    postJournalEntry(db, {
      companyId: COMPANY,
      branchId: BRANCH,
      voucherType: "CONTRA",
      transactionDate: day,
      sourceModule: "contra_entries",
      sourceRef: ref,
      sourceEvent: event,
      createdBy: 1,
      lines: rupees >= 0
        ? [{ account: "BANK", debit_paise: Math.round(rupees * 100) }, { account: other, credit_paise: Math.round(rupees * 100) }]
        : [{ account: other, debit_paise: Math.round(-rupees * 100) }, { account: "BANK", credit_paise: Math.round(-rupees * 100) }],
    })
  );

const bankLineOf = async (db, entryId) => {
  const row = await db.query(
    `SELECT jel.id FROM journal_entry_lines jel
     JOIN ledger_accounts la ON la.id = jel.ledger_account_id
     WHERE jel.entry_id = $1 AND la.system_key = 'BANK'`,
    [entryId]
  );
  return row.rows[0].id;
};

test("the books balance, what has not cleared, and what the bank should show", async () => {
  await withShop(async (db) => {
    const deposit = await postBank(db, { rupees: 10000, ref: "1" });
    const cheque = await postBank(db, { rupees: -2500, other: "SUPPLIER_PAYABLE", ref: "2" });

    let books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY });
    assert.equal(books.ledgerBalance, 7500);
    assert.equal(books.unclearedAmount, 7500, "nothing ticked yet, so everything is still to clear");
    assert.equal(books.unclearedCount, 2);
    assert.equal(books.expectedOnStatement, 0, "the bank has seen none of it");
    assert.equal(books.statementBalance, null, "nobody has typed what the bank says");
    assert.equal(books.difference, null, "which is NOT a difference of zero");
    assert.equal(books.agrees, null);

    // The deposit has appeared; the cheque has not been presented.
    await markLineCleared(db, { lineId: await bankLineOf(db, deposit.entry.id), companyId: COMPANY, userId: 1 });
    books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY, statementBalance: 10000 });
    assert.equal(books.ledgerBalance, 7500);
    assert.equal(books.unclearedAmount, -2500, "the cheque is money out that has not left yet");
    assert.equal(books.expectedOnStatement, 10000);
    assert.equal(books.difference, 0, "the statement agrees once the uncleared cheque is allowed for");
    assert.equal(books.agrees, true);

    // And a statement that does not agree says so, to the paisa.
    const off = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY, statementBalance: 9875.5 });
    assert.equal(off.difference, 124.5);
    assert.equal(off.agrees, false);
    assert.ok(cheque.entry.id);
  });
});

test("each bank line is listed as the bank would say it, in and out, with its voucher", async () => {
  await withShop(async (db) => {
    await postBank(db, { day: "2026-12-16", rupees: 5000, ref: "1" });
    await postBank(db, { day: "2026-12-17", rupees: -1200, other: "GENERAL_EXPENSES", ref: "2" });
    const books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY });
    assert.deepEqual(books.lines.map((line) => line.transactionDate), ["2026-12-16", "2026-12-17"]);
    assert.equal(books.lines[0].amountIn, 5000);
    assert.equal(books.lines[0].amountOut, 0);
    assert.equal(books.lines[1].amountOut, 1200);
    assert.equal(books.lines[1].amountIn, 0);
    assert.ok(books.lines[0].voucherNo, "a line a person has to find on a statement needs its voucher number");
    assert.equal(books.lines[0].cleared, false);
  });
});

test("a day after the statement date is not on the statement", async () => {
  await withShop(async (db) => {
    await postBank(db, { day: "2026-12-18", rupees: 1000, ref: "1" });
    await postBank(db, { day: "2026-12-19", rupees: 4000, ref: "2" });
    const books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: "2026-12-18" });
    assert.equal(books.lineCount, 1);
    assert.equal(books.ledgerBalance, 1000);
  });
});

test("unticking changes no figure, because the mark is beside the line and not on it", async () => {
  await withShop(async (db) => {
    const deposit = await postBank(db, { rupees: 3000, ref: "1" });
    const lineId = await bankLineOf(db, deposit.entry.id);
    await markLineCleared(db, { lineId, companyId: COMPANY, userId: 1 });
    const before = await db.query("SELECT debit_paise, credit_paise FROM journal_entry_lines WHERE id = $1", [lineId]);

    const removed = await unmarkLineCleared(db, { lineId });
    assert.equal(removed.removed, 1);
    const after = await db.query("SELECT debit_paise, credit_paise FROM journal_entry_lines WHERE id = $1", [lineId]);
    assert.deepEqual(after.rows[0], before.rows[0], "the ledger line itself is untouched by ticking or unticking");

    const books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY });
    assert.equal(books.ledgerBalance, 3000, "the books say the same thing either way");
    assert.equal(books.unclearedAmount, 3000);

    assert.equal((await unmarkLineCleared(db, { lineId })).error.code, BANK_RECONCILIATION_CODES.NOT_FOUND);
  });
});

test("ticking the same line twice leaves one mark, not two", async () => {
  await withShop(async (db) => {
    const deposit = await postBank(db, { rupees: 1000, ref: "1" });
    const lineId = await bankLineOf(db, deposit.entry.id);
    await markLineCleared(db, { lineId, clearedOn: "2026-12-18", companyId: COMPANY, userId: 1 });
    await markLineCleared(db, { lineId, clearedOn: "2026-12-19", companyId: COMPANY, userId: 1 });
    const marks = await db.query("SELECT cleared_on::text AS cleared_on FROM bank_statement_marks WHERE line_id = $1", [lineId]);
    assert.equal(marks.rows.length, 1);
    assert.equal(marks.rows[0].cleared_on, "2026-12-19", "the later tick is the one that stands");
  });
});

test("only a bank line can be ticked off against a bank statement", async () => {
  await withShop(async (db) => {
    const entry = await postBank(db, { rupees: 2000, ref: "1" });
    const cashLine = await db.query(
      `SELECT jel.id FROM journal_entry_lines jel
       JOIN ledger_accounts la ON la.id = jel.ledger_account_id
       WHERE jel.entry_id = $1 AND la.system_key = 'CASH_IN_HAND'`,
      [entry.entry.id]
    );
    const refused = await markLineCleared(db, { lineId: cashLine.rows[0].id, companyId: COMPANY, userId: 1 });
    assert.equal(refused.error.code, BANK_RECONCILIATION_CODES.LINE_NOT_BANK);
    assert.equal((await markLineCleared(db, { lineId: 99999, companyId: COMPANY, userId: 1 })).error.code, BANK_RECONCILIATION_CODES.NOT_FOUND);
  });
});

test("a reversed entry and its reversal both show, and net to nothing", async () => {
  await withShop(async (db) => {
    const wrong = await postBank(db, { rupees: 5000, ref: "9" });
    await inTransaction(db, () => reverseJournalEntry(db, { entryId: wrong.entry.id, reason: "entered twice", createdBy: 1, transactionDate: DAY }));

    const books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY });
    assert.equal(books.lineCount, 2, "a correction appears on this screen as the two lines it is");
    assert.equal(books.ledgerBalance, 0, "status is never filtered: the pair nets to nothing");
    assert.equal(books.unclearedAmount, 0);
  });
});

test("the statement balance is saved with the figures as they stood, and can be agreed", async () => {
  await withShop(async (db) => {
    const deposit = await postBank(db, { rupees: 10000, ref: "1" });
    await markLineCleared(db, { lineId: await bankLineOf(db, deposit.entry.id), companyId: COMPANY, userId: 1 });
    await postBank(db, { rupees: -2500, other: "SUPPLIER_PAYABLE", ref: "2" });

    const saved = await saveBankReconciliation(db, {
      branchId: BRANCH, companyId: COMPANY, statementDate: DAY, statementBalance: 10000,
      notes: "cheque 4412 not presented", agree: true, userId: 1,
    });
    assert.equal(Number(saved.reconciliation.statement_balance), 10000);
    assert.equal(Number(saved.reconciliation.ledger_balance), 7500);
    assert.equal(Number(saved.reconciliation.uncleared_amount), -2500);
    assert.equal(Number(saved.reconciliation.difference_amount), 0);
    assert.equal(saved.reconciliation.reconciliation_status, "AGREED");
    assert.ok(saved.reconciliation.agreed_at);

    // Saved again for the same date: the same row, updated, never a second agreement for one day.
    const again = await saveBankReconciliation(db, {
      branchId: BRANCH, companyId: COMPANY, statementDate: DAY, statementBalance: 9000, userId: 1,
    });
    assert.equal(again.reconciliation.id, saved.reconciliation.id);
    assert.equal(Number(again.reconciliation.difference_amount), 1000);
    assert.equal(again.reconciliation.reconciliation_status, "OPEN", "a changed figure is no longer the agreed one");
    assert.equal(again.reconciliation.agreed_at, null);

    const history = await listBankReconciliations(db, { branchId: BRANCH });
    assert.equal(history.length, 1);
    assert.equal(history[0].created_by_name, "Owner");
  });
});

test("a statement balance that was not entered is refused, not saved as zero", async () => {
  await withShop(async (db) => {
    const missing = await saveBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, statementDate: DAY, statementBalance: "", userId: 1 });
    assert.equal(missing.error.code, BANK_RECONCILIATION_CODES.INVALID);
    const none = await saveBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, statementDate: DAY, statementBalance: null, userId: 1 });
    assert.equal(none.error.code, BANK_RECONCILIATION_CODES.INVALID);
    // A real zero is a real balance: an account can genuinely be empty.
    const zero = await saveBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, statementDate: DAY, statementBalance: 0, userId: 1 });
    assert.equal(Number(zero.reconciliation.statement_balance), 0);
  });
});

test("an overdrawn bank balance is a real answer, not an error", async () => {
  await withShop(async (db) => {
    await postBank(db, { rupees: -4000, other: "SUPPLIER_PAYABLE", ref: "1" });
    const books = await readBankReconciliation(db, { branchId: BRANCH, companyId: COMPANY, asAt: DAY, statementBalance: -4000 });
    assert.equal(books.ledgerBalance, -4000);
    assert.equal(books.expectedOnStatement, 0, "nothing has cleared, so the bank should still show nil");
    assert.equal(books.difference, 4000);
  });
});
