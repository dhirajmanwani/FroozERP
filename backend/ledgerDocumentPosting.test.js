"use strict";

/**
 * The posting map and the one door it goes through.
 *
 * Two things are proved here. First, that each document becomes the right debits and credits, to
 * the paisa, including the cases that made the old figures disagree: a MIXED bill, a part-paid
 * bill, POS other charges, a provisional cost, a credit-note return. Second, that the switch
 * behaves: while `accounting_settings.posting_enabled` is off -- which is how it ships -- nothing
 * is written at all, and a cloud that has not had migration 040 applied is "off", not broken.
 *
 * The posting-map tests need no database on purpose: a reviewer can read the expected accounts of
 * every document in one file without a Postgres in the way.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const {
  capitalEntryLines,
  contraEntryLines,
  customerReceiptEntryLines,
  expenseAccountFor,
  expenseEntryLines,
  openingStockLines,
  paymentAccountFor,
  purchaseEntryLines,
  refundAccountFor,
  saleEntryLines,
  saleReturnEntryLines,
  stockAdjustmentLines,
  stockTransferDispatchLines,
  setOffEntryLines,
  SET_OFF_HALF_REFUSAL,
  stockTransferReceiptLines,
  supplierPaymentEntryLines,
  wasteEntryLines,
} = require("./ledgerPostingMap");
const {
  LEDGER_POSTING_FAILED,
  isPostingEnabled,
  postDocumentEntry,
  postPurchaseBillRestated,
  postPurchaseEntry,
  postSaleEntry,
  postSetOffEntry,
  reverseSetOffEntry,
  reversePurchaseEntry,
  reverseSaleEntry,
} = require("./ledgerDocumentPosting");

// 042 adds the column `postJournalEntry` writes for a replayed document, so the rig reads it too:
// a schema this rig builds without it is not the schema the product runs.
const MIGRATION_SQL = ["040_accounting_foundation.sql", "042_ledger_backfill.sql", "043_cash_sessions.sql", "047_fixed_assets.sql", "048_gst.sql"]
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");
const SUPPORTING_SCHEMA = `
  CREATE TABLE companies (id SERIAL PRIMARY KEY, company_name VARCHAR(180));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, branch_name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120));
  INSERT INTO companies (id, company_name) VALUES (1, 'THE PEP');
  INSERT INTO branches (id, company_id, branch_name) VALUES (1, 1, 'Main shop');
  INSERT INTO users (id, username) VALUES (1, 'owner');
`;

const COMPANY = 1;
const DAY = "2026-12-16";

/** Debits and credits of a built entry, as `{ ACCOUNT: paise }`, with the sign of its side. */
const byAccount = (lines) => {
  const totals = {};
  for (const line of lines) {
    const amount = (line.debit_paise || 0) - (line.credit_paise || 0);
    totals[line.account] = (totals[line.account] || 0) + amount;
  }
  return totals;
};

const assertBalanced = (lines) => {
  const debits = lines.reduce((sum, line) => sum + (line.debit_paise || 0), 0);
  const credits = lines.reduce((sum, line) => sum + (line.credit_paise || 0), 0);
  assert.equal(debits, credits, `debits ${debits} against credits ${credits}`);
  for (const line of lines) {
    assert.ok(
      (line.debit_paise > 0) !== (line.credit_paise > 0),
      `${line.account} carries both sides or neither`
    );
  }
};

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

const enablePosting = (db) =>
  db.query("UPDATE accounting_settings SET posting_enabled = TRUE WHERE company_id = $1", [COMPANY]);

test("the payment mode decides the account, and an unknown mode decides nothing", () => {
  assert.equal(paymentAccountFor("CASH"), "CASH_IN_HAND");
  assert.equal(paymentAccountFor("upi"), "UPI_CLEARING");
  assert.equal(paymentAccountFor("CARD"), "CARD_CLEARING");
  assert.equal(paymentAccountFor("BANK_TRANSFER"), "BANK");
  assert.equal(paymentAccountFor("CREDIT"), "CUSTOMER_RECEIVABLE");
  assert.equal(paymentAccountFor("BITCOIN"), null);
  assert.equal(refundAccountFor("CASH_REFUND"), "CASH_IN_HAND");
  assert.equal(refundAccountFor("CREDIT_NOTE"), "CUSTOMER_RECEIVABLE");
  assert.equal(refundAccountFor(""), null);
});

test("a cash bill: cash in, sales out, stock given up", () => {
  const { lines, error } = saleEntryLines({
    totalAmount: "500.00",
    totalCost: "320.00",
    payments: [{ mode: "CASH", amount: "500.00" }],
  });
  assert.equal(error, undefined);
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    CASH_IN_HAND: 50000,
    SALES: -50000,
    COST_OF_GOODS_SOLD: 32000,
    INVENTORY: -32000,
  });
});

