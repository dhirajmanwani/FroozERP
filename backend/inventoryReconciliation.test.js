"use strict";

/**
 * The check the inventory half of the ledger exists to pass.
 *
 * The comparison is pure, so these run without a database: a reviewer can read what counts as a
 * difference, and what counts as an explained one, in one file.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  compareInventory,
  ledgerInventoryByLotSql,
  lotInventorySql,
  unbilledStockSql,
} = require("./inventoryReconciliation");

const lot = (id, value, extra = {}) => ({
  inventory_batch_id: id,
  product_id: id * 10,
  product_name: `Fruit ${id}`,
  lot_name: `Lot ${id}`,
  batch_no: `B-${id}`,
  remaining_qty: 10,
  cost_per_unit: Number(value) / 10,
  lot_value: value,
  purchase_bill_status: "BILL_COMPLETED",
  stock_source: "PURCHASE",
  ...extra,
});

test("a shelf the ledger agrees with reconciles to nothing", () => {
  const result = compareInventory({
    lots: [lot(1, "1000.00"), lot(2, "250.50")],
    ledgerByLot: [
      { inventory_batch_id: 1, balance_paise: 100000 },
      { inventory_batch_id: 2, balance_paise: 25050 },
    ],
  });
  assert.equal(result.shelfValue, 1250.5);
  assert.equal(result.ledgerValue, 1250.5);
  assert.equal(result.difference, 0);
  assert.equal(result.unexplainedDifference, 0);
  assert.equal(result.balanced, true);
  assert.deepEqual(result.differences, []);
  assert.equal(result.lotCount, 2);
});

test("a lot the ledger has the wrong value for is named, with both figures", () => {
  const result = compareInventory({
    lots: [lot(1, "1000.00"), lot(2, "500.00")],
    ledgerByLot: [
      { inventory_batch_id: 1, balance_paise: 100000 },
      { inventory_batch_id: 2, balance_paise: 40000 },
    ],
  });
  assert.equal(result.balanced, false);
  assert.equal(result.difference, 100);
  assert.equal(result.differences.length, 1);
  assert.deepEqual(
    {
      id: result.differences[0].inventoryBatchId,
      shelf: result.differences[0].shelfValue,
      ledger: result.differences[0].ledgerValue,
      difference: result.differences[0].difference,
    },
    { id: 2, shelf: 500, ledger: 400, difference: 100 }
  );
});

test("stock whose bill has not come is an explained difference, not an error", () => {
  // A purchase posts when the bill is received, never on the arrival: that is deliberate, so the
  // stock sits on the shelf with no priced cost behind it. The report must say so rather than let
  // it read as a hole in the books.
  const result = compareInventory({
    lots: [lot(1, "1000.00"), lot(2, "600.00", { purchase_bill_status: "BILL_PENDING" })],
    ledgerByLot: [{ inventory_batch_id: 1, balance_paise: 100000 }],
    unbilledValue: "600.00",
  });
  assert.equal(result.difference, 600);
  assert.equal(result.unbilledStockValue, 600);
  assert.equal(result.unexplainedDifference, 0, "once the unbilled stock is taken out, nothing is left over");
  assert.equal(result.balanced, true);
  assert.match(result.differences[0].reason, /Bill not received yet/);
});

test("a lot the ledger carries but the shelf no longer does still counts", () => {
  // Sold out, cancelled or removed. Left out of the total it would make the two sides look equal
  // when they are not, which is the one failure mode a reconciliation must never have.
  const result = compareInventory({
    lots: [lot(1, "1000.00")],
    ledgerByLot: [
      { inventory_batch_id: 1, balance_paise: 100000 },
      { inventory_batch_id: 77, balance_paise: 35000 },
    ],
  });
  assert.equal(result.shelfValue, 1000);
  assert.equal(result.ledgerValue, 1350);
  assert.equal(result.difference, -350);
  assert.equal(result.balanced, false);
  const orphan = result.differences.find((row) => row.inventoryBatchId === 77);
  assert.ok(orphan, "the orphan lot is listed");
  assert.match(orphan.reason, /the shelf does not/);
});

test("a ledger line with no lot on it is grouped, never dropped", () => {
  const result = compareInventory({
    lots: [lot(1, "1000.00")],
    ledgerByLot: [
      { inventory_batch_id: 1, balance_paise: 100000 },
      { inventory_batch_id: null, balance_paise: 2500 },
    ],
  });
  assert.equal(result.ledgerValue, 1025);
  assert.equal(result.difference, -25);
  const unattributed = result.differences.find((row) => row.inventoryBatchId === null);
  assert.ok(unattributed);
  assert.match(unattributed.reason, /no lot on it/);
});

test("a ledger that has never been switched on reads as the whole shelf, not as agreement", () => {
  const result = compareInventory({ lots: [lot(1, "1000.00"), lot(2, "500.00")], ledgerByLot: [] });
  assert.equal(result.ledgerValue, 0);
  assert.equal(result.difference, 1500);
  assert.equal(result.balanced, false, "silence from the ledger is not agreement");
  assert.equal(result.differences.length, 2);
});

test("the comparison is done in whole paise, so rounding is never a finding", () => {
  // Three lots whose rupee values only add up exactly in paise. Comparing rupees as floats here
  // produces a difference of a fraction of a paisa and a report full of phantom rows.
  const result = compareInventory({
    lots: [lot(1, "0.10"), lot(2, "0.20"), lot(3, "0.30")],
    ledgerByLot: [
      { inventory_batch_id: 1, balance_paise: 10 },
      { inventory_batch_id: 2, balance_paise: 20 },
      { inventory_batch_id: 3, balance_paise: 30 },
    ],
  });
  assert.equal(result.difference, 0);
  assert.deepEqual(result.differences, []);
});

test("the lot side is live and the ledger side is dated, and the SQL says which is which", () => {
  // The balance sheet's `created_at <= date` against a live `remaining_qty` is not an as-at. The
  // whole reason this report exists is to be the honest check on that, so it must not repeat it.
  assert.doesNotMatch(lotInventorySql, /created_at/, "no pretend as-at on the lot side");
  assert.match(lotInventorySql, /batch_status, 'ACTIVE'\) <> 'CANCELLED'/);
  assert.match(lotInventorySql, /effective_cost_per_unit, ib\.purchase_rate, 0/, "landed cost first, every time");

  assert.match(ledgerInventoryByLotSql, /je\.transaction_date <= \$1/, "the ledger side is a real as-at");
  assert.match(ledgerInventoryByLotSql, /la\.system_key = 'INVENTORY'/);
  // Deliberately NOT filtered on status: a correction marks the original REVERSED and posts an
  // opposite entry, so counting only 'POSTED' would take the stock off twice. Proved against a
  // real database in ledgerStatements.test.js, where a regex like this one could not.
  assert.doesNotMatch(ledgerInventoryByLotSql, /je\.status/, "both an entry and its reversal count");
  assert.match(ledgerInventoryByLotSql, /GROUP BY jel\.inventory_batch_id/);

  assert.match(unbilledStockSql, /BILL_PENDING/);
});
