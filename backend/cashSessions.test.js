"use strict";

/**
 * The cash day, proved against a real Postgres (PGlite) with the migrations as they ship.
 *
 * Every query in `cashSessions.js` is executed here rather than matched as a string. That rule is
 * not a preference in this track: PR #118 shipped a reconciliation query that joined on a column
 * `journal_entry_lines` does not have, and the `assert.match` guarding it was perfectly happy.
 *
 * What these tests are guarding:
 *
 * - expected cash is the LEDGER's cash balance and nothing else, so a second definition cannot
 *   drift away from the first (the defect PR #111 existed to end)
 * - a reversal pair nets to nothing, so a reopened day's expected figure goes back to what it was
 *   -- and `status` is never filtered, which is the bug PR #119 fixed
 * - a day counted twice posts two distinct entries, because (source_module, source_ref,
 *   source_event) is unique and the first entry survives its reversal
 * - nobody has counted yet is NULL, never 0
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  CASH_SESSION_CODES,
  closeCashSession,
  closeEventName,
  dayKey,
  listCashSessions,
  openCashSession,
  previousDay,
  readCashSession,
  readExpectedCash,
  reopenCashSession,
} = require("./cashSessions");
const { postJournalEntry } = require("./ledgerPosting");
const { cashCountDifferenceLines } = require("./ledgerPostingMap");
const { postCashSessionEntry, reverseCashSessionEntry } = require("./ledgerDocumentPosting");

const MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
];
const MIGRATION_SQL = MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

// The real column names, not invented ones: `companies.company_name` and `branches.branch_name`
// are what the product has, and a rig that invents `name` is how PR #124's defect survived review.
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
const DAY = "2026-12-18";

const withShop = async (run) => {
  const db = new PGlite();
  try {
    await db.exec(SUPPORTING_SCHEMA);
    await db.exec(MIGRATION_SQL);
    // The books are on. Migration 040 already seeds a settings row for every company it finds, so
    // this turns that row on rather than inserting a second one.
    await db.exec(`
      INSERT INTO accounting_settings (company_id, posting_enabled) VALUES (1, TRUE)
      ON CONFLICT (company_id) DO UPDATE SET posting_enabled = TRUE;
    `);
    return await run(db);
  } finally {
    await db.close();
  }
};

/** Every posting runs in a transaction, as the real caller's does: the balance trigger is deferred. */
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

/** A cash movement in the books: rupees into (or out of, when negative) the drawer. */
const postCash = (db, { day = DAY, rupees, other = "SALES", ref }) =>
  inTransaction(db, () =>
    postJournalEntry(db, {
      companyId: COMPANY,
      branchId: BRANCH,
      voucherType: "SALE",
      transactionDate: day,
      sourceModule: "sales",
      sourceRef: ref,
      sourceEvent: "CREATE",
      createdBy: 1,
      lines: rupees >= 0
        ? [{ account: "CASH_IN_HAND", debit_paise: Math.round(rupees * 100) }, { account: other, credit_paise: Math.round(rupees * 100) }]
        : [{ account: other, debit_paise: Math.round(-rupees * 100) }, { account: "CASH_IN_HAND", credit_paise: Math.round(-rupees * 100) }],
    })
  );

test("a date is read as text and the day before it is a real day", () => {
  assert.equal(dayKey("2026-12-18T00:00:00.000Z"), "2026-12-18");
  assert.equal(dayKey(new Date(2026, 11, 18)), "2026-12-18", "local parts: a DATE comes back at local midnight");
  assert.equal(dayKey(null), null);
  assert.equal(previousDay("2026-12-01"), "2026-11-30", "across a month boundary");
  assert.equal(previousDay("2027-01-01"), "2026-12-31", "across a year boundary");
});