test("a MIXED bill splits by mode, and other charges are Other Income, not sales", () => {
  const { lines } = saleEntryLines({
    totalAmount: "1150.00",
    otherChargesAmount: "150.00",
    totalCost: "600.00",
    payments: [
      { mode: "CASH", amount: "500.00" },
      { mode: "UPI", amount: "650.00" },
    ],
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    CASH_IN_HAND: 50000,
    UPI_CLEARING: 65000,
    SALES: -100000,
    OTHER_OPERATING_INCOME: -15000,
    COST_OF_GOODS_SOLD: 60000,
    INVENTORY: -60000,
  });
});

test("a credit bill and a part-paid bill both put the rest on the customer", () => {
  const credit = saleEntryLines({ totalAmount: "800.00", totalCost: "500.00", payments: [], customerId: 42 });
  assertBalanced(credit.lines);
  assert.deepEqual(byAccount(credit.lines), {
    CUSTOMER_RECEIVABLE: 80000,
    SALES: -80000,
    COST_OF_GOODS_SOLD: 50000,
    INVENTORY: -50000,
  });
  const receivable = credit.lines.find((line) => line.account === "CUSTOMER_RECEIVABLE");
  assert.equal(receivable.party_type, "CUSTOMER");
  assert.equal(receivable.party_id, 42, "the receivable names whose it is");

  const part = saleEntryLines({
    totalAmount: "800.00",
    totalCost: "500.00",
    payments: [{ mode: "CASH", amount: "300.00" }],
    customerId: 42,
  });
  assertBalanced(part.lines);
  assert.deepEqual(byAccount(part.lines), {
    CASH_IN_HAND: 30000,
    CUSTOMER_RECEIVABLE: 50000,
    SALES: -80000,
    COST_OF_GOODS_SOLD: 50000,
    INVENTORY: -50000,
  });
});

test("a bill whose cost is still provisional posts its money and not a cost of nothing", () => {
  const { lines } = saleEntryLines({
    totalAmount: "500.00",
    totalCost: 0,
    payments: [{ mode: "CASH", amount: "500.00" }],
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { CASH_IN_HAND: 50000, SALES: -50000 });
});

test("a bill the ledger cannot place is refused, and says what it could not place", () => {
  assert.match(
    saleEntryLines({ totalAmount: "500.00", payments: [{ mode: "BITCOIN", amount: "500.00" }] }).error,
    /BITCOIN/
  );
  assert.match(
    saleEntryLines({ totalAmount: "500.00", payments: [{ mode: "CASH", amount: "900.00" }] }).error,
    /paid more than it is worth/
  );
  assert.match(
    saleEntryLines({ totalAmount: "100.00", otherChargesAmount: "150.00" }).error,
    /other charges are more than the bill/
  );
  assert.match(saleEntryLines({ totalAmount: "abc" }).error, /no total/);
  assert.deepEqual(saleEntryLines({ totalAmount: 0 }).lines, [], "a bill of nothing posts nothing");
});

test("a bill's paise never drift: revenue is the remainder of the bill's own total", () => {
  // 0.1 + 0.2 arithmetic on each leg is what puts a ledger a paisa out. Other charges are taken
  // off the bill's total, never added up separately.
  const { lines } = saleEntryLines({
    totalAmount: "100.30",
    otherChargesAmount: "0.10",
    payments: [{ mode: "CASH", amount: "100.30" }],
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { CASH_IN_HAND: 10030, SALES: -10020, OTHER_OPERATING_INCOME: -10 });
});

test("a cash return pays money out and takes the stock back", () => {
  const { lines } = saleReturnEntryLines({
    totalReturnAmount: "400.00",
    totalCostAmount: "250.00",
    refundType: "CASH_REFUND",
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    SALES_RETURNS: 40000,
    CASH_IN_HAND: -40000,
    INVENTORY: 25000,
    COST_OF_GOODS_SOLD: -25000,
  });
});

test("a credit note moves no money: it reduces what the customer owes", () => {
  const { lines } = saleReturnEntryLines({
    totalReturnAmount: "400.00",
    totalCostAmount: "250.00",
    refundType: "CREDIT_NOTE",
    customerId: 42,
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    SALES_RETURNS: 40000,
    CUSTOMER_RECEIVABLE: -40000,
    INVENTORY: 25000,
    COST_OF_GOODS_SOLD: -25000,
  });
  assert.match(saleReturnEntryLines({ totalReturnAmount: "10", refundType: "VOUCHER" }).error, /VOUCHER/);
  assert.deepEqual(saleReturnEntryLines({ totalReturnAmount: 0, refundType: "CASH_REFUND" }).lines, []);
});

test("a receipt is money in against the receivable, never against itself", () => {
  const { lines } = customerReceiptEntryLines({ amount: "250.50", paymentMode: "UPI", customerId: 42 });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { UPI_CLEARING: 25050, CUSTOMER_RECEIVABLE: -25050 });
  assert.match(customerReceiptEntryLines({ amount: "100", paymentMode: "CREDIT" }).error, /cannot place/);
  assert.match(customerReceiptEntryLines({ amount: 0, paymentMode: "CASH" }).error, /no amount/);
});

test("with the switch off, nothing is written at all", async () => {
  await withLedger(async (db) => {
    const result = await inTransaction(db, () =>
      postSaleEntry(db, {
        sale: { id: 1, total_amount: "500.00", total_cost: "300.00", payment_mode: "CASH" },
        payments: [{ mode: "CASH", amount: "500.00" }],
        context: { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 },
      })
    );
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "POSTING_DISABLED");
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n, 0);
    assert.equal(await isPostingEnabled(db, COMPANY), false);
  });
});

