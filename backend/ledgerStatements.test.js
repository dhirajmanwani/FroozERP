"use strict";

/**
 * The statements, read out of the ledger.
 *
 * Two halves. The shaping functions are pure and tested without a database, so the arithmetic of a
 * P&L and a balance sheet can be read in one place. The SQL is run **against the real migration in
 * PGlite**, because a regex over a query string proves nothing about whether it runs: the first
 * version of the inventory reconciliation joined `journal_entry_lines` on a column the table does
 * not have (`journal_entry_id` rather than `entry_id`), and a string assertion was perfectly happy
 * with it. Anything here that names a column must execute.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const {
  buildBalanceSheet,
  buildCashFlow,
  buildGeneralLedger,
  buildProfitAndLoss,
  buildTrialBalance,
  cashMovementSql,
  compareWithOperational,
  generalLedgerOpeningSql,
  generalLedgerSql,
  trialBalanceSql,
  CASH_ACCOUNT_KEYS,
} = require("./ledgerStatements");
const {
  ledgerInventoryByLotSql,
} = require("./inventoryReconciliation");
const { postJournalEntry } = require("./ledgerPosting");

const CHART_MIGRATIONS = [
  "040_accounting_foundation.sql",
  "041_stock_in_transit_account.sql",
  // Not a chart migration: 042 adds the column `postJournalEntry` writes for a replayed document.
  "042_ledger_backfill.sql",
  "043_cash_sessions.sql",
  "047_fixed_assets.sql",
  "048_gst.sql",
];
const MIGRATION_SQL = CHART_MIGRATIONS
  .map((name) => readFileSync(path.join(__dirname, "migrations", "cloud", name), "utf8"))
  .join("\n");

const SUPPORTING_SCHEMA = `
  CREATE TABLE companies (id SERIAL PRIMARY KEY, company_name VARCHAR(180));
  CREATE TABLE branches (id SERIAL PRIMARY KEY, company_id INTEGER, branch_name VARCHAR(120));
  CREATE TABLE users (id SERIAL PRIMARY KEY, username VARCHAR(120));
  INSERT INTO companies (company_name) VALUES ('Rig');
  INSERT INTO branches (company_id, branch_name) VALUES (1, 'Main');
  INSERT INTO users (username) VALUES ('rig');
`;

const withLedger = async (run) => {
  const db = new PGlite();
  try {
    await db.exec(SUPPORTING_SCHEMA);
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

const post = (db, { date, sourceRef, lines, voucherType = "SALES", sourceModule = "sales", sourceEvent = "CREATE" }) =>
  inTransaction(db, () =>
    postJournalEntry(db, {
      companyId: 1,
      branchId: 1,
      voucherType,
      transactionDate: date,
      sourceModule,
      sourceRef,
      sourceEvent,
      createdBy: 1,
      lines,
    })
  );

// A cash sale of ₹1,000 on stock that cost ₹600, and ₹200 of rent paid in cash.
const seedADay = async (db, date = "2026-12-01") => {
  const sale = await post(db, {
    date,
    sourceRef: "1",
    lines: [
      { account: "CASH_IN_HAND", debit_paise: 100000 },
      { account: "SALES", credit_paise: 100000 },
    ],
  });
  assert.ok(sale.entry, sale.error);
  const cost = await post(db, {
    date,
    sourceRef: "1",
    sourceEvent: "COST",
    lines: [
      { account: "COST_OF_GOODS_SOLD", debit_paise: 60000 },
      { account: "INVENTORY", credit_paise: 60000, inventory_batch_id: 5 },
    ],
  });
  assert.ok(cost.entry, cost.error);
  const rent = await post(db, {
    date,
    sourceModule: "expenses",
    voucherType: "EXPENSE",
    sourceRef: "9",
    lines: [
      { account: "RENT_EXPENSE", debit_paise: 20000 },
      { account: "CASH_IN_HAND", credit_paise: 20000 },
    ],
  });
  assert.ok(rent.entry, rent.error);
};

test("every statement query runs against the real schema", async () => {
  await withLedger(async (db) => {
    await seedADay(db);

    const trial = await db.query(trialBalanceSql, [null, "2026-12-31", 1, 1]);
    assert.ok(trial.rows.length >= 4, "the trial balance found the accounts that moved");

    const ledger = await db.query(generalLedgerSql, ["CASH_IN_HAND", "2026-12-01", "2026-12-31", 1, 1]);
    assert.equal(ledger.rows.length, 2, "cash moved twice: the sale in, the rent out");

    const opening = await db.query(generalLedgerOpeningSql, ["CASH_IN_HAND", "2026-12-01", 1, 1]);
    assert.equal(String(opening.rows[0].opening_paise), "0", "nothing before the range");

    const movements = await db.query(cashMovementSql, [CASH_ACCOUNT_KEYS, "2026-12-01", "2026-12-31", 1, 1]);
    const byKey = Object.fromEntries(movements.rows.map((row) => [row.system_key, Number(row.net_paise)]));
    assert.deepEqual(byKey, { RENT_EXPENSE: -20000, SALES: 100000 }, "money in from sales, out to rent");

    // The query that the first version of the reconciliation got wrong. It must execute.
    const stock = await db.query(ledgerInventoryByLotSql, ["2026-12-31", 1, 1]);
    assert.deepEqual(
      stock.rows.map((row) => [row.inventory_batch_id, String(row.balance_paise)]),
      [[5, "-60000"]],
      "the lot's stock went out at cost"
    );
  });
});

test("a correction nets to nothing, because both the entry and its reversal count", async () => {
  await withLedger(async (db) => {
    await seedADay(db);
    const before = await db.query(trialBalanceSql, [null, "2026-12-31", 1, 1]);
    const salesBefore = before.rows.find((row) => row.system_key === "SALES");
    assert.equal(String(salesBefore.credit_paise), "100000");

    const { reverseJournalEntry } = require("./ledgerPosting");
    const entry = await db.query("SELECT id FROM journal_entries WHERE source_module = 'sales' AND source_event = 'CREATE'");
    const reversal = await inTransaction(db, () =>
      reverseJournalEntry(db, { entryId: entry.rows[0].id, reason: "wrong bill", createdBy: 1 })
    );
    assert.ok(reversal.entry, reversal.error);

    const after = await db.query(trialBalanceSql, [null, "2026-12-31", 1, 1]);
    const built = buildTrialBalance(after.rows);
    assert.equal(built.balanced, true, "the books still balance after a correction");
    const sales = built.accounts.find((row) => row.systemKey === "SALES");
    assert.equal(sales.balance, 0, "the reversal nets the sale to nothing, with nothing edited or deleted");
    // Both sides are still there, which is what makes it net: the original credit and the
    // reversal's debit. Excluding the entry marked REVERSED would leave the debit alone and take
    // the sale off twice -- the bug this test was written for.
    assert.equal(sales.credit, 1000);
    assert.equal(sales.debit, 1000);
  });
});

test("the trial balance balances, and says so in whole paise", () => {
  const rows = [
    { account_code: "1100", system_key: "CASH_IN_HAND", account_name: "Cash", group_code: "ASSETS", debit_paise: 100000, credit_paise: 20000 },
    { account_code: "4100", system_key: "SALES", account_name: "Sales", group_code: "INCOME", debit_paise: 0, credit_paise: 100000 },
    { account_code: "6300", system_key: "RENT_EXPENSE", account_name: "Rent", group_code: "OPERATING_EXPENSES", debit_paise: 20000, credit_paise: 0 },
  ];
  const built = buildTrialBalance(rows);
  assert.equal(built.totalDebit, 1200);
  assert.equal(built.totalCredit, 1200);
  assert.equal(built.difference, 0);
  assert.equal(built.balanced, true);
  // Credit-normal accounts read positive: a trial balance showing "Sales -1,000" is unreadable.
  assert.equal(built.accounts.find((row) => row.systemKey === "SALES").balance, 1000);
  assert.equal(built.accounts.find((row) => row.systemKey === "CASH_IN_HAND").balance, 800);

  const lopsided = buildTrialBalance([
    { account_code: "1100", system_key: "CASH_IN_HAND", account_name: "Cash", group_code: "ASSETS", debit_paise: 100000, credit_paise: 0 },
  ]);
  assert.equal(lopsided.balanced, false, "an imbalance is shown, never swallowed");
  assert.equal(lopsided.difference, 1000);
});

test("the ledger P&L reaches gross and net profit the same way the shop's one does", () => {
  const rows = [
    { account_code: "4100", system_key: "SALES", account_name: "Sales", group_code: "INCOME", debit_paise: 0, credit_paise: 100000 },
    { account_code: "4200", system_key: "OTHER_OPERATING_INCOME", account_name: "Crate", group_code: "INCOME", debit_paise: 0, credit_paise: 5000 },
    { account_code: "5100", system_key: "COST_OF_GOODS_SOLD", account_name: "COGS", group_code: "DIRECT_COSTS", debit_paise: 60000, credit_paise: 0 },
    { account_code: "6300", system_key: "RENT_EXPENSE", account_name: "Rent", group_code: "OPERATING_EXPENSES", debit_paise: 20000, credit_paise: 0 },
    { account_code: "7100", system_key: "WASTAGE", account_name: "Waste", group_code: "INVENTORY_LOSSES", debit_paise: 3000, credit_paise: 0 },
  ];
  const pl = buildProfitAndLoss(rows);
  assert.equal(pl.income, 1050);
  assert.equal(pl.directCosts, 600);
  assert.equal(pl.grossProfit, 450);
  assert.equal(pl.operatingExpenses, 200);
  assert.equal(pl.inventoryLosses, 30);
  assert.equal(pl.netProfit, 220, "waste at cost comes off net profit, as it does everywhere else");
  assert.deepEqual(pl.incomeLines.map((line) => line.systemKey), ["SALES", "OTHER_OPERATING_INCOME"]);
});

test("the ledger balance sheet shows an imbalance instead of plugging it", () => {
  // The old balance sheet could never show one: owner's capital was *defined* as whatever made it
  // balance. Showing the gap is the entire reason this statement exists.
  const square = buildBalanceSheet([
    { account_code: "1100", system_key: "CASH_IN_HAND", account_name: "Cash", group_code: "ASSETS", debit_paise: 100000, credit_paise: 0 },
    { account_code: "1300", system_key: "INVENTORY", account_name: "Stock", group_code: "ASSETS", debit_paise: 0, credit_paise: 60000 },
    { account_code: "4100", system_key: "SALES", account_name: "Sales", group_code: "INCOME", debit_paise: 0, credit_paise: 100000 },
    { account_code: "5100", system_key: "COST_OF_GOODS_SOLD", account_name: "COGS", group_code: "DIRECT_COSTS", debit_paise: 60000, credit_paise: 0 },
  ]);
  assert.equal(square.assets, 400);
  assert.equal(square.profitToDate, 400, "the year's profit is its own line until period closing exists");
  assert.equal(square.totalEquity, 400);
  assert.equal(square.difference, 0);
  assert.equal(square.balanced, true);

  const broken = buildBalanceSheet([
    { account_code: "1100", system_key: "CASH_IN_HAND", account_name: "Cash", group_code: "ASSETS", debit_paise: 100000, credit_paise: 0 },
  ]);
  assert.equal(broken.difference, 1000);
  assert.equal(broken.balanced, false);
  for (const line of broken.equityLines) {
    assert.notEqual(line.systemKey, "OWNER_CAPITAL", "nothing is invented to make it balance");
  }
});

test("cash flow ties opening plus movement to closing, and says when it does not", () => {
  const flow = buildCashFlow(
    [
      { system_key: "SALES", account_name: "Sales", group_code: "INCOME", net_paise: 100000 },
      { system_key: "RENT_EXPENSE", account_name: "Rent", group_code: "OPERATING_EXPENSES", net_paise: -20000 },
    ],
    { openingPaise: 50000, closingPaise: 130000 }
  );
  assert.equal(flow.opening, 500);
  assert.equal(flow.moneyIn, 1000);
  assert.equal(flow.moneyOut, 200);
  assert.equal(flow.netMovement, 800);
  assert.equal(flow.closing, 1300);
  assert.equal(flow.difference, 0);
  assert.equal(flow.balanced, true);

  const off = buildCashFlow([{ system_key: "SALES", account_name: "Sales", group_code: "INCOME", net_paise: 100000 }], {
    openingPaise: 0,
    closingPaise: 90000,
  });
  assert.equal(off.balanced, false, "a gap between the movement and the balance is reported");
  assert.equal(off.difference, -100);
});

test("an account ledger carries a running balance that reads the account's own way round", () => {
  const rows = [
    { entry_id: 1, voucher_number: "2026-12/00001", transaction_date: "2026-12-01", debit_paise: 100000, credit_paise: 0 },
    { entry_id: 2, voucher_number: "2026-12/00002", transaction_date: "2026-12-02", debit_paise: 0, credit_paise: 20000 },
  ];
  const cash = buildGeneralLedger(rows, { openingPaise: 50000, normalSide: "DEBIT" });
  assert.equal(cash.opening, 500);
  assert.deepEqual(cash.entries.map((row) => row.balance), [1500, 1300]);
  assert.equal(cash.closing, 1300);

  // A credit-normal account runs the other way: a supplier the shop owes more of reads as a bigger
  // positive balance, not a bigger negative one.
  const payable = buildGeneralLedger(
    [{ entry_id: 3, transaction_date: "2026-12-01", debit_paise: 0, credit_paise: 70000 }],
    { openingPaise: 0, normalSide: "CREDIT" }
  );
  assert.equal(payable.closing, 700);
});

test("the comparison prints a difference as a difference", () => {
  const rows = compareWithOperational([
    { key: "net_profit", label: "Net profit", ledger: 220, operational: 220 },
    { key: "inventory", label: "Stock in hand", ledger: 1000, operational: 1600, note: "unbilled stock" },
  ]);
  assert.equal(rows[0].agrees, true);
  assert.equal(rows[0].difference, 0);
  assert.equal(rows[1].agrees, false);
  assert.equal(rows[1].difference, -600);
  assert.equal(rows[1].note, "unbilled stock");
  // Compared in paise: two figures a hundredth apart are a real difference, not a rounding one.
  const fine = compareWithOperational([{ key: "x", label: "x", ledger: 10.01, operational: 10 }]);
  assert.equal(fine.agrees, undefined);
  assert.equal(fine[0].difference, 0.01);
  assert.equal(fine[0].agrees, false);
});

test("every statement route is wired to the module and refuses to answer with a silent zero", () => {
  const server = readFileSync(path.join(__dirname, "server.js"), "utf8");
  for (const route of [
    "/reports/trial-balance",
    "/reports/general-ledger",
    "/reports/ledger-profit-and-loss",
    "/reports/ledger-balance-sheet",
    "/reports/ledger-cash-flow",
    "/reports/ledger-comparison",
    "/reports/inventory-reconciliation",
  ]) {
    assert.ok(server.includes(`app.get("${route}"`), `${route} is registered`);
  }
  // Each one answers 500 on failure rather than an empty statement, and each is behind the reports
  // permission: a trial balance is the whole shop's money in one screen.
  //
  // Nine, not seven. `GET /accounting/settings` lives in the same stretch of the file, beside the
  // statements it describes, and is held to the same two rules: the state of the books is not a
  // secret from a manager who may read reports, and a status that could not be read must say so
  // rather than answer "off" -- which would read as "the shop is not using the books". So does
  // `GET /reports/lot-history` (21 Dec 2026), which shows a lot's cost and the customers who
  // bought from it and is therefore a report, not a counter screen.
  const block = server.slice(server.indexOf('app.get("/reports/trial-balance"'), server.indexOf('app.get("/reports/cash-book"'));
  assert.equal((block.match(/denyWithoutReportsPermission/g) || []).length, 9, "every one is permission-gated");
  // Ten loud failures against nine reports-gated routes: `POST /accounting/posting` is in the
  // same stretch too, and fails as loudly, but it is Owner-gated rather than reports-gated --
  // reading the state of the books and changing it are not the same permission.
  assert.equal((block.match(/return res\.status\(500\)/g) || []).length, 10, "every one fails loudly");
  const switchHandler = server.slice(
    server.indexOf("const setPostingEnabledHandler"),
    server.indexOf('app.post("/accounting/posting"')
  );
  assert.match(switchHandler, /getOwnerUser/, "the switch itself is Owner-only");
  assert.match(switchHandler, /OWNER_ONLY/, "and says so by code, not only by status");
});

test("the screen's account picker is the same chart the server posts to", () => {
  // frontend/src/local/ledgerStatementViews.js copies the chart, because the picker has to be
  // drawn before anything has loaded. Copied, so held to the original here: a chart change that
  // does not reach the picker leaves an account nobody can open a ledger for.
  const { LEDGER_ACCOUNTS } = require("./ledgerChart");
  const view = readFileSync(path.join(__dirname, "..", "frontend", "src", "local", "ledgerStatementViews.js"), "utf8");
  const block = view.slice(view.indexOf("LEDGER_ACCOUNT_CHOICES"), view.indexOf("]);", view.indexOf("LEDGER_ACCOUNT_CHOICES")));
  const choices = [...block.matchAll(/\{ systemKey: "([A-Z_]+)", code: "(\d+)", name: "([^"]+)" \}/g)]
    .map((match) => ({ system_key: match[1], code: match[2], name: match[3] }));
  assert.deepEqual(
    choices,
    LEDGER_ACCOUNTS.map((account) => ({ system_key: account.system_key, code: account.code, name: account.name })),
    "the picker must list every account the chart defines, in the same order, with the same names"
  );
});
