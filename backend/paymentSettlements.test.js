"use strict";

/**
 * UPI and card money reaching the bank, proved against the real migrations in PGlite.
 *
 * What these tests are guarding:
 *
 * - what is still to come is read from the clearing ACCOUNTS, so it cannot drift from the books
 * - the three legs balance, and the gateway's charge is visible as a cost rather than disappearing
 *   into a smaller deposit
 * - the net is computed, never taken from the request
 * - a settlement larger than the pending balance warns instead of passing silently, because it
 *   leaves the balance sheet saying the shop owes the gateway money
 * - a cancelled settlement puts the money back in "not yet settled"
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  SETTLEMENT_CODES,
  SETTLEMENT_MODES,
  cancelSettlement,
  listSettlements,
  pendingWarning,
  readPendingSettlement,
  readSettlement,
  settlementTotals,
} = require("./paymentSettlements");
const { postJournalEntry } = require("./ledgerPosting");
const { settlementEntryLines } = require("./ledgerPostingMap");
const { postSettlementEntry, reverseSettlementEntry } = require("./ledgerDocumentPosting");

const MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "044_payment_settlements.sql",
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

/** A UPI or card bill: the clearing account goes up, sales go up. */
const postBill = (db, { day = DAY, rupees, account = "UPI_CLEARING", ref }) =>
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
      lines: [
        { account, debit_paise: Math.round(rupees * 100) },
        { account: "SALES", credit_paise: Math.round(rupees * 100) },
      ],
    })
  );

const saveSettlement = async (db, { mode = "UPI", gross, charges = 0, day = DAY }) => {
  const read = readSettlement({ settlement_mode: mode, gross_amount: gross, charges_amount: charges });
  assert.ok(!read.error, read.error);
  const row = await db.query(
    `INSERT INTO payment_settlements (settlement_date, settlement_mode, gross_amount, charges_amount, net_amount, branch_id, company_id, created_by)
     VALUES ($1::date, $2, $3, $4, $5, $6, $7, 1)
     RETURNING *, settlement_date::text AS settlement_date`,
    [day, read.mode, read.grossAmount, read.chargesAmount, read.netAmount, BRANCH, COMPANY]
  );
  return row.rows[0];
};

test("what is still to come is read from the clearing accounts, one answer per mode", async () => {
  await withShop(async (db) => {
    await postBill(db, { rupees: 1200, account: "UPI_CLEARING", ref: "1" });
    await postBill(db, { rupees: 800, account: "UPI_CLEARING", ref: "2" });
    await postBill(db, { rupees: 500, account: "CARD_CLEARING", ref: "3" });

    const pending = await readPendingSettlement(db, { branchId: BRANCH, companyId: COMPANY });
    assert.deepEqual(pending.map((row) => row.mode), ["UPI", "CARD"], "every mode is answered, in chart order");
    assert.equal(pending[0].pendingAmount, 2000);
    assert.equal(pending[1].pendingAmount, 500);
    assert.equal(pending[0].oldestDate, DAY);
  });
});

test("a mode with nothing pending says so, instead of being left out of the answer", async () => {
  await withShop(async (db) => {
    const pending = await readPendingSettlement(db, { branchId: BRANCH, companyId: COMPANY });
    assert.equal(pending.length, SETTLEMENT_MODES.length);
    assert.equal(pending[0].pendingAmount, 0);
    assert.equal(pending[0].hasEntries, false, "a mode the books have never seen is not the same as one settled to zero");
  });
});

test("a settlement posts three legs: bank, the gateway's charge, and the clearing account emptied", () => {
  const built = settlementEntryLines({ mode: "UPI", grossAmount: 2000, chargesAmount: 23.6 });
  assert.deepEqual(built.lines.map((line) => line.account), ["BANK", "GATEWAY_CHARGES", "UPI_CLEARING"]);
  assert.equal(built.lines[0].debit_paise, 197640);
  assert.equal(built.lines[1].debit_paise, 2360);
  assert.equal(built.lines[2].credit_paise, 200000, "the GROSS clears, not the deposit");
  const debits = built.lines.reduce((sum, line) => sum + (line.debit_paise || 0), 0);
  const credits = built.lines.reduce((sum, line) => sum + (line.credit_paise || 0), 0);
  assert.equal(debits, credits);

  // No charge at all: two legs, and nothing posted to the expense account.
  const free = settlementEntryLines({ mode: "CARD", grossAmount: 500 });
  assert.deepEqual(free.lines.map((line) => line.account), ["BANK", "CARD_CLEARING"]);
});

