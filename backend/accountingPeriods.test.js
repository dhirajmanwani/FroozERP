"use strict";

/**
 * Closing a month, and the correction workflow of spec section 31, proved against the real
 * migrations in PGlite.
 *
 * What these tests are guarding:
 *
 * - a month that does not balance is not signed off, and the refusal names the difference
 * - months close oldest first, because an earlier month's figures feed a later one
 * - closing stops postings, and reopening lets them back in, with a reason and a count
 * - LOCKED is permanent: no route here moves it back
 * - a correction never edits the entry it corrects -- it posts the opposite in an open month
 * - two people cannot each get their own reversal of the same entry
 * - a refusal is kept, because an owner saying no is part of the record
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  PERIOD_CODES,
  approveCorrection,
  closePeriod,
  listCorrections,
  listPeriods,
  lockPeriod,
  periodBalance,
  rejectCorrection,
  reopenPeriod,
  requestCorrection,
} = require("./accountingPeriods");
const { postJournalEntry } = require("./ledgerPosting");

const MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "044_payment_settlements.sql",
  "045_bank_reconciliation.sql",
  "046_period_lock_and_corrections.sql",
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
  INSERT INTO users (id, username, full_name) VALUES (1, 'owner', 'Owner'), (2, 'cashier', 'Cashier');
`;

const COMPANY = 1;
const BRANCH = 1;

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

/** A cash sale, posted on a given day. */
const postSale = (db, { day, rupees, ref, event = "CREATE" }) =>
  inTransaction(db, () =>
    postJournalEntry(db, {
      companyId: COMPANY,
      branchId: BRANCH,
      voucherType: "SALE",
      transactionDate: day,
      sourceModule: "sales",
      sourceRef: ref,
      sourceEvent: event,
      createdBy: 1,
      lines: [
        { account: "CASH_IN_HAND", debit_paise: Math.round(rupees * 100) },
        { account: "SALES", credit_paise: Math.round(rupees * 100) },
      ],
    })
  );

const periodIdFor = async (db, code) => {
  const row = await db.query("SELECT id FROM accounting_periods WHERE period_code = $1", [code]);
  return row.rows[0]?.id ?? null;
};

test("a month is closed, and nothing posts into it afterwards", async () => {
  await withShop(async (db) => {
    await postSale(db, { day: "2026-11-05", rupees: 1000, ref: "1" });
    const november = await periodIdFor(db, "2026-11");

    const balance = await periodBalance(db, { periodId: november });
    assert.equal(balance.balanced, true);
    assert.equal(balance.entryCount, 1);

    const closed = await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, note: "Checked against the bank", userId: 1 }));
    assert.equal(closed.error, undefined);
    assert.equal(closed.period.status, "CLOSED");

    // The engine's own door now refuses the month. Nothing was needed here to make that true: the
    // refusal has lived in `ensureAccountingPeriod` since migration 040.
    await assert.rejects(
      async () => {
        const posted = await postSale(db, { day: "2026-11-06", rupees: 500, ref: "2" });
        if (posted.error) throw new Error(posted.code);
      },
      /LEDGER_PERIOD_NOT_OPEN/,
    );

    const periods = await listPeriods(db, { companyId: COMPANY });
    const row = periods.find((entry) => entry.periodCode === "2026-11");
    assert.equal(row.status, "CLOSED");
    assert.equal(row.closedByName, "Owner");
    assert.equal(row.closingNote, "Checked against the bank");
    assert.equal(row.reopenCount, 0);
    assert.equal(row.balanced, true);
  });
});

