import test from "node:test";
import assert from "node:assert/strict";

import {
  LEDGER_REPORT_ENDPOINTS,
  accountLedgerRows,
  coverageNote,
  ledgerBalanceSheetRows,
  ledgerCashFlowRows,
  ledgerComparisonRows,
  ledgerComparisonVerdict,
  ledgerPayloadState,
  ledgerProfitAndLossRows,
  isLedgerReport,
  trialBalanceCheck,
  trialBalanceRows,
} from "./ledgerStatementViews.js";

test("a failed load is never drawn as an empty statement", () => {
  // An empty statement says "the shop did no business". A failed load says "this did not load".
  // Those are different claims and the screen must not make the first one by accident.
  assert.deepEqual(ledgerPayloadState(null, "Server did not answer"), {
    state: "error",
    message: "Server did not answer",
  });
  assert.equal(ledgerPayloadState({ postingEnabled: true, entryCount: 4 }, "boom").state, "error", "an error wins over a payload");
  assert.equal(ledgerPayloadState(null).state, "loading");
  assert.equal(ledgerPayloadState({ postingEnabled: false, entryCount: 0 }).state, "off");
  assert.match(ledgerPayloadState({ postingEnabled: false }).message, /switched off/);
  assert.equal(ledgerPayloadState({ postingEnabled: true, entryCount: 0 }).state, "empty");
  assert.equal(ledgerPayloadState({ postingEnabled: true, entryCount: 1 }).state, "ready");
});

test("the screen says how much history the ledger actually has", () => {
  const note = coverageNote({ postingEnabled: true, entryCount: 12, firstEntryDate: "2026-12-10" });
  assert.match(note, /12 entries/);
  assert.match(note, /2026-12-10/);
  assert.match(note, /shorter history, not a mistake/);
  assert.match(coverageNote({ postingEnabled: true, entryCount: 1, firstEntryDate: "2026-12-10" }), /1 entry\b/);
  assert.equal(coverageNote(null), null);
  assert.equal(coverageNote({ postingEnabled: false, note: "Posting is off." }), "Posting is off.");
});

test("the trial balance groups accounts and subtotals each group", () => {
  const rows = trialBalanceRows({
    accounts: [
      { accountCode: "1100", systemKey: "CASH_IN_HAND", accountName: "Cash in Hand", groupCode: "ASSETS", groupName: "Assets", debit: 1000, credit: 200, balance: 800 },
      { accountCode: "1300", systemKey: "INVENTORY", accountName: "Stock", groupCode: "ASSETS", groupName: "Assets", debit: 0, credit: 600, balance: -600 },
      { accountCode: "4100", systemKey: "SALES", accountName: "Sales", groupCode: "INCOME", groupName: "Income", debit: 0, credit: 1000, balance: 1000 },
    ],
  });
  assert.deepEqual(rows.map((row) => row.kind), ["account", "account", "subtotal", "account", "subtotal"]);
  const assetsTotal = rows.find((row) => row.kind === "subtotal" && row.group === "Assets");
  assert.equal(assetsTotal.debit, 1000);
  assert.equal(assetsTotal.credit, 800);
  assert.equal(assetsTotal.label, "Total Assets");
  assert.deepEqual(trialBalanceRows(null), []);
});

test("a trial balance that does not balance says so, loudly and with what to do", () => {
  const good = trialBalanceCheck({ totalDebit: 1200, totalCredit: 1200, difference: 0, balanced: true });
  assert.equal(good.balanced, true);
  assert.match(good.message, /agree/);

  const bad = trialBalanceCheck({ totalDebit: 1200, totalCredit: 1000, difference: 200, balanced: false });
  assert.equal(bad.balanced, false);
  assert.equal(bad.difference, 200);
  // The database refuses an unbalanced entry as it is written, so a difference here can only mean
  // something bypassed the posting engine. The message has to say that, not just "mismatch".
  assert.match(bad.message, /do NOT agree/);
  assert.match(bad.message, /without going through the posting engine/);
  assert.equal(trialBalanceCheck({}), null, "a payload with no totals produces no check, not a zero one");
});

