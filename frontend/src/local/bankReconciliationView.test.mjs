import test from "node:test";
import assert from "node:assert/strict";

import {
  RECONCILIATION_STATE,
  reconciliationState,
  reconciliationHeadline,
  reconciliationTiles,
  saveRefusal,
  bankLineRows,
  reconciliationRows,
} from "./bankReconciliationView.js";

const payload = ({ statementBalance = null, difference = null, lines = [] } = {}) => ({
  asAt: "2026-12-18",
  lines,
  lineCount: lines.length,
  ledgerBalance: 50000,
  unclearedAmount: 2000,
  unclearedCount: lines.filter((line) => !line.cleared).length,
  expectedOnStatement: 48000,
  statementBalance,
  difference,
  agrees: difference === null ? null : difference === 0,
});

test("a failed load is its own state and never reads as agreement", () => {
  assert.equal(reconciliationState(null, { status: "failed" }), RECONCILIATION_STATE.FAILED);
  const headline = reconciliationHeadline(null, { status: "failed" });
  assert.match(headline, /could not be read/i);
  assert.doesNotMatch(headline, /agree/i);
  // Every figure says so rather than showing a zero balance.
  for (const tile of reconciliationTiles(null, { status: "failed" })) {
    assert.equal(tile.unknown, true);
    assert.equal(tile.amount, null);
    assert.equal(tile.text, "Could not be read");
  }
});

test("a statement balance nobody typed is 'not entered', not zero", () => {
  const data = payload();
  assert.equal(reconciliationState(data), RECONCILIATION_STATE.NO_STATEMENT);
  const tiles = reconciliationTiles(data);
  const statement = tiles.find((tile) => tile.key === "statementBalance");
  const difference = tiles.find((tile) => tile.key === "difference");
  assert.equal(statement.unknown, true);
  assert.equal(statement.amount, null);
  assert.equal(difference.unknown, true);
  assert.match(difference.text, /statement balance/i);
  // The figures the books do know are still shown.
  assert.equal(tiles.find((tile) => tile.key === "ledgerBalance").amount, 50000);
  assert.equal(tiles.find((tile) => tile.key === "expectedOnStatement").amount, 48000);
});

test("a zero statement balance is a real figure, not an absent one", () => {
  const data = payload({ statementBalance: 0, difference: 48000 });
  assert.equal(reconciliationState(data), RECONCILIATION_STATE.CHECKED);
  const statement = reconciliationTiles(data).find((tile) => tile.key === "statementBalance");
  assert.equal(statement.unknown, false);
  assert.equal(statement.amount, 0);
});

test("agreement is said only when the difference is actually zero", () => {
  assert.match(reconciliationHeadline(payload({ statementBalance: 48000, difference: 0 })), /agrees with the books/i);
  const off = reconciliationHeadline(payload({ statementBalance: 47500, difference: 500 }));
  assert.match(off, /₹500\.00/);
  assert.match(off, /books expect more/i);
  const other = reconciliationHeadline(payload({ statementBalance: 48500, difference: -500 }));
  assert.match(other, /₹500\.00/);
  assert.match(other, /statement shows more/i);
});

test("the statement balance is refused until both the date and the figure are there", () => {
  const data = payload();
  assert.match(saveRefusal({}, null).message, /could not be read/i);
  assert.match(saveRefusal({}, data).message, /date/i);
  assert.equal(saveRefusal({ statement_date: "2026-12-18" }, data).field, "reconciliation-balance");
  assert.equal(saveRefusal({ statement_date: "2026-12-18", statement_balance: "0" }, data).message, "");
});

test("bank lines come through as rows that say whether they are on the statement", () => {
  const rows = bankLineRows(payload({
    lines: [
      { lineId: 1, transactionDate: "2026-12-01", voucherNo: "BP-1", amountIn: 0, amountOut: 1200, cleared: true, clearedOn: "2026-12-02" },
      { lineId: 2, transactionDate: "2026-12-03", voucherNo: "RC-9", amountIn: 5000, amountOut: 0, cleared: false },
    ],
  }));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].statusLabel, "On statement");
  assert.equal(rows[0].clearedOn, "2026-12-02");
  assert.equal(rows[1].statusLabel, "Not yet");
  assert.equal(rows[1].amountIn, 5000);
  assert.equal(rows[1].clearedOn, null);
});

test("saved reconciliations list open and agreed differently", () => {
  const rows = reconciliationRows([
    { id: 2, statement_date: "2026-11-30", statement_balance: 10, ledger_balance: 10, difference_amount: 0, reconciliation_status: "AGREED", agreed_by_name: "Dhiraj" },
    { id: 3, statement_date: "2026-12-18", statement_balance: 20, ledger_balance: 25, difference_amount: 5, reconciliation_status: "OPEN" },
  ]);
  assert.equal(rows[0].statusLabel, "Agreed");
  assert.equal(rows[0].agreedByName, "Dhiraj");
  assert.equal(rows[1].statusLabel, "Open");
  assert.equal(rows[1].differenceAmount, 5);
  assert.equal(rows[1].agreedByName, null);
});