test("with the switch off, a bill the ledger could not place is still saved", async () => {
  await withLedger(async (db) => {
    // The posting map is never even asked while the switch is off: a shop that is not using the
    // ledger yet must not have a bill refused by an accounting rule.
    const result = await inTransaction(db, () =>
      postSaleEntry(db, {
        sale: { id: 2, total_amount: "500.00", payment_mode: "BITCOIN" },
        payments: [{ mode: "BITCOIN", amount: "500.00" }],
        context: { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 },
      })
    );
    assert.equal(result.skipped, true);
    assert.equal(result.error, undefined);
  });
});

test("a cloud without migration 040 reads as off, not as broken", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    assert.equal(await isPostingEnabled(db, COMPANY), false, "a missing table is 'off'");
    await db.exec("CREATE TABLE accounting_settings (company_id INTEGER UNIQUE)");
    assert.equal(await isPostingEnabled(db, COMPANY), false, "a table without the column is 'off' too");
  } finally {
    await db.close();
  }
});

test("with the switch on, a bill posts, and the same bill again posts once", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const sale = { id: 7, total_amount: "500.00", other_charges_amount: "0", total_cost: "300.00", payment_mode: "CASH", customer_id: null };
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1, idempotencyKey: "op-1" };
    const first = await inTransaction(db, () =>
      postSaleEntry(db, { sale, payments: [{ mode: "CASH", amount: "500.00" }], context })
    );
    assert.equal(first.posted, true);
    assert.equal(first.entry.voucher_type, "SALES");
    assert.equal(first.entry.source_module, "sales");
    assert.equal(first.entry.source_ref, "7");

    const again = await inTransaction(db, () =>
      postSaleEntry(db, { sale, payments: [{ mode: "CASH", amount: "500.00" }], context })
    );
    assert.equal(again.replayed, true, "a retried push is answered, not posted twice");
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n, 1);
  });
});

test("with the switch on, a bill the ledger cannot place refuses the bill", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const result = await inTransaction(db, () =>
      postSaleEntry(db, {
        sale: { id: 8, total_amount: "500.00", payment_mode: "BITCOIN" },
        payments: [{ mode: "BITCOIN", amount: "500.00" }],
        context: { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 },
      })
    );
    assert.equal(result.posted, false);
    assert.equal(result.code, LEDGER_POSTING_FAILED);
    assert.match(result.error, /BITCOIN/);
    assert.equal(
      (await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n,
      0,
      "nothing half-written"
    );
  });
});

test("an edit reverses what the bill last posted, however many times it is edited", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 };
    await inTransaction(db, () =>
      postSaleEntry(db, {
        sale: { id: 11, total_amount: "500.00", total_cost: "300.00", payment_mode: "CASH" },
        payments: [{ mode: "CASH", amount: "500.00" }],
        context,
      })
    );

    for (const version of [2, 3]) {
      const reversal = await inTransaction(db, () =>
        reverseSaleEntry(db, { saleId: 11, reason: `edited to version ${version}`, context })
      );
      assert.equal(reversal.posted, true, `edit ${version} found a live entry to reverse`);
      const posted = await inTransaction(db, () =>
        postSaleEntry(db, {
          sale: { id: 11, total_amount: `${500 + version}.00`, total_cost: "300.00", payment_mode: "CASH" },
          payments: [{ mode: "CASH", amount: `${500 + version}.00` }],
          event: `EDIT:${version}`,
          context,
        })
      );
      assert.equal(posted.posted, true);
    }

    // One live entry, and the books net to the latest version of the bill.
    const live = await db.query(
      "SELECT source_event FROM journal_entries WHERE status = 'POSTED' AND reversal_of_entry_id IS NULL"
    );
    assert.deepEqual(live.rows.map((row) => row.source_event), ["EDIT:3"], "only the latest version stands");
    const cash = await db.query(
      `SELECT SUM(l.debit_paise - l.credit_paise)::bigint AS net
       FROM journal_entry_lines l JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE a.system_key = 'CASH_IN_HAND'`
    );
    assert.equal(String(cash.rows[0].net), "50300", "cash is the latest bill, not the sum of every version");
  });
});

