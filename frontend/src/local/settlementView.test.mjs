import test from "node:test";
import assert from "node:assert/strict";

import {
  SETTLEMENT_MODE_LABELS,
  overPendingWarning,
  pendingTiles,
  settlementDraftRefusal,
  settlementNet,
  settlementRows,
} from "./settlementView.js";

const PAYLOAD = {
  pending: [
    { mode: "UPI", label: "UPI", pendingAmount: 1500, oldestDate: "2026-12-15", hasEntries: true },
    { mode: "CARD", label: "Card machine", pendingAmount: 0, oldestDate: null, hasEntries: false },
  ],
};

test("a failed load says it could not be read, never ₹0.00 waiting", () => {
  const tiles = pendingTiles(null, { status: "failed" });
  assert.equal(tiles.length, 2);
  assert.ok(tiles.every((tile) => tile.unknown));
  assert.equal(tiles[0].text, "Could not be read");
  assert.equal(tiles[0].amount, null, "a zero here would read as 'everything has arrived'");
  // Still loading is its own answer too.
  assert.equal(pendingTiles(null, { status: "loading" })[0].text, "Loading");
});

test("the tiles show what each account is still holding, and since when", () => {
  const tiles = pendingTiles(PAYLOAD, { status: "ready" });
  assert.deepEqual(tiles.map((tile) => tile.mode), ["UPI", "CARD"]);
  assert.equal(tiles[0].amount, 1500);
  assert.equal(tiles[0].oldestDate, "2026-12-15");
  assert.equal(tiles[1].amount, 0);
  assert.equal(tiles[1].oldestDate, null, "an account the books have never used has no 'waiting since'");
});

test("the deposit is worked out, and is unknown while the figures do not make sense", () => {
  assert.equal(settlementNet({ gross_amount: 2000, charges_amount: 23.6 }), 1976.4);
  assert.equal(settlementNet({ gross_amount: 500 }), 500, "no charge is normal");
  assert.equal(settlementNet({ gross_amount: "" }), null);
  assert.equal(settlementNet({ gross_amount: 100, charges_amount: 150 }), null, "not a negative deposit");
});

test("the form says what is wrong, pointing at the box it is in", () => {
  assert.equal(settlementDraftRefusal({ settlement_mode: "UPI", gross_amount: "2000", charges_amount: "20" }).message, "");
  assert.equal(settlementDraftRefusal({ settlement_mode: "", gross_amount: 10 }).field, "settlement-mode");
  assert.equal(settlementDraftRefusal({ settlement_mode: "UPI", gross_amount: "" }).field, "settlement-gross");
  assert.equal(settlementDraftRefusal({ settlement_mode: "UPI", gross_amount: 0 }).field, "settlement-gross");
  assert.equal(settlementDraftRefusal({ settlement_mode: "UPI", gross_amount: 100, charges_amount: -5 }).field, "settlement-charges");
  assert.equal(settlementDraftRefusal({ settlement_mode: "UPI", gross_amount: 100, charges_amount: 200 }).field, "settlement-charges");
  assert.deepEqual(Object.keys(SETTLEMENT_MODE_LABELS), ["UPI", "CARD"]);
});

test("settling more than the books are waiting for warns before the press", () => {
  assert.equal(overPendingWarning({ payload: PAYLOAD, draft: { settlement_mode: "UPI", gross_amount: 1500 } }), "");
  assert.equal(overPendingWarning({ payload: PAYLOAD, draft: { settlement_mode: "UPI", gross_amount: 1200 } }), "");
  assert.match(overPendingWarning({ payload: PAYLOAD, draft: { settlement_mode: "UPI", gross_amount: 1600 } }), /₹100\.00 more/);
  assert.match(overPendingWarning({ payload: PAYLOAD, draft: { settlement_mode: "CARD", gross_amount: 10 } }), /Card machine/);
  // Nothing known about the pending side: nothing claimed about it either.
  assert.equal(overPendingWarning({ payload: null, draft: { settlement_mode: "UPI", gross_amount: 99 } }), "");
  assert.equal(overPendingWarning({ payload: PAYLOAD, draft: { settlement_mode: "UPI", gross_amount: "" } }), "");
});

test("the register lists cancelled settlements, saying so", () => {
  const rows = settlementRows([
    { id: 2, settlement_date: "2026-12-17", settlement_mode: "CARD", gross_amount: 500, charges_amount: 5, net_amount: 495, settlement_status: "CANCELLED", cancellation_reason: "duplicate", created_by_name: "Owner" },
    { id: 1, settlement_date: "2026-12-16", settlement_mode: "UPI", gross_amount: 1000, charges_amount: 10, net_amount: 990, bank_reference: "HDFC/1234" },
  ]);
  assert.equal(rows[0].cancelled, true);
  assert.equal(rows[0].statusLabel, "Cancelled");
  assert.equal(rows[0].cancellationReason, "duplicate");
  assert.equal(rows[0].modeLabel, "Card machine");
  assert.equal(rows[1].statusLabel, "Settled");
  assert.equal(rows[1].netAmount, 990);
  assert.equal(rows[1].reference, "HDFC/1234");
  assert.deepEqual(settlementRows(null), [], "a failed list is not a row");
});