test("expected cash is the ledger's cash balance up to and including the day", async () => {
  await withShop(async (db) => {
    await postCash(db, { day: "2026-12-17", rupees: 5000, ref: "1" });
    await postCash(db, { day: DAY, rupees: 1200, ref: "2" });
    await postCash(db, { day: DAY, rupees: -300, other: "GENERAL_EXPENSES", ref: "3" });
    await postCash(db, { day: "2026-12-19", rupees: 900, ref: "4" });

    const books = await readExpectedCash(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY });
    assert.equal(books.openingAmount, 5000, "what yesterday left in the drawer");
    assert.equal(books.expectedAmount, 5900, "5000 + 1200 - 300; tomorrow's 900 is not this day's");
    assert.equal(books.movementAmount, 900);
    assert.ok(books.lineCount > 0);
  });
});

test("a day the books do not reach is reported as having no lines, not as a tidy zero", async () => {
  await withShop(async (db) => {
    const books = await readExpectedCash(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY });
    assert.equal(books.lineCount, 0, "the caller must be able to tell this from a real zero balance");
    assert.equal(books.expectedAmount, 0);
  });
});

test("opening a day is not a decision: it takes the books' own opening figure", async () => {
  await withShop(async (db) => {
    await postCash(db, { day: "2026-12-17", rupees: 2500, ref: "1" });
    const opened = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });
    assert.equal(opened.created, true);
    assert.equal(Number(opened.session.opening_amount), 2500);
    assert.equal(opened.session.session_status, "OPEN");
    assert.equal(opened.session.counted_amount, null, "nobody has counted yet is NULL, never 0");
    assert.equal(opened.session.business_date, DAY);

    // Asked again -- two counters, one day -- the same row answers; a day is never duplicated.
    const again = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 1 });
    assert.equal(again.created, false);
    assert.equal(again.session.id, opened.session.id);
    const rows = await db.query("SELECT COUNT(*)::int AS n FROM cash_sessions");
    assert.equal(rows.rows[0].n, 1);
  });
});

test("a short drawer posts the shortage as an expense and the books then agree with the count", async () => {
  await withShop(async (db) => {
    await postCash(db, { day: DAY, rupees: 4000, ref: "1" });
    const { session } = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });

    const closed = await closeCashSession(db, { sessionId: session.id, countedAmount: 3850, userId: 2, branchId: BRANCH, companyId: COMPANY });
    assert.equal(Number(closed.session.expected_amount), 4000);
    assert.equal(Number(closed.session.counted_amount), 3850);
    assert.equal(Number(closed.session.difference_amount), -150, "negative is short");
    assert.equal(closed.session.session_status, "CLOSED");
    assert.equal(closed.session.close_count, 1);

    const posting = await inTransaction(db, () =>
      postCashSessionEntry(db, {
        session: closed.session,
        event: closeEventName(closed.session.close_count),
        context: { companyId: COMPANY, branchId: BRANCH, transactionDate: DAY, createdBy: 2 },
      })
    );
    assert.equal(posting.posted, true, posting.error);

    const after = await readExpectedCash(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY });
    assert.equal(after.expectedAmount, 3850, "after the count the books hold what the drawer holds");

    const shortage = await db.query(
      `SELECT SUM(jel.debit_paise)::BIGINT AS paise
       FROM journal_entry_lines jel
       JOIN ledger_accounts la ON la.id = jel.ledger_account_id
       WHERE la.system_key = 'CASH_SHORTAGE'`
    );
    assert.equal(Number(shortage.rows[0].paise), 15000, "the shortage is an expense of the shop, in paise");
  });
});

test("extra cash posts a surplus, and a day that counted exactly right posts nothing", async () => {
  await withShop(async (db) => {
    await postCash(db, { day: DAY, rupees: 1000, ref: "1" });
    const { session } = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });
    const over = await closeCashSession(db, { sessionId: session.id, countedAmount: 1075.5, userId: 2, branchId: BRANCH, companyId: COMPANY });
    assert.equal(Number(over.session.difference_amount), 75.5);
    const posting = await inTransaction(db, () =>
      postCashSessionEntry(db, { session: over.session, context: { companyId: COMPANY, branchId: BRANCH, transactionDate: DAY, createdBy: 2 } })
    );
    assert.equal(posting.posted, true, posting.error);
    const surplus = await db.query(
      `SELECT SUM(jel.credit_paise)::BIGINT AS paise
       FROM journal_entry_lines jel
       JOIN ledger_accounts la ON la.id = jel.ledger_account_id
       WHERE la.system_key = 'CASH_SURPLUS'`
    );
    assert.equal(Number(surplus.rows[0].paise), 7550);

    // And an exact count: no entry at all, because there is nothing to say.
    assert.deepEqual(cashCountDifferenceLines({ expectedAmount: 1075.5, countedAmount: 1075.5 }), { lines: [] });
  });
});