test("the posting map refuses what it cannot place, rather than posting a nonsense entry", () => {
  assert.match(settlementEntryLines({ mode: "CASH", grossAmount: 100 }).error, /UPI or card/i);
  assert.match(settlementEntryLines({ grossAmount: 100 }).error, /UPI or card/i);
  assert.match(settlementEntryLines({ mode: "UPI", grossAmount: 0 }).error, /amount the gateway settled/i);
  assert.match(settlementEntryLines({ mode: "UPI", grossAmount: null }).error, /amount the gateway settled/i);
  assert.match(settlementEntryLines({ mode: "UPI", grossAmount: 100, chargesAmount: 150 }).error, /more than the amount/i);
});

test("the net is computed from the gross and the charge, never taken from the request", () => {
  const read = readSettlement({ settlement_mode: "upi", gross_amount: "2000", charges_amount: "23.60", net_amount: "999999" });
  assert.equal(read.grossAmount, 2000);
  assert.equal(read.chargesAmount, 23.6);
  assert.equal(read.netAmount, 1976.4, "whatever the request said the net was");
  assert.equal(read.mode, "UPI");

  assert.match(readSettlement({ settlement_mode: "", gross_amount: 10 }).error, /UPI money or card/i);
  assert.match(readSettlement({ settlement_mode: "UPI", gross_amount: "" }).error, /what the gateway settled/i);
  assert.match(readSettlement({ settlement_mode: "UPI", gross_amount: 0 }).error, /what the gateway settled/i);
  assert.match(readSettlement({ settlement_mode: "UPI", gross_amount: 100, charges_amount: -1 }).error, /less than nothing/i);
  assert.match(readSettlement({ settlement_mode: "UPI", gross_amount: 100, charges_amount: 101 }).error, /more than the amount/i);
  // A charge of nothing is normal, not missing.
  assert.equal(readSettlement({ settlement_mode: "CARD", gross_amount: 100 }).chargesAmount, 0);
});

test("settling empties the clearing account and shows the charge as a cost", async () => {
  await withShop(async (db) => {
    await postBill(db, { rupees: 2000, account: "UPI_CLEARING", ref: "1" });
    const settlement = await saveSettlement(db, { mode: "UPI", gross: 2000, charges: 23.6 });
    const posting = await inTransaction(db, () =>
      postSettlementEntry(db, { settlement, context: { companyId: COMPANY, branchId: BRANCH, transactionDate: DAY, createdBy: 1 } })
    );
    assert.equal(posting.posted, true, posting.error);

    const pending = await readPendingSettlement(db, { branchId: BRANCH, companyId: COMPANY });
    assert.equal(pending[0].pendingAmount, 0, "the money has arrived, so nothing is waiting");

    const balances = await db.query(
      `SELECT la.system_key, SUM(jel.debit_paise - jel.credit_paise)::BIGINT AS paise
       FROM journal_entry_lines jel
       JOIN ledger_accounts la ON la.id = jel.ledger_account_id
       WHERE la.system_key IN ('BANK', 'GATEWAY_CHARGES')
       GROUP BY la.system_key ORDER BY la.system_key`
    );
    assert.deepEqual(
      balances.rows.map((row) => [row.system_key, Number(row.paise)]),
      [["BANK", 197640], ["GATEWAY_CHARGES", 2360]]
    );
  });
});