test("a cancellation reverses the entry and leaves it in the books", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 };
    await inTransaction(db, () =>
      postSaleEntry(db, {
        sale: { id: 12, total_amount: "500.00", total_cost: "300.00", payment_mode: "CASH" },
        payments: [{ mode: "CASH", amount: "500.00" }],
        context,
      })
    );
    const cancelled = await inTransaction(db, () =>
      reverseSaleEntry(db, { saleId: 12, reason: "Invoice cancelled", context })
    );
    assert.equal(cancelled.posted, true);
    const entries = await db.query("SELECT source_event, status FROM journal_entries ORDER BY id");
    assert.deepEqual(entries.rows, [
      { source_event: "CREATE", status: "REVERSED" },
      { source_event: "REVERSE:CREATE", status: "POSTED" },
    ]);
    const net = await db.query(
      "SELECT SUM(debit_paise - credit_paise)::bigint AS net FROM journal_entry_lines"
    );
    assert.equal(String(net.rows[0].net), "0", "a cancelled bill leaves nothing behind in the books");

    const twice = await inTransaction(db, () =>
      reverseSaleEntry(db, { saleId: 12, reason: "Invoice cancelled", context })
    );
    assert.equal(twice.skipped, true, "cancelling again reverses nothing a second time");
  });
});

test("a bill written before the ledger was switched on has nothing to reverse, and says so", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const result = await inTransaction(db, () =>
      reverseSaleEntry(db, {
        saleId: 999,
        reason: "Invoice cancelled",
        context: { companyId: COMPANY, createdBy: 1 },
      })
    );
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "NEVER_POSTED");
    assert.equal(result.error, undefined, "an older bill's cancellation is not a failure");
  });
});

test("a credit purchase bill: stock in at landed cost, the supplier is owed", () => {
  const { lines } = purchaseEntryLines({ netPayable: "1000.00", paidAmount: 0, supplierId: 3 });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { INVENTORY: 100000, SUPPLIER_PAYABLE: -100000 });
  const payable = lines.find((line) => line.account === "SUPPLIER_PAYABLE");
  assert.equal(payable.party_id, 3, "the payable names whose it is");
});

test("a part-paid purchase bill splits between the supplier and the drawer", () => {
  const { lines } = purchaseEntryLines({
    netPayable: "1000.00",
    paidAmount: "400.00",
    paymentMode: "CASH",
    supplierId: 3,
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    INVENTORY: 100000,
    SUPPLIER_PAYABLE: -60000,
    CASH_IN_HAND: -40000,
  });
  // Inventory is the bill's net payable, which is what the lots carry as landed cost. The rebate
  // taken at bill time reduced that cost; it is not income here.
  const rebated = purchaseEntryLines({ netPayable: "980.00", paidAmount: 0, supplierId: 3 });
  assert.deepEqual(byAccount(rebated.lines), { INVENTORY: 98000, SUPPLIER_PAYABLE: -98000 });
});

test("an arrival with no bill posts nothing, and an overpaid bill is refused", () => {
  assert.deepEqual(purchaseEntryLines({ netPayable: 0 }).lines, [], "an arrival has no money yet");
  assert.match(
    purchaseEntryLines({ netPayable: "100.00", paidAmount: "200.00" }).error,
    /paid more than it is worth/
  );
  assert.match(purchaseEntryLines({ netPayable: "abc" }).error, /no net payable/);
});

test("a supplier payment: the payable goes down, and an early-payment rebate is income", () => {
  const { lines } = supplierPaymentEntryLines({
    amount: "980.00",
    rebateAmount: "20.00",
    paymentMode: "CASH",
    supplierId: 3,
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    SUPPLIER_PAYABLE: 100000,
    CASH_IN_HAND: -98000,
    PURCHASE_REBATE_RECEIVED: -2000,
  });
  assert.deepEqual(supplierPaymentEntryLines({ amount: 0, rebateAmount: 0, paymentMode: "CASH" }).lines, []);
});

test("waste is stock that left the lot and earned nothing, at what it cost", () => {
  const { lines } = wasteEntryLines({ costAmount: "90.00" });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { WASTAGE: 9000, INVENTORY: -9000 });
  assert.deepEqual(wasteEntryLines({ costAmount: 0 }).lines, []);
  assert.match(wasteEntryLines({ costAmount: "x" }).error, /no cost/);
});

