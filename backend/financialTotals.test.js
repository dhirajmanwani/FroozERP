"use strict";

/**
 * One definition of profit.
 *
 * Before `financialTotals.js` the same figure was worked out in four places that did not agree: the
 * per-bill `sales.profit`, the dashboard's net-profit trend, `/reports/summary`'s day-to-day
 * `net_profit`, and the P&L / balance sheet. On any day carrying a POS other charge, a sale return
 * or a supplier rebate they showed different money.
 *
 * The tests below run the real SQL against a real Postgres (PGlite) over one seeded day and assert
 * that the three surfaces reach the same number, and that each of the three terms that used to be
 * missing is actually there.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const {
  FINANCIAL_TOTALS_EARLIEST_DATE,
  financialTotalsSql,
  netProfitFromParts,
  profitAndLossFromTotals,
} = require("./financialTotals");

const BRANCH = 1;
const DAY = "2026-12-10";

// A day with every term in it: bills of 2,000 carrying 150 of crate charges, a 400 refund on stock
// that had cost 250, lot cost of 1,200 on what was sold, 300 of expenses, 90 of waste at cost, and
// a 60 rebate taken when paying a supplier.
const SCHEMA = `
  CREATE TABLE sales (
    id SERIAL PRIMARY KEY, branch_id INTEGER, sale_date DATE, sale_status VARCHAR(20),
    total_amount NUMERIC(14, 2), total_cost NUMERIC(14, 2), profit NUMERIC(14, 2),
    other_charges_amount NUMERIC(14, 2) DEFAULT 0
  );
  CREATE TABLE sale_returns (
    id SERIAL PRIMARY KEY, branch_id INTEGER, return_date DATE,
    total_return_amount NUMERIC(14, 2), total_cost_amount NUMERIC(14, 2),
    return_status VARCHAR(20) DEFAULT 'ACTIVE'
  );
  CREATE TABLE purchases (
    id SERIAL PRIMARY KEY, branch_id INTEGER, purchase_date DATE, purchase_status VARCHAR(20),
    purchase_bill_status VARCHAR(30), net_payable NUMERIC(14, 2), total_amount NUMERIC(14, 2),
    mandi_tax_amount NUMERIC(14, 2) DEFAULT 0, freight_charges NUMERIC(14, 2) DEFAULT 0,
    labour_charges NUMERIC(14, 2) DEFAULT 0, other_charges NUMERIC(14, 2) DEFAULT 0,
    rebate_amount NUMERIC(14, 2) DEFAULT 0
  );
  CREATE TABLE supplier_payments (
    id SERIAL PRIMARY KEY, branch_id INTEGER, payment_date DATE, cancelled BOOLEAN DEFAULT FALSE,
    rebate_amount NUMERIC(14, 2) DEFAULT 0
  );
  CREATE TABLE expenses (
    id SERIAL PRIMARY KEY, branch_id INTEGER, expense_date DATE, amount NUMERIC(14, 2),
    active BOOLEAN DEFAULT TRUE, status VARCHAR(20) DEFAULT 'ACTIVE'
  );
  CREATE TABLE waste_entries (
    id SERIAL PRIMARY KEY, branch_id INTEGER, waste_date DATE, cost_amount NUMERIC(14, 2),
    waste_status VARCHAR(20) DEFAULT 'ACTIVE'
  );
  CREATE TABLE capital_entries (
    id SERIAL PRIMARY KEY, branch_id INTEGER, entry_date DATE, entry_type VARCHAR(30),
    amount NUMERIC(14, 2) DEFAULT 0, interest_amount NUMERIC(14, 2) DEFAULT 0,
    entry_status VARCHAR(20) DEFAULT 'ACTIVE'
  );

  -- 2,000 of bills, 150 of it crate charges, costing 1,200. profit = 2000 - 150 - 1200 = 650.
  INSERT INTO sales (branch_id, sale_date, sale_status, total_amount, total_cost, profit, other_charges_amount)
    VALUES (1, '${DAY}', 'COMPLETED', 2000, 1200, 650, 150);
  -- A cancelled bill counts nowhere, and a NULL status is a completed bill, not a cancelled one.
  INSERT INTO sales (branch_id, sale_date, sale_status, total_amount, total_cost, profit, other_charges_amount)
    VALUES (1, '${DAY}', 'CANCELLED', 5000, 4000, 1000, 0);
  INSERT INTO sales (branch_id, sale_date, sale_status, total_amount, total_cost, profit, other_charges_amount)
    VALUES (1, '${DAY}', NULL, 100, 60, 40, 0);
  -- Another shop's day, which must not appear in this branch's figures.
  INSERT INTO sales (branch_id, sale_date, sale_status, total_amount, total_cost, profit, other_charges_amount)
    VALUES (2, '${DAY}', 'COMPLETED', 9999, 1, 9998, 0);

  INSERT INTO sale_returns (branch_id, return_date, total_return_amount, total_cost_amount)
    VALUES (1, '${DAY}', 400, 250);
  INSERT INTO purchases (branch_id, purchase_date, purchase_status, purchase_bill_status, net_payable, total_amount, mandi_tax_amount, rebate_amount)
    VALUES (1, '${DAY}', 'ACTIVE', 'BILL_COMPLETED', 800, 800, 20, 10);
  INSERT INTO purchases (branch_id, purchase_date, purchase_status, purchase_bill_status, net_payable, total_amount)
    VALUES (1, '${DAY}', 'ACTIVE', 'BILL_PENDING', 500, 500);
  INSERT INTO supplier_payments (branch_id, payment_date, cancelled, rebate_amount)
    VALUES (1, '${DAY}', FALSE, 60);
  INSERT INTO supplier_payments (branch_id, payment_date, cancelled, rebate_amount)
    VALUES (1, '${DAY}', TRUE, 900);
  INSERT INTO expenses (branch_id, expense_date, amount, active, status)
    VALUES (1, '${DAY}', 300, TRUE, 'ACTIVE');
  INSERT INTO expenses (branch_id, expense_date, amount, active, status)
    VALUES (1, '${DAY}', 700, FALSE, 'CANCELLED');
  INSERT INTO waste_entries (branch_id, waste_date, cost_amount, waste_status)
    VALUES (1, '${DAY}', 90, 'ACTIVE');
  INSERT INTO waste_entries (branch_id, waste_date, cost_amount, waste_status)
    VALUES (1, '${DAY}', 500, 'CANCELLED');
  -- A loan repayment: 1,000 of principal, which is not a cost, and 40 of interest, which is.
  INSERT INTO capital_entries (branch_id, entry_date, entry_type, amount, interest_amount, entry_status)
    VALUES (1, '${DAY}', 'LOAN_REPAID', 1000, 40, 'ACTIVE');
  -- Capital the owner put in is not income, and a cancelled entry counts nowhere.
  INSERT INTO capital_entries (branch_id, entry_date, entry_type, amount, interest_amount, entry_status)
    VALUES (1, '${DAY}', 'CAPITAL_IN', 5000, 0, 'ACTIVE');
  INSERT INTO capital_entries (branch_id, entry_date, entry_type, amount, interest_amount, entry_status)
    VALUES (1, '${DAY}', 'LOAN_REPAID', 2000, 700, 'CANCELLED');
  -- Another shop's loan interest, which must not reach this shop's profit.
  INSERT INTO capital_entries (branch_id, entry_date, entry_type, amount, interest_amount, entry_status)
    VALUES (2, '${DAY}', 'LOAN_REPAID', 100, 55, 'ACTIVE');
`;

// gross profit = (2000 + 100 - 150 - 400) - (1200 + 60 - 250) = 1550 - 1010 = 540
// net profit   = 540 + 150 (crate) + 60 (rebate) - 300 (expenses) - 90 (waste)
//                - 40 (loan interest) = 320
const EXPECTED_GROSS_PROFIT = 540;
const EXPECTED_NET_PROFIT = 320;

const withDatabase = async (run) => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(SCHEMA);
    return await run(db);
  } finally {
    await db.close();
  }
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

test("the shared totals SQL answers the P&L, over real rows", async () => {
  await withDatabase(async (db) => {
    const result = await db.query(financialTotalsSql(), [DAY, DAY, BRANCH]);
    const figures = profitAndLossFromTotals(result.rows[0]);
    assert.equal(round2(figures.grossSales), 2100, "the cancelled bill is out, the NULL-status bill is in");
    assert.equal(round2(figures.otherIncome), 150);
    assert.equal(round2(figures.salesReturns), 400);
    assert.equal(round2(figures.salesRevenue), 1550, "bills less their charges less the refunds");
    assert.equal(round2(figures.costOfGoodsSold), 1010, "lot cost of what was sold, less what came back");
    assert.equal(round2(figures.grossProfit), EXPECTED_GROSS_PROFIT);
    assert.equal(round2(figures.supplierRebateReceived), 60, "the cancelled payment's rebate is out");
    assert.equal(round2(figures.expenses), 300, "the cancelled expense is out");
    assert.equal(round2(figures.wasteLoss), 90, "the cancelled waste entry is out");
    assert.equal(round2(figures.netProfit), EXPECTED_NET_PROFIT);
  });
});

test("gross profit equals what the counter already shows: SUM(sales.profit) less the return margin", async () => {
  await withDatabase(async (db) => {
    const posted = await db.query(`
      SELECT COALESCE(SUM(profit), 0) AS profit FROM sales
      WHERE branch_id = $1 AND COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED' AND sale_date = $2
    `, [BRANCH, DAY]);
    const returns = await db.query(`
      SELECT COALESCE(SUM(total_return_amount - total_cost_amount), 0) AS margin FROM sale_returns
      WHERE branch_id = $1 AND return_date = $2
    `, [BRANCH, DAY]);
    const fromBills = Number(posted.rows[0].profit) - Number(returns.rows[0].margin);
    assert.equal(round2(fromBills), EXPECTED_GROSS_PROFIT, "650 + 40 - 150 = 540");

    const totals = await db.query(financialTotalsSql(), [DAY, DAY, BRANCH]);
    assert.equal(round2(profitAndLossFromTotals(totals.rows[0]).grossProfit), round2(fromBills));
  });
});

test("the as-at balance sheet and the ranged P&L read the same SQL", async () => {
  await withDatabase(async (db) => {
    const ranged = await db.query(financialTotalsSql(), [DAY, DAY, BRANCH]);
    const asAt = await db.query(financialTotalsSql(), [FINANCIAL_TOTALS_EARLIEST_DATE, DAY, BRANCH]);
    assert.equal(
      round2(profitAndLossFromTotals(asAt.rows[0]).netProfit),
      round2(profitAndLossFromTotals(ranged.rows[0]).netProfit),
      "one day of history, so as-at and the day's range are the same figure"
    );
  });
});

test("another shop's money never reaches this shop's statement", async () => {
  await withDatabase(async (db) => {
    const other = await db.query(financialTotalsSql(), [DAY, DAY, 2]);
    assert.equal(round2(profitAndLossFromTotals(other.rows[0]).grossSales), 9999);
    const ours = await db.query(financialTotalsSql(), [DAY, DAY, BRANCH]);
    assert.equal(round2(profitAndLossFromTotals(ours.rows[0]).grossSales), 2100);
  });
});

test("net profit has one formula, and every caller reaches it", () => {
  assert.equal(
    netProfitFromParts({ grossProfit: 540, otherIncome: 150, supplierRebateReceived: 60, expenses: 300, wasteLoss: 90, loanInterestPaid: 40 }),
    EXPECTED_NET_PROFIT
  );
  // Interest on a loan is a cost of the period; the principal repaid is not.
  assert.equal(netProfitFromParts({ grossProfit: 100, loanInterestPaid: 25 }), 75);
  // An absent term is nil, not a reason to throw: a day with only an expense is a loss, and was
  // once skipped entirely by the trend that walked profit days alone.
  assert.equal(netProfitFromParts({ expenses: 300 }), -300);
  assert.equal(netProfitFromParts(), 0);

  const source = readFileSync(path.join(__dirname, "server.js"), "utf8");
  // The dashboard trend and the day-to-day report carry the two terms they used to be missing.
  assert.match(source, /netProfit: roundCurrency\(netProfitFromParts\(row\)\)/);
  assert.match(source, /\+ COALESCE\(sales_by_day\.other_income, 0\) \+ COALESCE\(supplier_rebates_by_day\.rebate, 0\)/);
  // Loan interest reaches both of them too, or the three figures disagree again.
  assert.match(source, /- COALESCE\(loan_interest_by_day\.interest, 0\) AS net_profit/);
  assert.match(source, /COALESCE\(interest_by_day\.interest, 0\) AS "loanInterestPaid"/);
  // The trend's waste is carried under the name the formula reads, which it was not at first.
  assert.match(source, /wasteLoss \+= Number\(row\.waste \|\| 0\)/);
  // And the totals SQL exists in one module, reached by every caller: a floor, not an exact count,
  // because another caller reaching the one definition is the rule working rather than breaking.
  // The third is /reports/ledger-comparison (Phase 5), which puts the ledger's figure beside this.
  const callers = source.split("financialTotalsSql()").length - 1;
  assert.ok(callers >= 2, `the P&L statement and the balance sheet must both reach it, found ${callers}`);
  assert.doesNotMatch(source, /AS sales_revenue/, "the hand-kept copies of the totals SQL are gone");
});

test("a bill-pending purchase is not counted as a day's purchase", async () => {
  await withDatabase(async (db) => {
    // The cash book, the purchase report, the supplier summary and the supplier ledger all require a
    // completed bill. The day-to-day report did not, so one payload carried two different figures.
    const result = await db.query(`
      SELECT COALESCE(SUM(COALESCE(NULLIF(net_payable, 0), total_amount, 0)), 0) AS purchases
      FROM purchases
      WHERE COALESCE(purchase_status, 'ACTIVE') <> 'CANCELLED'
        AND COALESCE(purchase_bill_status, 'BILL_COMPLETED') = 'BILL_COMPLETED'
        AND purchase_date = $1 AND branch_id = $2
    `, [DAY, BRANCH]);
    assert.equal(round2(result.rows[0].purchases), 800, "the 500 arrival with no bill yet is not a purchase figure");
  });
});

test("a cancelled waste entry is out of every figure, FROST's included", () => {
  const frost = readFileSync(path.join(__dirname, "aiBusinessAssistantService.js"), "utf8");
  const wasteQueries = frost.split(/FROM waste_entries/).slice(1);
  assert.ok(wasteQueries.length >= 3, `found ${wasteQueries.length} waste queries`);
  for (const query of wasteQueries) {
    const head = query.slice(0, query.indexOf("GROUP BY") + 1 || 600);
    assert.match(head, /waste_status, 'ACTIVE'\) <> 'CANCELLED'/, head.slice(0, 200));
  }
  // A bill-pending purchase is marked in purchase_bill_status; the old predicate read
  // purchase_status, where that value never appears, so the CTE matched nothing.
  assert.doesNotMatch(frost, /purchase_status, ''\) IN \('BILL_PENDING', 'PENDING'\)/);
  assert.match(frost, /purchase_bill_status, 'BILL_COMPLETED'\) = 'BILL_PENDING'/);
});

test("a sale with no status recorded is a completed sale everywhere, not a cancelled one", () => {
  const source = readFileSync(path.join(__dirname, "server.js"), "utf8");
  // The bare predicate is NULL-unsafe: `sale_status <> 'CANCELLED'` drops a NULL row, so a report
  // and a dashboard tile over the same day disagreed by that bill. The backfill that fills the
  // column lives in the startup bootstrap, which never runs on a hosted deployment.
  const bare = source.split("\n").filter((line) => /(?<!COALESCE\()(?:[a-z_]+\.)?sale_status <> 'CANCELLED'/.test(line) && !/COALESCE\((?:[a-z_]+\.)?sale_status/.test(line));
  assert.deepEqual(bare, [], "every read must be COALESCE(sale_status, 'COMPLETED') <> 'CANCELLED'");
});