test("the ledger P&L reads down to net profit, with each group's own lines", () => {
  const rows = ledgerProfitAndLossRows({
    income: 1050,
    incomeLines: [{ systemKey: "SALES", accountName: "Sales", amount: 1000 }, { systemKey: "OTHER_OPERATING_INCOME", accountName: "Crate", amount: 50 }],
    directCosts: 600,
    directCostLines: [{ systemKey: "COST_OF_GOODS_SOLD", accountName: "Cost of Goods Sold", amount: 600 }],
    grossProfit: 450,
    operatingExpenses: 200,
    operatingExpenseLines: [{ systemKey: "RENT_EXPENSE", accountName: "Rent", amount: 200 }],
    inventoryLosses: 30,
    inventoryLossLines: [{ systemKey: "WASTAGE", accountName: "Wastage", amount: 30 }],
    netProfit: 220,
  });
  const result = rows.filter((row) => row.kind === "result");
  assert.deepEqual(result.map((row) => [row.label, row.amount]), [["Gross Profit", 450], ["Net Profit", 220]]);
  // Costs are drawn negative, so a reader adding the column down reaches the result.
  assert.equal(rows.find((row) => row.label === "Cost of Goods Sold").amount, -600);
  assert.equal(rows.find((row) => row.label === "Wastage").amount, -30);
  assert.equal(rows.find((row) => row.label === "Sales").amount, 1000);

  const loss = ledgerProfitAndLossRows({ netProfit: -120 });
  assert.equal(loss.find((row) => row.kind === "result" && row.amount === -120).label, "Net Loss");
  assert.deepEqual(ledgerProfitAndLossRows(null), []);
});

test("the ledger balance sheet draws the difference whether or not it is zero", () => {
  // The old balance sheet could not show one: owner's capital was defined as whatever made the two
  // sides agree. Drawing this line, always, is the reason the screen exists.
  const square = ledgerBalanceSheetRows({
    assetLines: [{ systemKey: "CASH_IN_HAND", accountName: "Cash in Hand", amount: 1000 }],
    liabilityLines: [],
    equityLines: [],
    profitToDate: 1000,
    totalAssets: 1000,
    totalLiabilitiesAndEquity: 1000,
    difference: 0,
    balanced: true,
  });
  const check = square.find((row) => row.kind === "check");
  assert.ok(check, "the check row is present even when the two sides agree");
  assert.equal(check.balanced, true);
  assert.match(check.claim, /agree/);
  assert.match(square.find((row) => row.claim.includes("Profit so far")).claim, /not yet closed/);

  const broken = ledgerBalanceSheetRows({
    assetLines: [{ systemKey: "CASH_IN_HAND", accountName: "Cash in Hand", amount: 1000 }],
    profitToDate: 0,
    totalAssets: 1000,
    totalLiabilitiesAndEquity: 0,
    difference: 1000,
    balanced: false,
  });
  const gap = broken.find((row) => row.kind === "check");
  assert.equal(gap.balanced, false);
  assert.equal(gap.claimAmount, 1000);
  assert.match(gap.claim, /do not agree/);

  // A side with fewer lines leaves the other side's cells empty, never filled with 0.00.
  const lopsided = ledgerBalanceSheetRows({
    assetLines: [{ accountName: "Cash", amount: 10 }, { accountName: "Stock", amount: 20 }],
    liabilityLines: [],
    equityLines: [],
    profitToDate: 30,
    totalAssets: 30,
    totalLiabilitiesAndEquity: 30,
    difference: 0,
    balanced: true,
  });
  const second = lopsided.filter((row) => row.kind === "pair")[1];
  assert.equal(second.asset, "Stock");
  assert.equal(second.claim, "");
  assert.equal(second.claimAmount, null, "an absent line is nothing, not zero");
});

test("cash flow shows opening, what the money moved against, and closing", () => {
  const rows = ledgerCashFlowRows({
    opening: 500,
    lines: [
      { systemKey: "SALES", accountName: "Sales", groupName: "Income", amount: 1000 },
      { systemKey: "RENT_EXPENSE", accountName: "Rent", groupName: "Operating Expenses", amount: -200 },
    ],
    moneyIn: 1000,
    moneyOut: 200,
    closing: 1300,
    difference: 0,
    balanced: true,
  });
  assert.equal(rows[0].kind, "opening");
  assert.equal(rows[rows.length - 1].kind, "closing");
  assert.equal(rows.find((row) => row.label === "Money out").amount, -200);
  assert.equal(rows.some((row) => row.kind === "check"), false, "no warning when it ties");

  const off = ledgerCashFlowRows({ opening: 0, lines: [], moneyIn: 1000, moneyOut: 0, closing: 900, difference: -100, balanced: false });
  const warning = off.find((row) => row.kind === "check");
  assert.ok(warning, "a gap between movement and balance is drawn");
  assert.equal(warning.warning, true);
  assert.equal(warning.amount, -100);
});