test("capital, drawings, loans and deposits each post the way the balance sheet shows them", () => {
  const cases = [
    ["CAPITAL_IN", { CASH_IN_HAND: 100000, OWNER_CAPITAL: -100000 }],
    ["DRAWINGS", { OWNER_DRAWINGS: 100000, CASH_IN_HAND: -100000 }],
    ["LOAN_RECEIVED", { CASH_IN_HAND: 100000, LOANS_PAYABLE: -100000 }],
    ["DEPOSIT_PAID", { DEPOSITS_RECEIVABLE: 100000, CASH_IN_HAND: -100000 }],
    ["DEPOSIT_REFUNDED", { CASH_IN_HAND: 100000, DEPOSITS_RECEIVABLE: -100000 }],
  ];
  for (const [entryType, expected] of cases) {
    const { lines, error } = capitalEntryLines({ entryType, amount: "1000.00", paymentMode: "CASH" });
    assert.equal(error, undefined, `${entryType}: ${error}`);
    assertBalanced(lines);
    assert.deepEqual(byAccount(lines), expected, entryType);
  }
});

test("only a loan repayment carries interest, and only the interest is a cost", () => {
  const { lines } = capitalEntryLines({
    entryType: "LOAN_REPAID",
    amount: "1000.00",
    interestAmount: "40.00",
    paymentMode: "BANK_TRANSFER",
  });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    LOANS_PAYABLE: 100000,
    INTEREST_EXPENSE: 4000,
    BANK: -104000,
  });
  assert.match(
    capitalEntryLines({ entryType: "CAPITAL_IN", amount: "100", interestAmount: "5" }).error,
    /Only a loan repayment/
  );
  assert.match(capitalEntryLines({ entryType: "GIFT", amount: "100" }).error, /does not know/);
});

test("a bill received posts the arrival for the first time, and a join counts the day once", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 };

    // Two bills of the day, each posted when its bill came.
    for (const id of [21, 22]) {
      const posted = await inTransaction(db, () =>
        postPurchaseEntry(db, {
          purchase: { id, net_payable: "500.00", paid_amount: 0, supplier_id: 3 },
          context,
        })
      );
      assert.equal(posted.posted, true);
    }
    // Then the day is joined: 22 is absorbed into 21, whose total becomes the day's.
    const joined = await inTransaction(db, () => postPurchaseBillRestated(db, {
      purchase: { id: 21, net_payable: "1000.00", paid_amount: 0, supplier_id: 3 },
      absorbedIds: [22],
      reason: "day joined",
      context,
    }));
    assert.equal(joined.posted, true);
    assert.match(joined.entry.source_event, /^RESTATE:/, "the restatement names the entry it replaced");

    const payable = await db.query(
      `SELECT SUM(l.credit_paise - l.debit_paise)::bigint AS owed
       FROM journal_entry_lines l JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE a.system_key = 'SUPPLIER_PAYABLE'`
    );
    assert.equal(String(payable.rows[0].owed), "100000", "the day is owed once, not twice");

    const live = await db.query(
      `SELECT source_ref, source_event FROM journal_entries
       WHERE status = 'POSTED' AND reversal_of_entry_id IS NULL ORDER BY id`
    );
    assert.deepEqual(live.rows.map((row) => row.source_ref), ["21"], "only the surviving bill stands");
  });
});

test("a restatement run twice leaves the books at the same figure, not at twice it", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 };
    await inTransaction(db, () =>
      postPurchaseEntry(db, {
        purchase: { id: 31, net_payable: "500.00", paid_amount: 0, supplier_id: 3 },
        context,
      })
    );
    // In the app a replayed completion never reaches this code: the v3 operation guard answers it
    // with the stored response first. This proves the ledger survives it even so -- the second run
    // reverses the first restatement and posts the same figures again, so the shop still owes 700
    // once, and every version of the bill is still legible in the journal.
    for (const run of [1, 2]) {
      const posting = await inTransaction(db, () =>
        postPurchaseBillRestated(db, {
          purchase: { id: 31, net_payable: "700.00", paid_amount: 0, supplier_id: 3 },
          reason: `bill received (run ${run})`,
          context,
        })
      );
      assert.equal(posting.posted, true, `run ${run}`);
      assert.match(posting.entry.source_event, /^RESTATE:/);
    }

    const payable = await db.query(
      `SELECT SUM(l.credit_paise - l.debit_paise)::bigint AS owed
       FROM journal_entry_lines l JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE a.system_key = 'SUPPLIER_PAYABLE'`
    );
    assert.equal(String(payable.rows[0].owed), "70000", "the bill is owed at its new total, once");
    const live = await db.query(
      "SELECT COUNT(*)::int AS n FROM journal_entries WHERE status = 'POSTED' AND reversal_of_entry_id IS NULL"
    );
    assert.equal(live.rows[0].n, 1, "exactly one version of the bill stands");
  });
});