test("a count cannot be saved without a figure, and a closed day refuses a second count", async () => {
  await withShop(async (db) => {
    const { session } = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });
    const missing = await closeCashSession(db, { sessionId: session.id, countedAmount: null, userId: 2 });
    assert.equal(missing.error.code, CASH_SESSION_CODES.COUNT_REQUIRED);
    const negative = await closeCashSession(db, { sessionId: session.id, countedAmount: -5, userId: 2 });
    assert.equal(negative.error.code, CASH_SESSION_CODES.COUNT_REQUIRED);

    await closeCashSession(db, { sessionId: session.id, countedAmount: 0, userId: 2, branchId: BRANCH, companyId: COMPANY });
    const twice = await closeCashSession(db, { sessionId: session.id, countedAmount: 10, userId: 2 });
    assert.equal(twice.error.code, CASH_SESSION_CODES.ALREADY_CLOSED);

    const absent = await closeCashSession(db, { sessionId: 9999, countedAmount: 10, userId: 2 });
    assert.equal(absent.error.code, CASH_SESSION_CODES.NOT_FOUND);
  });
});

test("reopening reverses the difference, and the expected figure goes back to what it was", async () => {
  await withShop(async (db) => {
    await postCash(db, { day: DAY, rupees: 4000, ref: "1" });
    const { session } = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });
    const closed = await closeCashSession(db, { sessionId: session.id, countedAmount: 3850, userId: 2, branchId: BRANCH, companyId: COMPANY });
    await inTransaction(db, () =>
      postCashSessionEntry(db, {
        session: closed.session,
        event: closeEventName(closed.session.close_count),
        context: { companyId: COMPANY, branchId: BRANCH, transactionDate: DAY, createdBy: 2 },
      })
    );

    const reopened = await reopenCashSession(db, { sessionId: session.id, reason: "counted the wrong drawer", userId: 1 });
    assert.equal(reopened.session.session_status, "OPEN");
    assert.equal(reopened.session.counted_amount, null, "the old count is gone from the row, not left to mislead");
    assert.equal(reopened.session.reopen_reason, "counted the wrong drawer");

    const reversal = await inTransaction(db, () =>
      reverseCashSessionEntry(db, { sessionId: session.id, reason: "day reopened", context: { companyId: COMPANY, createdBy: 1, transactionDate: DAY } })
    );
    assert.equal(reversal.posted, true, reversal.error);

    // The reversal pair nets to nothing. `status` is never filtered: counting only POSTED entries
    // would leave the reversal standing alone and take the 150 off twice (PR #119).
    const books = await readExpectedCash(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY });
    assert.equal(books.expectedAmount, 4000);

    // Counted again: a second entry, under its own event name, because the first still exists.
    const second = await closeCashSession(db, { sessionId: session.id, countedAmount: 3900, userId: 2, branchId: BRANCH, companyId: COMPANY });
    assert.equal(second.session.close_count, 2);
    assert.equal(Number(second.session.difference_amount), -100);
    const secondPosting = await inTransaction(db, () =>
      postCashSessionEntry(db, {
        session: second.session,
        event: closeEventName(second.session.close_count),
        context: { companyId: COMPANY, branchId: BRANCH, transactionDate: DAY, createdBy: 2 },
      })
    );
    assert.equal(secondPosting.posted, true, secondPosting.error);
    const events = await db.query(
      `SELECT source_event, status FROM journal_entries
       WHERE source_module = 'cash_sessions' AND reversal_of_entry_id IS NULL ORDER BY id`
    );
    assert.deepEqual(events.rows.map((row) => row.source_event), ["CLOSE", "CLOSE:2"]);
    assert.deepEqual(events.rows.map((row) => row.status), ["REVERSED", "POSTED"]);
    const final = await readExpectedCash(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY });
    assert.equal(final.expectedAmount, 3900);
  });
});

