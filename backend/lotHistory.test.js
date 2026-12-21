"use strict";

/**
 * A lot's own history: what the page shows and, as importantly, what it refuses to invent.
 *
 * The shaping is pure, so these run without a database. The SQL is checked for the two things that
 * have gone wrong in this file's neighbours before: a column that does not exist on `sales`
 * (there is no `bill_no` there -- the daily bill number lives on the staging payload), and reading
 * a lot's quantity from the parent row instead of from the allocation that names the lot.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  adjustmentsSql,
  buildLotHistory,
  buildMovements,
  returnsSql,
  salesSql,
  summariseMovements,
  wasteSql,
} = require("./lotHistory");

const lot = (extra = {}) => ({
  id: 57,
  product_id: 5,
  product_name: "Papaya",
  unit: "KG",
  lot_name: "Lot A",
  purchase_date: "2026-12-10",
  purchase_qty: "100.000",
  remaining_qty: "20.000",
  cost_per_unit: "40.00",
  purchase_bill_status: "BILL_COMPLETED",
  batch_status: "ACTIVE",
  supplier_name: "Rajesh Traders",
  purchase_invoice_no: "PUR-11",
  ...extra,
});

test("the lot's arrival is the first thing in its history", () => {
  const movements = buildMovements({ lot: lot(), sales: [], returns: [], waste: [], adjustments: [] });
  assert.equal(movements.length, 1);
  assert.deepEqual(
    { kind: movements[0].kind, direction: movements[0].direction, quantity: movements[0].quantity, amount: movements[0].amount },
    { kind: "ARRIVED", direction: "IN", quantity: 100, amount: 4000 },
  );
  assert.equal(movements[0].party, "Rajesh Traders");
  assert.equal(movements[0].note, "");
});

test("a lot still waiting for its supplier bill says its cost is an estimate", () => {
  const [arrival] = buildMovements({ lot: lot({ purchase_bill_status: "BILL_PENDING" }) });
  assert.match(arrival.note, /bill still pending/i);
});

test("every bill that took from the lot is listed with what it took, newest first", () => {
  const movements = buildMovements({
    lot: lot(),
    sales: [
      { sale_id: 9, invoice_no: "INV-9", sale_date: "2026-12-12", quantity: "30.000", selling_rate: "70.00", sale_status: "COMPLETED", customer_name: "Walk-in", billed_by: "Tarun" },
      { sale_id: 7, invoice_no: "INV-7", sale_date: "2026-12-11", quantity: "50.000", selling_rate: "70.00", sale_status: "COMPLETED", customer_name: "Hotel Blue" },
    ],
  });
  assert.deepEqual(movements.map((row) => row.date), ["2026-12-12", "2026-12-11", "2026-12-10"]);
  assert.equal(movements[0].reference, "INV-9");
  assert.equal(movements[0].quantity, 30);
  assert.equal(movements[0].by, "Tarun");
  assert.equal(movements[2].kind, "ARRIVED");
});

test("a cancelled bill is still in the story, and out of the totals", () => {
  const rows = {
    lot: lot({ remaining_qty: "70.000" }),
    sales: [
      { sale_id: 9, invoice_no: "INV-9", sale_date: "2026-12-12", quantity: "30.000", selling_rate: "70.00", sale_status: "CANCELLED", customer_name: "Walk-in" },
      { sale_id: 7, invoice_no: "INV-7", sale_date: "2026-12-11", quantity: "30.000", selling_rate: "70.00", sale_status: "COMPLETED", customer_name: "Hotel Blue" },
    ],
  };
  const movements = buildMovements(rows);
  const cancelled = movements.find((row) => row.reference === "INV-9");
  assert.equal(cancelled.counted, false);
  assert.match(cancelled.note, /cancelled/i);
  const totals = summariseMovements(movements, rows.lot);
  // 100 in, 30 genuinely out: the cancelled 30 came back, so the lot should hold 70 and does.
  assert.equal(totals.outQuantity, 30);
  assert.equal(totals.soldQuantity, 30);
  assert.equal(totals.soldValue, 2100);
  assert.equal(totals.expectedRemaining, 70);
  assert.equal(totals.difference, 0);
});

test("returns come back in, waste and a negative adjustment go out", () => {
  const rows = {
    lot: lot({ remaining_qty: "27.000" }),
    sales: [{ sale_id: 7, invoice_no: "INV-7", sale_date: "2026-12-11", quantity: "70.000", selling_rate: "70.00", sale_status: "COMPLETED" }],
    returns: [{ sale_return_id: 2, return_no: "RET-2", return_date: "2026-12-12", quantity: "5.000", selling_rate: "70.00", return_status: "ACTIVE", return_reason: "Spoiled" }],
    waste: [{ waste_id: 3, waste_date: "2026-12-13", quantity: "6.000", cost_amount: "240.00", waste_type: "SPOILAGE", waste_status: "ACTIVE" }],
    adjustments: [{ adjustment_id: 4, adjustment_date: "2026-12-14", adjustment_type: "SHORTAGE", quantity: "-2.000", reason: "Counted short" }],
  };
  const movements = buildMovements(rows);
  assert.deepEqual(
    movements.map((row) => [row.kind, row.direction, row.quantity]),
    [
      ["ADJUSTED", "OUT", 2],
      ["WASTE", "OUT", 6],
      ["RETURNED", "IN", 5],
      ["SOLD", "OUT", 70],
      ["ARRIVED", "IN", 100],
    ],
  );
  const totals = summariseMovements(movements, rows.lot);
  // 100 + 5 in, 70 + 6 + 2 out = 27 left, which is what the lot says.
  assert.equal(totals.inQuantity, 105);
  assert.equal(totals.outQuantity, 78);
  assert.equal(totals.expectedRemaining, 27);
  assert.equal(totals.difference, 0);
});

test("a balance the movements cannot explain is reported, never rounded away", () => {
  const rows = { lot: lot({ remaining_qty: "10.000" }), sales: [] };
  const totals = summariseMovements(buildMovements(rows), rows.lot);
  // 100 came in and nothing is recorded as leaving, yet 10 are left: 90 are unexplained. Saying
  // zero here, or quietly trusting `remaining_qty`, is how a lot's trail stops being worth reading.
  assert.equal(totals.expectedRemaining, 100);
  assert.equal(totals.remaining, 10);
  assert.equal(totals.difference, 90);
});

test("rows saved before the lot trail existed are counted and named, not guessed at", () => {
  const withNone = buildLotHistory({ lot: lot(), untrailed: { returns_without_lot: 0, waste_without_lot: 0 } });
  assert.equal(withNone.untrailed.note, "");
  const withSome = buildLotHistory({ lot: lot(), untrailed: { returns_without_lot: 2, waste_without_lot: 1 } });
  assert.equal(withSome.untrailed.returnsWithoutLot, 2);
  assert.equal(withSome.untrailed.wasteWithoutLot, 1);
  assert.match(withSome.untrailed.note, /which lot they touched/);
});

test("the answer names the lot in the words the shop uses", () => {
  const answer = buildLotHistory({ lot: lot({ lot_name: null, batch_no: "B-57" }) });
  assert.equal(answer.lot.lotName, "B-57");
  assert.equal(answer.lot.productName, "Papaya");
  assert.equal(answer.lot.supplierName, "Rajesh Traders");
  assert.equal(answer.lot.purchaseQty, 100);
  assert.equal(answer.lot.remainingQty, 20);
});

test("the SQL asks for columns these tables actually have", () => {
  // `sales` has no `bill_no`: the daily bill number ("211226-004") lives on the sync staging
  // payload, and asking for it here is a 500 on the first real load.
  assert.doesNotMatch(salesSql, /\bs\.bill_no\b/);
  assert.match(salesSql, /s\.invoice_no/);
  // The quantity is the allocation's, not the parent row's. A sale line, a return line or a waste
  // entry can be filled from two lots, and taking the row's own quantity would credit this lot
  // with all of it.
  assert.match(returnsSql, /allocation ->> 'quantity'/);
  assert.match(wasteSql, /allocation ->> 'quantity'/);
  assert.match(returnsSql, /allocation ->> 'inventory_batch_id'/);
  assert.match(wasteSql, /allocation ->> 'inventory_batch_id'/);
  assert.match(salesSql, /sale_batch_allocations/);
  assert.match(adjustmentsSql, /sa\.inventory_batch_id = \$1/);
});