test("a cancelled purchase comes off the books and its stock value with it", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 };
    await inTransaction(db, () =>
      postPurchaseEntry(db, {
        purchase: { id: 41, net_payable: "500.00", paid_amount: "500.00", payment_mode: "CASH", supplier_id: 3 },
        context,
      })
    );
    const cancelled = await inTransaction(db, () =>
      reversePurchaseEntry(db, { purchaseId: 41, reason: "Purchase cancelled", context })
    );
    assert.equal(cancelled.posted, true);
    const net = await db.query("SELECT SUM(debit_paise - credit_paise)::bigint AS net FROM journal_entry_lines");
    assert.equal(String(net.rows[0].net), "0");
    const inventory = await db.query(
      `SELECT SUM(l.debit_paise - l.credit_paise)::bigint AS value
       FROM journal_entry_lines l JOIN ledger_accounts a ON a.id = l.ledger_account_id
       WHERE a.system_key = 'INVENTORY'`
    );
    assert.equal(String(inventory.rows[0].value), "0", "the stock value left with the bill");
  });
});

test("an expense lands in the account its category belongs to, and never nowhere", () => {
  assert.equal(expenseAccountFor("Rent"), "RENT_EXPENSE");
  assert.equal(expenseAccountFor("Staff Salary"), "SALARY_EXPENSE");
  assert.equal(expenseAccountFor("Loading / Hamali"), "FREIGHT_EXPENSE");
  assert.equal(expenseAccountFor("Packing Material"), "PACKING_CONSUMED");
  assert.equal(
    expenseAccountFor("Chai for the counter"),
    "GENERAL_EXPENSES",
    "a category nobody mapped is filed broadly, not refused: it is real money out"
  );

  const { lines } = expenseEntryLines({ amount: "300.00", category: "Rent", paymentMode: "CASH" });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { RENT_EXPENSE: 30000, CASH_IN_HAND: -30000 });
  const upi = expenseEntryLines({ amount: "300.00", category: "Other", paymentMode: "UPI" });
  assert.deepEqual(byAccount(upi.lines), { GENERAL_EXPENSES: 30000, UPI_CLEARING: -30000 });
  assert.deepEqual(expenseEntryLines({ amount: 0, category: "Rent" }).lines, []);
  assert.match(expenseEntryLines({ amount: "x", category: "Rent" }).error, /no amount/);
});

test("cash to bank and back is the same money in another place", () => {
  const deposit = contraEntryLines({ contraType: "CASH_TO_BANK", amount: "5000.00" });
  assertBalanced(deposit.lines);
  assert.deepEqual(byAccount(deposit.lines), { BANK: 500000, CASH_IN_HAND: -500000 });
  const withdrawal = contraEntryLines({ contraType: "BANK_TO_CASH", amount: "5000.00" });
  assertBalanced(withdrawal.lines);
  assert.deepEqual(byAccount(withdrawal.lines), { CASH_IN_HAND: 500000, BANK: -500000 });
  // No income and no cost on either: the P&L must not move when money is only carried to the bank.
  for (const lines of [deposit.lines, withdrawal.lines]) {
    for (const line of lines) {
      assert.ok(["BANK", "CASH_IN_HAND"].includes(line.account), `${line.account} does not belong here`);
    }
  }
  assert.match(contraEntryLines({ contraType: "SOMETHING", amount: "10" }).error, /does not know/);
  assert.deepEqual(contraEntryLines({ contraType: "CASH_TO_BANK", amount: 0 }).lines, []);
});

test("a cheque is bank money, not the cash drawer", () => {
  // CHEQUE is a mode the supplier-payment and packing-purchase forms both offer, and the cash book
  // has always counted it as bank. Without it in the map it fell through to the drawer, which is
  // the one way a ledger can disagree with the cash the shop can actually count.
  assert.equal(paymentAccountFor("CHEQUE"), "BANK");
  const { lines } = supplierPaymentEntryLines({ amount: "4000.00", paymentMode: "CHEQUE" });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { SUPPLIER_PAYABLE: 400000, BANK: -400000 });
});

test("a transfer between shops moves value, earns nothing, and both legs use one cost", () => {
  const movements = [
    { costAmount: "1050.00", inventoryBatchId: 7, productId: 3 },
    { costAmount: "450.50", inventoryBatchId: 9, productId: 4 },
  ];
  const dispatch = stockTransferDispatchLines({ movements });
  assertBalanced(dispatch.lines);
  assert.deepEqual(byAccount(dispatch.lines), { STOCK_IN_TRANSIT: 150050, INVENTORY: -150050 });
  // The lot is on the stock side, where it means something; transit has no lot of its own.
  const stockLines = dispatch.lines.filter((line) => line.account === "INVENTORY");
  assert.deepEqual(stockLines.map((line) => line.inventory_batch_id), [7, 9]);
  assert.equal(dispatch.lines.find((line) => line.account === "STOCK_IN_TRANSIT").inventory_batch_id, undefined);

  const receipt = stockTransferReceiptLines({ movements });
  assertBalanced(receipt.lines);
  assert.deepEqual(byAccount(receipt.lines), { INVENTORY: 150050, STOCK_IN_TRANSIT: -150050 });

  // Dispatch then receive leaves transit empty and the stock where it landed: that is the whole
  // point of the account, and a transfer that left a balance behind would be a transfer that
  // quietly lost or invented stock.
  const together = [...dispatch.lines, ...receipt.lines];
  assert.equal(byAccount(together).STOCK_IN_TRANSIT, 0);
  assert.equal(byAccount(together).INVENTORY, 0);

  // Nothing earned, nothing spent: a transfer is not a sale.
  for (const line of together) {
    assert.ok(["INVENTORY", "STOCK_IN_TRANSIT"].includes(line.account), `${line.account} does not belong on a transfer`);
  }

  assert.deepEqual(stockTransferDispatchLines({ movements: [] }).lines, []);
  assert.deepEqual(stockTransferDispatchLines({ movements: [{ costAmount: 0, inventoryBatchId: 1 }] }).lines, []);
  assert.match(stockTransferDispatchLines({ movements: [{ costAmount: -5 }] }).error, /no cost/);
});