test("cancelling a settlement puts the money back in 'not yet settled'", async () => {
  await withShop(async (db) => {
    await postBill(db, { rupees: 2000, account: "UPI_CLEARING", ref: "1" });
    const settlement = await saveSettlement(db, { mode: "UPI", gross: 2000, charges: 20 });
    await inTransaction(db, () =>
      postSettlementEntry(db, { settlement, context: { companyId: COMPANY, branchId: BRANCH, transactionDate: DAY, createdBy: 1 } })
    );

    const cancelled = await cancelSettlement(db, { settlementId: settlement.id, reason: "entered twice", userId: 1 });
    assert.equal(cancelled.settlement.settlement_status, "CANCELLED");
    assert.equal(cancelled.settlement.cancellation_reason, "entered twice");
    const reversal = await inTransaction(db, () =>
      reverseSettlementEntry(db, { settlementId: settlement.id, reason: "entered twice", context: { companyId: COMPANY, createdBy: 1, transactionDate: DAY } })
    );
    assert.equal(reversal.posted, true, reversal.error);

    const pending = await readPendingSettlement(db, { branchId: BRANCH, companyId: COMPANY });
    assert.equal(pending[0].pendingAmount, 2000, "back to waiting, exactly as before");
    const bank = await db.query(
      `SELECT COALESCE(SUM(jel.debit_paise - jel.credit_paise), 0)::BIGINT AS paise
       FROM journal_entry_lines jel
       JOIN ledger_accounts la ON la.id = jel.ledger_account_id
       WHERE la.system_key = 'BANK'`
    );
    assert.equal(Number(bank.rows[0].paise), 0, "the deposit is reversed too, not only the clearing leg");
  });
});

test("cancelling needs a reason, cannot happen twice, and refuses a settlement that is not there", async () => {
  await withShop(async (db) => {
    const settlement = await saveSettlement(db, { mode: "CARD", gross: 500 });
    assert.equal((await cancelSettlement(db, { settlementId: settlement.id, reason: "  ", userId: 1 })).error.code, SETTLEMENT_CODES.REASON_REQUIRED);
    await cancelSettlement(db, { settlementId: settlement.id, reason: "wrong day", userId: 1 });
    assert.equal((await cancelSettlement(db, { settlementId: settlement.id, reason: "again", userId: 1 })).error.code, SETTLEMENT_CODES.ALREADY_CANCELLED);
    assert.equal((await cancelSettlement(db, { settlementId: 9999, reason: "x", userId: 1 })).error.code, SETTLEMENT_CODES.NOT_FOUND);
  });
});

test("settling more than the books are waiting for warns, and never passes silently", async () => {
  const pending = [
    { mode: "UPI", label: "UPI", pendingAmount: 1500 },
    { mode: "CARD", label: "Card machine", pendingAmount: 0 },
  ];
  assert.equal(pendingWarning({ pending, mode: "UPI", grossAmount: 1500 }), "", "exactly the pending amount is normal");
  assert.equal(pendingWarning({ pending, mode: "UPI", grossAmount: 900 }), "", "less is normal: the rest settles later");
  assert.match(pendingWarning({ pending, mode: "UPI", grossAmount: 1600 }), /₹100\.00 more/);
  assert.match(pendingWarning({ pending, mode: "CARD", grossAmount: 50 }), /Card machine/);
  assert.equal(pendingWarning({ pending: [], mode: "UPI", grossAmount: 10 }), "", "nothing known, nothing claimed");
});

test("the register lists newest first and counts only the live settlements", async () => {
  await withShop(async (db) => {
    await saveSettlement(db, { mode: "UPI", gross: 1000, charges: 10, day: "2026-12-16" });
    const second = await saveSettlement(db, { mode: "CARD", gross: 500, charges: 5, day: "2026-12-17" });
    await cancelSettlement(db, { settlementId: second.id, reason: "duplicate", userId: 1 });

    const register = await listSettlements(db, { branchId: BRANCH });
    assert.deepEqual(register.map((row) => row.settlement_date), ["2026-12-17", "2026-12-16"]);
    assert.equal(register[0].cancelled_by_name, "Owner");
    assert.equal(register[1].created_by_name, "Owner");

    const totals = settlementTotals(register);
    assert.equal(totals.settlements, 1, "the cancelled one counts nowhere");
    assert.equal(totals.grossTotal, 1000);
    assert.equal(totals.chargesTotal, 10);
    assert.equal(totals.netTotal, 990);
    assert.equal(settlementTotals([]).netTotal, 0);
  });
});
