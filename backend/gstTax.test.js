"use strict";

/**
 * GST, proved against the real migrations in PGlite.
 *
 * What these tests are guarding:
 *
 * - taxable value and tax always add back to exactly the total the customer paid
 * - an odd paisa is never dropped between CGST and SGST
 * - **a missing rate stays missing**: it never becomes 0%, because most fresh fruit genuinely IS
 *   0% and the two mean entirely different things on a return
 * - 0% is stored and reported as a real rate
 * - the summary is read from the ledger accounts, not summed a second time over bills, and counts
 *   both an entry and its reversal (the PR #119 rule)
 * - the readiness list names everything standing between the shop and switching GST on
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  GST_ACCOUNTS,
  gstReadiness,
  gstSummary,
  listRates,
  purchaseTaxLines,
  rateFor,
  retireRate,
  saleTaxLines,
  saveRate,
  splitTax,
} = require("./gstTax");
const { postJournalEntry, reverseJournalEntry } = require("./ledgerPosting");

const MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "044_payment_settlements.sql",
  "045_bank_reconciliation.sql",
  "046_period_lock_and_corrections.sql",
  "047_fixed_assets.sql",
  "048_gst.sql",
];
const MIGRATION_SQL = MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

const SUPPORTING_SCHEMA = `
  CREATE TABLE companies (id SERIAL PRIMARY KEY, company_name VARCHAR(120));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, branch_name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120), full_name VARCHAR(160));
  CREATE TABLE products (id SERIAL PRIMARY KEY, product_name VARCHAR(160), active BOOLEAN DEFAULT TRUE);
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

test("taxable value and tax always add back to exactly what the customer paid", () => {
  // Inclusive prices, which is how a fruit shop's board works: ₹80 on the board, ₹80 in the hand.
  for (const total of [80, 100, 99.99, 1, 0.01, 12345.67, 7]) {
    for (const rate of [0, 5, 12, 18, 28, 2.5]) {
      const split = splitTax({ totalAmount: total, ratePercent: rate });
      assert.equal(split.error, undefined);
      assert.equal(
        split.taxablePaise + split.taxPaise,
        Math.round(total * 100),
        `${total} at ${rate}% must add back to the bill`,
      );
      const parts = Object.values(split.parts).reduce((sum, paise) => sum + paise, 0);
      assert.equal(parts, split.taxPaise, "and the halves must add to the whole tax");
    }
  }
});

test("an odd paisa goes somewhere rather than nowhere", () => {
  // 105 at 5% inclusive: taxable 100, tax 5.00 -> 250 and 250 paise. Find a case with an odd total.
  const split = splitTax({ totalAmount: 100.03, ratePercent: 5 });
  assert.equal(split.taxablePaise + split.taxPaise, 10003);
  assert.equal(split.parts.CGST + split.parts.SGST, split.taxPaise);
  // Whichever half takes it is arbitrary; that it is not dropped is not.
  assert.ok(split.parts.CGST >= split.parts.SGST);
  assert.ok(split.parts.CGST - split.parts.SGST <= 1);
});

test("a missing rate stays missing and never becomes nil-rated", () => {
  for (const rate of [null, undefined, "", "abc", -1, 101]) {
    const split = splitTax({ totalAmount: 100, ratePercent: rate });
    assert.ok(split.error, `${rate} must be refused`);
    assert.match(split.error, /different things/i);
    assert.equal(split.taxPaise, undefined, "no figure at all, not a figure of nothing");
  }
  // And 0 IS a rate, which is the right one for most fresh fruit.
  const nil = splitTax({ totalAmount: 100, ratePercent: 0 });
  assert.equal(nil.error, undefined);
  assert.equal(nil.taxPaise, 0);
  assert.equal(nil.taxablePaise, 10000);
  assert.equal(nil.ratePercent, 0);
});

test("tax on a sale comes out of revenue and nothing else moves", () => {
  const taxed = saleTaxLines({ revenueAmount: 1180, ratePercent: 18 });
  assert.equal(taxed.error, undefined);
  // 1180 inclusive at 18% is 1000 taxable and 180 tax.
  assert.equal(taxed.split.taxablePaise, 100000);
  assert.equal(taxed.revenueReductionPaise, 18000);
  assert.deepEqual(
    taxed.lines.map((line) => [line.account, line.credit_paise]),
    [[GST_ACCOUNTS.OUTPUT.CGST, 9000], [GST_ACCOUNTS.OUTPUT.SGST, 9000]],
  );
  // Nil-rated posts no tax line at all, rather than two lines of zero.
  assert.deepEqual(saleTaxLines({ revenueAmount: 1180, ratePercent: 0 }).lines, []);
  // Inter-state is one line at the full rate.
  const inter = saleTaxLines({ revenueAmount: 1180, ratePercent: 18, interState: true });
  assert.deepEqual(inter.lines.map((line) => line.account), [GST_ACCOUNTS.OUTPUT.IGST]);
  assert.equal(inter.lines[0].credit_paise, 18000);
});

test("tax on a purchase is an asset the shop can set against what it owes", () => {
  const taxed = purchaseTaxLines({ costAmount: 1050, ratePercent: 5 });
  assert.deepEqual(
    taxed.lines.map((line) => [line.account, line.debit_paise]),
    [[GST_ACCOUNTS.INPUT.CGST, 2500], [GST_ACCOUNTS.INPUT.SGST, 2500]],
  );
  assert.equal(taxed.split.taxablePaise, 100000);
});

test("prices that do not include tax add it on top instead of working it back out", () => {
  const onTop = splitTax({ totalAmount: 1000, ratePercent: 18, pricesIncludeTax: false });
  assert.equal(onTop.taxablePaise, 100000, "the price is the taxable value");
  assert.equal(onTop.taxPaise, 18000, "and the tax is added");
  // This is the assumption a CA has to confirm, which is why it is a setting and not buried.
  const inclusive = splitTax({ totalAmount: 1000, ratePercent: 18, pricesIncludeTax: true });
  assert.equal(inclusive.taxablePaise, 84746);
  assert.equal(inclusive.taxPaise, 15254);
});

test("a rate is stored per HSN code and date, and 0% is a real stored rate", async () => {
  await withShop(async (db) => {
    await inTransaction(db, () => saveRate(db, { hsnCode: "0804", description: "Fresh fruit", ratePercent: 0, effectiveFrom: "2026-04-01", companyId: COMPANY, userId: 1 }));
    await inTransaction(db, () => saveRate(db, { hsnCode: "2009", description: "Fruit juice", ratePercent: 12, effectiveFrom: "2026-04-01", confirmed: true, confirmationNote: "CA checked", companyId: COMPANY, userId: 1 }));

    const fruit = await rateFor(db, { hsnCode: "0804", asAt: DAY, companyId: COMPANY });
    assert.equal(fruit.ratePercent, 0, "nil-rated, which is a rate");
    assert.equal(fruit.confirmed, false);
    const juice = await rateFor(db, { hsnCode: "2009", asAt: DAY, companyId: COMPANY });
    assert.equal(juice.ratePercent, 12);
    assert.equal(juice.confirmed, true);

    // An HSN nobody has entered has NO rate. Not zero.
    assert.equal(await rateFor(db, { hsnCode: "9999", asAt: DAY, companyId: COMPANY }), null);
    assert.equal(await rateFor(db, { hsnCode: "", asAt: DAY, companyId: COMPANY }), null);
    // And a rate that starts later is not in force today.
    await inTransaction(db, () => saveRate(db, { hsnCode: "2009", ratePercent: 18, effectiveFrom: "2027-04-01", companyId: COMPANY, userId: 1 }));
    assert.equal((await rateFor(db, { hsnCode: "2009", asAt: DAY, companyId: COMPANY })).ratePercent, 12);
    assert.equal((await rateFor(db, { hsnCode: "2009", asAt: "2027-06-01", companyId: COMPANY })).ratePercent, 18);

    const rates = await listRates(db, { companyId: COMPANY });
    assert.equal(rates.length, 3);
    // A retired rate is never deleted: a return already filed was read off it.
    await retireRate(db, { rateId: rates[0].id, companyId: COMPANY });
    assert.equal((await listRates(db, { companyId: COMPANY })).length, 3);
  });
});

test("a nonsense rate is refused, and nil is not nonsense", async () => {
  await withShop(async (db) => {
    assert.match((await inTransaction(db, () => saveRate(db, { ratePercent: 5, effectiveFrom: DAY, companyId: COMPANY }))).error.message, /HSN code/i);
    assert.match((await inTransaction(db, () => saveRate(db, { hsnCode: "0804", ratePercent: 101, effectiveFrom: DAY, companyId: COMPANY }))).error.message, /between 0 and 100/i);
    assert.match((await inTransaction(db, () => saveRate(db, { hsnCode: "0804", ratePercent: null, effectiveFrom: DAY, companyId: COMPANY }))).error.message, /Enter 0 if it is nil-rated/i);
    assert.match((await inTransaction(db, () => saveRate(db, { hsnCode: "0804", ratePercent: 5, effectiveFrom: "", companyId: COMPANY }))).error.message, /from which date/i);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM gst_rates")).rows[0].n, 0);
  });
});

test("the summary is read from the ledger, and a correction nets to nothing", async () => {
  await withShop(async (db) => {
    const sale = await inTransaction(db, () =>
      postJournalEntry(db, {
        companyId: COMPANY, branchId: BRANCH, voucherType: "SALE", transactionDate: DAY,
        sourceModule: "sales", sourceRef: "1", sourceEvent: "CREATE", createdBy: 1,
        lines: [
          { account: "CASH_IN_HAND", debit_paise: 118000 },
          { account: "SALES", credit_paise: 100000 },
          { account: "CGST_PAYABLE", credit_paise: 9000 },
          { account: "SGST_PAYABLE", credit_paise: 9000 },
        ],
      }));
    await inTransaction(db, () =>
      postJournalEntry(db, {
        companyId: COMPANY, branchId: BRANCH, voucherType: "PURCHASE", transactionDate: DAY,
        sourceModule: "purchases", sourceRef: "1", sourceEvent: "CREATE", createdBy: 1,
        lines: [
          { account: "INVENTORY", debit_paise: 50000 },
          { account: "CGST_INPUT", debit_paise: 2500 },
          { account: "SGST_INPUT", debit_paise: 2500 },
          { account: "SUPPLIER_PAYABLE", credit_paise: 55000 },
        ],
      }));

    let summary = await gstSummary(db, { dateFrom: DAY, dateTo: DAY, branchId: BRANCH, companyId: COMPANY });
    assert.deepEqual(summary.output, { CGST: 90, SGST: 90, IGST: 0 });
    assert.deepEqual(summary.input, { CGST: 25, SGST: 25, IGST: 0 });
    assert.equal(summary.outputTotal, 180);
    assert.equal(summary.inputTotal, 50);
    assert.equal(summary.netPayable, 130);

    // A correction marks the original REVERSED and posts the opposite, so the pair already nets to
    // nothing. Filtering on status = 'POSTED' would leave the reversal standing alone and take the
    // tax off twice -- the PR #119 rule.
    await inTransaction(db, () => reverseJournalEntry(db, { entryId: sale.entry.id, reason: "Billed twice", createdBy: 1, transactionDate: DAY }));
    summary = await gstSummary(db, { dateFrom: DAY, dateTo: DAY, branchId: BRANCH, companyId: COMPANY });
    assert.deepEqual(summary.output, { CGST: 0, SGST: 0, IGST: 0 }, "the sale and its reversal cancel exactly");
    assert.equal(summary.netPayable, -50, "only the purchase's input credit is left");
  });
});

test("the readiness list names everything standing between the shop and switching GST on", async () => {
  await withShop(async (db) => {
    await db.query("INSERT INTO products (product_name) VALUES ('Kinnow'), ('Apple')");

    let ready = await gstReadiness(db, { companyId: COMPANY, settings: { gst_enabled: false } });
    assert.equal(ready.gstEnabled, false);
    assert.equal(ready.reviewedByProfessional, false);
    assert.equal(ready.unsetProductCount, 2);
    assert.deepEqual(ready.unsetProductNames, ["Apple", "Kinnow"]);
    assert.ok(ready.blockers.some((line) => /tax professional/i.test(line)));
    assert.ok(ready.blockers.some((line) => /No GST rate has been entered/i.test(line)));
    assert.ok(ready.blockers.some((line) => /no HSN code/i.test(line)));

    await inTransaction(db, () => saveRate(db, { hsnCode: "0804", ratePercent: 0, effectiveFrom: "2026-04-01", companyId: COMPANY, userId: 1 }));
    ready = await gstReadiness(db, { companyId: COMPANY, settings: { gst_enabled: false } });
    assert.ok(ready.blockers.some((line) => /not been confirmed/i.test(line)), "an unconfirmed rate is itself a blocker");

    await db.query("UPDATE products SET hsn_code = '0804'");
    await inTransaction(db, () => saveRate(db, { hsnCode: "0804", ratePercent: 0, effectiveFrom: "2026-04-01", confirmed: true, confirmationNote: "CA Sharma, 18 Dec", companyId: COMPANY, userId: 1 }));
    ready = await gstReadiness(db, {
      companyId: COMPANY,
      settings: { gst_enabled: false, gst_reviewed_by_professional: true, gst_review_note: "CA Sharma" },
    });
    assert.deepEqual(ready.blockers, [], "nothing left in the way");
    assert.equal(ready.unsetProductCount, 0);
    assert.equal(ready.reviewNote, "CA Sharma");
  });
});

test("GST ships switched off, and the migration does not change a single figure", async () => {
  await withShop(async (db) => {
    const settings = await db.query("SELECT gst_enabled, gst_reviewed_by_professional, gst_prices_include_tax FROM accounting_settings WHERE company_id = 1");
    assert.equal(settings.rows[0].gst_enabled, false, "the whole point: nothing changes until the owner says so");
    assert.equal(settings.rows[0].gst_reviewed_by_professional, false);
    assert.equal(settings.rows[0].gst_prices_include_tax, true);

    // The six accounts exist and hold nothing.
    const accounts = await db.query(
      `SELECT la.system_key, COALESCE(SUM(jel.debit_paise + jel.credit_paise), 0) AS moved
       FROM ledger_accounts la
       LEFT JOIN journal_entry_lines jel ON jel.ledger_account_id = la.id
       WHERE la.system_key = ANY($1::text[])
       GROUP BY la.system_key
       ORDER BY la.system_key`,
      [[...Object.values(GST_ACCOUNTS.OUTPUT), ...Object.values(GST_ACCOUNTS.INPUT)]]
    );
    assert.equal(accounts.rows.length, 6);
    for (const row of accounts.rows) assert.equal(Number(row.moved), 0);
  });
});