test("a day that was never closed cannot be reopened, and a reopen needs a reason", async () => {
  await withShop(async (db) => {
    const { session } = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });
    const noReason = await reopenCashSession(db, { sessionId: session.id, reason: "   ", userId: 1 });
    assert.equal(noReason.error.code, CASH_SESSION_CODES.REASON_REQUIRED);
    const notClosed = await reopenCashSession(db, { sessionId: session.id, reason: "because", userId: 1 });
    assert.equal(notClosed.error.code, CASH_SESSION_CODES.NOT_CLOSED);
    const absent = await reopenCashSession(db, { sessionId: 4242, reason: "because", userId: 1 });
    assert.equal(absent.error.code, CASH_SESSION_CODES.NOT_FOUND);
  });
});

test("the register lists a shop's days newest first, with who counted them", async () => {
  await withShop(async (db) => {
    await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: "2026-12-16", userId: 2 });
    const second = await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: "2026-12-17", userId: 2 });
    await closeCashSession(db, { sessionId: second.session.id, countedAmount: 100, userId: 1, branchId: BRANCH, companyId: COMPANY });

    const register = await listCashSessions(db, { branchId: BRANCH });
    assert.deepEqual(register.map((row) => row.business_date), ["2026-12-17", "2026-12-16"]);
    assert.equal(register[0].closed_by_name, "Owner");
    assert.equal(register[0].opened_by_name, "Cashier");
    assert.equal(register[1].closed_by_name, null, "an open day has nobody who closed it");
  });
});

test("the day's row is found by shop and date, and another shop's day is not this shop's", async () => {
  await withShop(async (db) => {
    await db.exec(`INSERT INTO branches (id, company_id, branch_name) VALUES (2, 1, 'Second shop')`);
    await openCashSession(db, { branchId: BRANCH, companyId: COMPANY, businessDate: DAY, userId: 2 });
    await openCashSession(db, { branchId: 2, companyId: COMPANY, businessDate: DAY, userId: 2 });
    const mine = await readCashSession(db, { branchId: BRANCH, businessDate: DAY });
    const theirs = await readCashSession(db, { branchId: 2, businessDate: DAY });
    assert.ok(mine && theirs && mine.id !== theirs.id, "one cash day per shop, not one per business");
    assert.equal(await readCashSession(db, { branchId: BRANCH, businessDate: "2026-01-01" }), null);
  });
});

test("the posting map refuses a count the books cannot place, rather than posting nothing", () => {
  assert.match(cashCountDifferenceLines({ expectedAmount: null, countedAmount: 10 }).error, /expected cash/i);
  assert.match(cashCountDifferenceLines({ expectedAmount: 10, countedAmount: null }).error, /counted/i);
  assert.match(cashCountDifferenceLines({ expectedAmount: 10, countedAmount: -1 }).error, /counted/i);
  // A negative expected figure is a real answer: the books can say the drawer is overdrawn.
  assert.deepEqual(
    cashCountDifferenceLines({ expectedAmount: -20, countedAmount: 0 }).lines.map((line) => line.account),
    ["CASH_IN_HAND", "CASH_SURPLUS"]
  );
});

test("the event name is distinct per count and the same for a retried request", () => {
  assert.equal(closeEventName(1), "CLOSE");
  assert.equal(closeEventName(2), "CLOSE:2");
  assert.equal(closeEventName(2), closeEventName(2), "deterministic: a retry builds the same name");
  assert.equal(closeEventName(0), "CLOSE");
  assert.equal(closeEventName(null), "CLOSE");
});
