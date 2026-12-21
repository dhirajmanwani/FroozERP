import assert from "node:assert/strict";
import test from "node:test";

import {
  LOT_HISTORY_STATE,
  lotBalanceCheck,
  lotHistoryPresentation,
  lotMovementRows,
  movementQuantity,
} from "./lotHistoryView.js";

const history = (extra = {}) => ({
  lot: { id: 57, productName: "Papaya", unit: "KG", lotName: "Lot A" },
  movements: [
    { kind: "SOLD", direction: "OUT", date: "2026-12-12", quantity: 30, rate: 70, amount: 2100, counted: true, reference: "INV-9", party: "Walk-in" },
    { kind: "ARRIVED", direction: "IN", date: "2026-12-10", quantity: 100, rate: 40, amount: 4000, counted: true, reference: "PUR-11", party: "Rajesh Traders" },
  ],
  totals: { inQuantity: 100, outQuantity: 30, remaining: 70, expectedRemaining: 70, difference: 0, soldQuantity: 30, soldValue: 2100 },
  untrailed: { returnsWithoutLot: 0, wasteWithoutLot: 0, note: "" },
  ...extra,
});

test("stock out reads as a minus, stock in as a plus", () => {
  assert.equal(movementQuantity({ direction: "OUT", quantity: 30, counted: true }), -30);
  assert.equal(movementQuantity({ direction: "IN", quantity: 100, counted: true }), 100);
});

test("a cancelled movement counts as nothing but keeps its figure on screen", () => {
  const [row] = lotMovementRows([{ kind: "SOLD", direction: "OUT", quantity: 30, counted: false, reference: "INV-9" }]);
  assert.equal(row.signedQuantity, 0, "it is not in the arithmetic");
  assert.equal(row.quantity, 30, "but the person can still see what the cancelled bill was for");
  assert.equal(row.counted, false);
});

test("each movement is named in the shop's words", () => {
  const rows = lotMovementRows(history().movements);
  assert.deepEqual(rows.map((row) => row.label), ["Sold", "Came in"]);
  assert.equal(rows[0].party, "Walk-in");
  assert.equal(rows[1].reference, "PUR-11");
});

test("a lot whose entries add up says so plainly", () => {
  const check = lotBalanceCheck(history());
  assert.equal(check.settled, true);
  assert.match(check.text, /The entries add up/);
});

test("a balance the entries do not explain is said out loud, with the reason when there is one", () => {
  const check = lotBalanceCheck(history({
    totals: { inQuantity: 100, outQuantity: 0, remaining: 10, expectedRemaining: 100, difference: 90 },
    untrailed: { returnsWithoutLot: 1, wasteWithoutLot: 2, note: "Some returns or waste entries were saved before the lot was recorded." },
  }));
  assert.equal(check.settled, false);
  assert.match(check.text, /90/);
  assert.match(check.text, /saved before the lot was recorded/);
});

test("a load that failed never reads as a lot nothing happened to", () => {
  const failed = lotHistoryPresentation({ state: LOT_HISTORY_STATE.FAILED });
  assert.equal(failed.rows.length, 0);
  assert.match(failed.message, /could not be loaded/);
  assert.ok(!/Nothing has been recorded/.test(failed.message));
  const empty = lotHistoryPresentation({ state: LOT_HISTORY_STATE.LOADED, history: history({ movements: [] }) });
  assert.match(empty.message, /Nothing has been recorded/);
});

test("a loaded lot shows its table and its balance line, and no message", () => {
  const shown = lotHistoryPresentation({ state: LOT_HISTORY_STATE.LOADED, history: history() });
  assert.equal(shown.message, "");
  assert.equal(shown.rows.length, 2);
  assert.equal(shown.balance.settled, true);
});