test("a month whose books do not hold together is refused, and the refusal names the difference", async () => {
  await withShop(async (db) => {
    await postSale(db, { day: "2026-11-05", rupees: 1000, ref: "1" });
    const november = await periodIdFor(db, "2026-11");
    // An unbalanced entry cannot be posted -- the deferred trigger refuses it at COMMIT -- so the
    // only honest way to test the guard is to make the month's totals disagree directly, which is
    // what a half-written row from an older release would look like.
    // The balance trigger is on `journal_entries`, not on its lines, so a line edited on its own
    // slips past it -- which is exactly the half-written state this guard exists to catch.
    await db.query(
      `UPDATE journal_entry_lines SET credit_paise = credit_paise - 2500
       WHERE credit_paise > 0`,
    );

    const refused = await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));
    assert.equal(refused.error.code, PERIOD_CODES.UNBALANCED);
    assert.match(refused.error.message, /₹25\.00/);

    const still = await db.query("SELECT status FROM accounting_periods WHERE id = $1", [november]);
    assert.equal(still.rows[0].status, "OPEN", "the refusal changed nothing");
  });
});

test("months close oldest first", async () => {
  await withShop(async (db) => {
    await postSale(db, { day: "2026-10-05", rupees: 400, ref: "1" });
    await postSale(db, { day: "2026-11-05", rupees: 600, ref: "2" });
    const november = await periodIdFor(db, "2026-11");

    const refused = await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));
    assert.equal(refused.error.code, PERIOD_CODES.EARLIER_OPEN);
    assert.match(refused.error.message, /2026-10/);

    const october = await periodIdFor(db, "2026-10");
    assert.equal((await inTransaction(db, () => closePeriod(db, { periodId: october, companyId: COMPANY, userId: 1 }))).error, undefined);
    assert.equal((await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }))).error, undefined);
  });
});

test("reopening needs a reason, is counted, and lets postings back in", async () => {
  await withShop(async (db) => {
    await postSale(db, { day: "2026-11-05", rupees: 1000, ref: "1" });
    const november = await periodIdFor(db, "2026-11");
    await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));

    const noReason = await inTransaction(db, () => reopenPeriod(db, { periodId: november, companyId: COMPANY, reason: "  ", userId: 1 }));
    assert.equal(noReason.error.code, PERIOD_CODES.REASON_REQUIRED);

    const reopened = await inTransaction(db, () => reopenPeriod(db, { periodId: november, companyId: COMPANY, reason: "A bill was missed", userId: 1 }));
    assert.equal(reopened.error, undefined);
    assert.equal(reopened.period.status, "OPEN");
    assert.equal(Number(reopened.period.reopen_count), 1);

    const posted = await postSale(db, { day: "2026-11-06", rupees: 500, ref: "2" });
    assert.equal(posted.error, undefined, "the month accepts postings again");

    const row = (await listPeriods(db, { companyId: COMPANY })).find((entry) => entry.periodCode === "2026-11");
    assert.equal(row.reopenCount, 1);
    assert.equal(row.reopenReason, "A bill was missed");
    assert.equal(row.reopenedByName, "Owner");

    const audit = await db.query("SELECT action, reason FROM financial_audit_log ORDER BY id");
    assert.deepEqual(audit.rows.map((entry) => entry.action), ["PERIOD_CLOSED", "PERIOD_REOPENED"]);
    assert.equal(audit.rows[1].reason, "A bill was missed");
  });
});

test("a locked month is not reopened by anybody", async () => {
  await withShop(async (db) => {
    await postSale(db, { day: "2026-11-05", rupees: 1000, ref: "1" });
    const november = await periodIdFor(db, "2026-11");

    // Locking is a second step on purpose: closing is the monthly habit.
    const tooSoon = await inTransaction(db, () => lockPeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));
    assert.equal(tooSoon.error.code, PERIOD_CODES.NOT_CLOSED);

    await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));
    const locked = await inTransaction(db, () => lockPeriod(db, { periodId: november, companyId: COMPANY, note: "Year signed off", userId: 1 }));
    assert.equal(locked.error, undefined);
    assert.equal(locked.period.status, "LOCKED");

    const refused = await inTransaction(db, () => reopenPeriod(db, { periodId: november, companyId: COMPANY, reason: "Please", userId: 1 }));
    assert.equal(refused.error.code, PERIOD_CODES.LOCKED);
    assert.match(refused.error.message, /not reopened by anybody/i);

    const still = await db.query("SELECT status FROM accounting_periods WHERE id = $1", [november]);
    assert.equal(still.rows[0].status, "LOCKED");
  });
});