test("the comparison keeps the rows that agree as well as the ones that do not", () => {
  const payload = {
    profitAndLoss: [
      { key: "net_profit", label: "Net profit", ledger: 220, operational: 220, difference: 0, agrees: true },
      { key: "expenses", label: "Expenses", ledger: 200, operational: 260, difference: -60, agrees: false },
    ],
    balanceSheet: [
      { key: "inventory", label: "Stock in hand", ledger: 1000, operational: 1600, difference: -600, agrees: false, note: "unbilled stock" },
    ],
  };
  const rows = ledgerComparisonRows(payload);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.section), ["Profit & Loss", "Profit & Loss", "Balance Sheet"]);
  assert.equal(rows[0].agrees, true, "an agreeing row is still shown");
  assert.equal(rows[2].note, "unbilled stock");

  const verdict = ledgerComparisonVerdict(payload);
  assert.equal(verdict.agrees, false);
  assert.equal(verdict.count, 2);
  assert.match(verdict.message, /2 of 3/);

  const allGood = ledgerComparisonVerdict({ profitAndLoss: [{ key: "a", label: "A", ledger: 1, operational: 1, difference: 0, agrees: true }] });
  assert.equal(allGood.agrees, true);
  assert.match(allGood.message, /matches/);
  assert.equal(ledgerComparisonVerdict({}), null);
});

test("a figure the server did not send stays blank in the comparison", () => {
  const rows = ledgerComparisonRows({
    profitAndLoss: [{ key: "net_profit", label: "Net profit", ledger: 220, operational: null, difference: null, agrees: false }],
  });
  assert.equal(rows[0].ledger, 220);
  assert.equal(rows[0].operational, null, "not sent is not zero");
  assert.equal(rows[0].difference, null);
});

test("an account ledger marks a reversal instead of quietly netting it away", () => {
  const rows = accountLedgerRows({
    entries: [
      { transactionDate: "2026-12-01", voucherNumber: "2026-12/00001", sourceModule: "sales", sourceRef: "1", sourceEvent: "CREATE", debit: 0, credit: 1000, balance: 1000 },
      { transactionDate: "2026-12-02", voucherNumber: "2026-12/00004", sourceModule: "sales", sourceRef: "1", sourceEvent: "REVERSE:CREATE", debit: 1000, credit: 0, balance: 0, narration: "wrong bill" },
    ],
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].isReversal, false);
  assert.equal(rows[1].isReversal, true, "the shop should be able to see that a bill was corrected");
  assert.equal(rows[1].source, "sales #1");
  assert.equal(rows[1].narration, "wrong bill");
  assert.deepEqual(rows.map((row) => row.balance), [1000, 0]);
  assert.deepEqual(accountLedgerRows(null), []);
});

test("a balance sheet asks for one date and a P&L for a range", () => {
  // Report Center defaults to a today-to-today range, and a statement that reads the wrong one of
  // those quietly answers a different question than its title claims.
  assert.equal(LEDGER_REPORT_ENDPOINTS.ledgerBalanceSheet.asAt, true);
  assert.equal(LEDGER_REPORT_ENDPOINTS.trialBalance.asAt, true);
  assert.equal(LEDGER_REPORT_ENDPOINTS.stockReconciliation.asAt, true);
  assert.equal(LEDGER_REPORT_ENDPOINTS.ledgerProfitLoss.asAt, false);
  assert.equal(LEDGER_REPORT_ENDPOINTS.ledgerCashFlow.asAt, false);
  assert.equal(LEDGER_REPORT_ENDPOINTS.accountLedger.needsAccount, true);
  for (const [id, request] of Object.entries(LEDGER_REPORT_ENDPOINTS)) {
    assert.match(request.path, /^\/reports\//, `${id} reads a report route`);
    assert.equal(isLedgerReport(id), true);
  }
  assert.equal(isLedgerReport("profitLoss"), false, "the shop's existing reports are untouched");
  assert.equal(isLedgerReport("toString"), false, "a property of Object is not a report");
});