test("stock found and stock missing both land in Stock Adjustment, not in income or waste", () => {
  const found = stockAdjustmentLines({ costAmount: "120.00", inventoryBatchId: 4, productId: 2 });
  assertBalanced(found.lines);
  assert.deepEqual(byAccount(found.lines), { INVENTORY: 12000, STOCK_ADJUSTMENT: -12000 });

  const missing = stockAdjustmentLines({ costAmount: "-120.00", inventoryBatchId: 4 });
  assertBalanced(missing.lines);
  assert.deepEqual(byAccount(missing.lines), { STOCK_ADJUSTMENT: 12000, INVENTORY: -12000 });
  assert.equal(missing.lines.find((line) => line.account === "INVENTORY").inventory_batch_id, 4);

  // Found stock is not income: nobody bought it, and showing it as income would flatter the day.
  for (const line of [...found.lines, ...missing.lines]) {
    assert.ok(["INVENTORY", "STOCK_ADJUSTMENT"].includes(line.account));
  }
  assert.deepEqual(stockAdjustmentLines({ costAmount: 0 }).lines, []);
  assert.match(stockAdjustmentLines({ costAmount: "x" }).error, /no value/);
});

test("opening stock is stock against an unexplained position, never owner capital", () => {
  // The owner's own account of how the shop began: "shuruat 0 se kri thi, logo ne credit pr maal
  // diya tha". A backfill that invented a capital figure would be putting words in his mouth.
  const { lines } = openingStockLines({ costAmount: "25000.00", inventoryBatchId: 11, productId: 5 });
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), { INVENTORY: 2500000, OPENING_BALANCE_SUSPENSE: -2500000 });
  for (const line of lines) {
    assert.notEqual(line.account, "OWNER_CAPITAL", "opening stock is not capital somebody put in");
  }
  assert.deepEqual(openingStockLines({ costAmount: 0 }).lines, []);
  assert.match(openingStockLines({ costAmount: -1 }).error, /no value/);
});