test("a correction posts the opposite entry in an open month and never touches the original", async () => {
  await withShop(async (db) => {
    const sale = await postSale(db, { day: "2026-11-05", rupees: 1000, ref: "1" });
    const november = await periodIdFor(db, "2026-11");
    await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));

    const before = await db.query("SELECT * FROM journal_entry_lines WHERE entry_id = $1 ORDER BY line_no", [sale.entry.id]);

    const asked = await inTransaction(db, () => requestCorrection(db, {
      entryId: sale.entry.id,
      reason: "The bill was for 800, not 1000",
      companyId: COMPANY,
      branchId: BRANCH,
      userId: 2,
    }));
    assert.equal(asked.error, undefined);
    assert.equal(asked.correction.correction_status, "REQUESTED");

    // Asking changed nothing.
    const untouched = await db.query("SELECT status FROM journal_entries WHERE id = $1", [sale.entry.id]);
    assert.equal(untouched.rows[0].status, "POSTED");

    const approved = await inTransaction(db, () => approveCorrection(db, {
      correctionId: asked.correction.id,
      decisionNote: "Agreed, reversing it",
      companyId: COMPANY,
      userId: 1,
      today: "2026-12-18",
    }));
    assert.equal(approved.error, undefined);

    // The original is marked REVERSED and its LINES are exactly as they were.
    const after = await db.query("SELECT * FROM journal_entry_lines WHERE entry_id = $1 ORDER BY line_no", [sale.entry.id]);
    assert.deepEqual(
      after.rows.map((row) => [row.debit_paise, row.credit_paise]),
      before.rows.map((row) => [row.debit_paise, row.credit_paise]),
      "a posted entry is never edited",
    );
    const original = await db.query("SELECT status, reversed_by_entry_id FROM journal_entries WHERE id = $1", [sale.entry.id]);
    assert.equal(original.rows[0].status, "REVERSED");
    assert.equal(original.rows[0].reversed_by_entry_id, approved.reversalEntryId);

    // And the reversal is in December, not in the closed November.
    const reversal = await db.query(
      `SELECT je.transaction_date::text AS day, p.period_code
       FROM journal_entries je JOIN accounting_periods p ON p.id = je.accounting_period_id
       WHERE je.id = $1`,
      [approved.reversalEntryId],
    );
    assert.equal(reversal.rows[0].day, "2026-12-18");
    assert.equal(reversal.rows[0].period_code, "2026-12");

    const listed = await listCorrections(db, { companyId: COMPANY });
    assert.equal(listed[0].status, "APPROVED");
    assert.equal(listed[0].requestedByName, "Cashier");
    assert.equal(listed[0].decidedByName, "Owner");
    assert.equal(listed[0].amount, 1000);
    assert.equal(listed[0].periodCode, "2026-11", "the month the entry belongs to, not the month it was corrected in");
  });
});

test("two people cannot each get their own reversal of the same entry", async () => {
  await withShop(async (db) => {
    const sale = await postSale(db, { day: "2026-12-05", rupees: 1000, ref: "1" });
    const first = await inTransaction(db, () => requestCorrection(db, { entryId: sale.entry.id, reason: "Wrong rate", companyId: COMPANY, userId: 2 }));
    assert.equal(first.error, undefined);

    const second = await inTransaction(db, () => requestCorrection(db, { entryId: sale.entry.id, reason: "Also wrong", companyId: COMPANY, userId: 1 }));
    assert.equal(second.error.code, PERIOD_CODES.CORRECTION_ALREADY_OPEN);

    await inTransaction(db, () => approveCorrection(db, { correctionId: first.correction.id, companyId: COMPANY, userId: 1, today: "2026-12-18" }));

    // Once it is reversed, asking again says so rather than reversing it twice.
    const again = await inTransaction(db, () => requestCorrection(db, { entryId: sale.entry.id, reason: "Once more", companyId: COMPANY, userId: 2 }));
    assert.equal(again.error.code, PERIOD_CODES.ENTRY_ALREADY_REVERSED);

    const decidedTwice = await inTransaction(db, () => approveCorrection(db, { correctionId: first.correction.id, companyId: COMPANY, userId: 1 }));
    assert.equal(decidedTwice.error.code, PERIOD_CODES.CORRECTION_ALREADY_DECIDED);
  });
});