test("every call site in server.js refuses the document when its posting fails", () => {
  const server = readFileSync(path.join(__dirname, "server.js"), "utf8");
  const postings = [...server.matchAll(
    /\b(postSaleEntry|postSaleReturnEntry|postPurchaseEntry|postPurchaseBillRestated|postWasteEntry|postCapitalEntry|postExpenseEntry|postContraEntry|postCustomerReceiptEntry|postSupplierPaymentEntry|postOpeningStockEntry|postStockAdjustmentEntry|postLotStatusEntry|restateExpenseEntry|restateCustomerReceiptEntry|restateSupplierPaymentEntry|reverseExpenseEntry|reverseCustomerReceiptEntry|reverseSupplierPaymentEntry|reverseSaleEntry|reverseSaleReturnEntry|reversePurchaseEntry|reverseWasteEntry|reverseCapitalEntry)\(/g
  )].filter((match) => match.index > server.indexOf("const rejectLedgerPosting"));
  assert.ok(postings.length >= 35, `expected every money path to be wired, found ${postings.length}`);
  // Each call's result is checked, and a failure either rolls the request back or refuses the sync
  // operation. A posting whose error is dropped is a document the books do not know about.
  const checks = [...server.matchAll(/if \((\w+)\.error\) (?:return rejectLedgerPosting|\{\s*\n\s*return rejectOperation)/g)];
  assert.ok(
    checks.length >= postings.length,
    `every posting call must be checked: ${postings.length} calls, ${checks.length} checks`
  );
});

/**
 * A set-off: one firm that both buys from the shop and sells to it, its two accounts settled
 * against each other. Until 18 Dec 2026 nothing posted it -- it was the one money document that
 * reached the operational tables and no ledger at all.
 */
test("a set-off moves no money: the receivable and the payable both come down", () => {
  const { lines, error } = setOffEntryLines({ amount: "1000.50", customerId: 7, supplierId: 9 });
  assert.equal(error, undefined);
  assertBalanced(lines);
  assert.deepEqual(byAccount(lines), {
    SUPPLIER_PAYABLE: 100050,
    CUSTOMER_RECEIVABLE: -100050,
  });
  // No cash, no bank, no clearing account anywhere in it.
  for (const line of lines) {
    assert.ok(
      !["CASH_IN_HAND", "BANK", "UPI_CLEARING", "CARD_CLEARING"].includes(line.account),
      `${line.account} is money, and a set-off moves none`,
    );
  }
  // Each side carries its own party, so both ledgers show the settlement.
  assert.deepEqual(
    lines.map((line) => [line.account, line.party_type, line.party_id]),
    [["SUPPLIER_PAYABLE", "SUPPLIER", 9], ["CUSTOMER_RECEIVABLE", "CUSTOMER", 7]],
  );
  assert.match(setOffEntryLines({ amount: 0 }).error, /no amount/);
  assert.match(setOffEntryLines({ amount: -5 }).error, /no amount/);
});

test("half of a set-off is refused by both payment doors, and never lands in the cash drawer", () => {
  // The supplier-payment builder falls back to CASH_IN_HAND for a mode it does not know, and
  // SET_OFF is a mode `supplier_payments` really carries -- so the half would have credited the
  // drawer for money that never left the shop, and the drawer would have read short for ever.
  const payment = supplierPaymentEntryLines({ amount: "1000.50", paymentMode: "SET_OFF", supplierId: 9 });
  assert.equal(payment.lines, undefined);
  assert.equal(payment.error, SET_OFF_HALF_REFUSAL);
  const receipt = customerReceiptEntryLines({ amount: "1000.50", paymentMode: "SET_OFF", customerId: 7 });
  assert.equal(receipt.lines, undefined);
  assert.equal(receipt.error, SET_OFF_HALF_REFUSAL);
  // Lower case and padding are the same mode.
  assert.equal(supplierPaymentEntryLines({ amount: 10, paymentMode: " set_off " }).error, SET_OFF_HALF_REFUSAL);
  // And a mode it genuinely does not know still goes to the drawer, as before.
  assert.deepEqual(
    byAccount(supplierPaymentEntryLines({ amount: "100.00", paymentMode: "BARTER" }).lines),
    { SUPPLIER_PAYABLE: 10000, CASH_IN_HAND: -10000 },
  );
});

test("a set-off posts once per set_off_ref, and cancelling it reverses that one voucher", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const setOffRef = "SETOFF-3-9f1c2d7e";
    const context = { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 };
    const posted = await inTransaction(db, () =>
      postSetOffEntry(db, { setOffRef, amount: "1000.50", customerId: 7, supplierId: 9, context })
    );
    assert.equal(posted.error, undefined);
    assert.equal(posted.posted, true);

    const entries = await db.query(
      "SELECT voucher_type, source_module, source_ref, source_event, status, total_debit_paise FROM journal_entries ORDER BY id"
    );
    assert.equal(entries.rows.length, 1);
    assert.equal(entries.rows[0].voucher_type, "SET_OFF");
    assert.equal(entries.rows[0].source_module, "party_set_offs");
    assert.equal(entries.rows[0].source_ref, setOffRef);
    assert.equal(Number(entries.rows[0].total_debit_paise), 100050);

    // The same set-off again is a replay, not a second settlement.
    const again = await inTransaction(db, () =>
      postSetOffEntry(db, { setOffRef, amount: "1000.50", customerId: 7, supplierId: 9, context })
    );
    assert.equal(again.error, undefined);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n, 1);

    const reversed = await inTransaction(db, () =>
      reverseSetOffEntry(db, { setOffRef, reason: "Set-off cancelled: entered twice", context })
    );
    assert.equal(reversed.error, undefined);
    assert.equal(reversed.posted, true);

    const after = await db.query("SELECT status FROM journal_entries ORDER BY id");
    assert.deepEqual(after.rows.map((row) => row.status), ["REVERSED", "POSTED"]);
    // The pair nets to nothing: neither account is left moved.
    const net = await db.query(
      `SELECT a.system_key, SUM(l.debit_paise - l.credit_paise)::bigint AS net
       FROM journal_entry_lines l
       JOIN ledger_accounts a ON a.id = l.ledger_account_id
       GROUP BY a.system_key`
    );
    for (const row of net.rows) assert.equal(Number(row.net), 0, `${row.system_key} is left moved`);
  });
});

test("a set-off with no amount the ledger can place refuses the document", async () => {
  await withLedger(async (db) => {
    await enablePosting(db);
    const result = await inTransaction(db, () =>
      postSetOffEntry(db, {
        setOffRef: "SETOFF-4-0000",
        amount: 0,
        customerId: 7,
        supplierId: 9,
        context: { companyId: COMPANY, branchId: 1, transactionDate: DAY, createdBy: 1 },
      })
    );
    assert.equal(result.code, LEDGER_POSTING_FAILED);
    assert.match(result.error, /no amount/);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM journal_entries")).rows[0].n, 0);
  });
});