test("a refused correction is kept, with its reason, and posts nothing", async () => {
  await withShop(async (db) => {
    const sale = await postSale(db, { day: "2026-12-05", rupees: 1000, ref: "1" });
    const asked = await inTransaction(db, () => requestCorrection(db, { entryId: sale.entry.id, reason: "Looks wrong", companyId: COMPANY, userId: 2 }));

    const noNote = await inTransaction(db, () => rejectCorrection(db, { correctionId: asked.correction.id, decisionNote: " ", companyId: COMPANY, userId: 1 }));
    assert.equal(noNote.error.code, PERIOD_CODES.REASON_REQUIRED);

    const rejected = await inTransaction(db, () => rejectCorrection(db, {
      correctionId: asked.correction.id,
      decisionNote: "The bill is right, the customer counted wrong",
      companyId: COMPANY,
      userId: 1,
    }));
    assert.equal(rejected.error, undefined);
    assert.equal(rejected.correction.correction_status, "REJECTED");

    const entries = await db.query("SELECT COUNT(*)::int AS n, MIN(status) AS status FROM journal_entries");
    assert.equal(entries.rows[0].n, 1, "nothing was posted");
    assert.equal(entries.rows[0].status, "POSTED");

    const listed = await listCorrections(db, { companyId: COMPANY });
    assert.equal(listed[0].status, "REJECTED");
    assert.equal(listed[0].decisionNote, "The bill is right, the customer counted wrong");
    assert.equal(listed[0].reversalEntryId, null);
  });
});

test("an entry nobody posted cannot be corrected, and an unknown month cannot be closed", async () => {
  await withShop(async (db) => {
    const missing = await inTransaction(db, () => requestCorrection(db, { entryId: 9999, reason: "Whatever", companyId: COMPANY, userId: 1 }));
    assert.equal(missing.error.code, PERIOD_CODES.ENTRY_NOT_FOUND);

    const noMonth = await inTransaction(db, () => closePeriod(db, { periodId: 9999, companyId: COMPANY, userId: 1 }));
    assert.equal(noMonth.error.code, PERIOD_CODES.NOT_FOUND);

    const noCorrection = await inTransaction(db, () => approveCorrection(db, { correctionId: 9999, companyId: COMPANY, userId: 1 }));
    assert.equal(noCorrection.error.code, PERIOD_CODES.CORRECTION_NOT_FOUND);
  });
});

test("a month with no entries in it still closes, and says it holds nothing", async () => {
  await withShop(async (db) => {
    // A month created by one posting that was later moved elsewhere, or a shop that was shut: an
    // empty month balances trivially, and refusing to close it would strand every later month,
    // because months close oldest first.
    await postSale(db, { day: "2026-11-05", rupees: 1000, ref: "1" });
    const november = await periodIdFor(db, "2026-11");
    await db.query("DELETE FROM journal_entry_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE accounting_period_id = $1)", [november]);
    await db.query("DELETE FROM journal_entries WHERE accounting_period_id = $1", [november]);

    const closed = await inTransaction(db, () => closePeriod(db, { periodId: november, companyId: COMPANY, userId: 1 }));
    assert.equal(closed.error, undefined);
    assert.equal(closed.entryCount, 0);

    const row = (await listPeriods(db, { companyId: COMPANY })).find((entry) => entry.periodCode === "2026-11");
    assert.equal(row.entryCount, 0);
    assert.equal(row.debitTotal, 0);
    assert.equal(row.balanced, true);
  });
});
