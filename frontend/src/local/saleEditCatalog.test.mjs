import assert from "node:assert/strict";
import test from "node:test";
import {
  SALE_EDIT_CATALOG_SOURCE,
  buildSaleEditCatalog,
  failedSaleEditCatalog,
  saleEditLotChoices,
  saleEditLotLabel,
} from "./saleEditCatalog.js";

// Papaya as the cloud names it, and as this computer's SQLite names the same fruit.
const cloudLots = [
  { id: 57, product_id: 5, lot_name: "P1", lot_size: "Big", remaining_qty: 0, batch_status: "ACTIVE" },
  { id: 61, product_id: 5, lot_name: "P2", lot_size: "Big", remaining_qty: "12.500", batch_status: "ACTIVE" },
  { id: 62, product_id: 5, lot_name: "P3", lot_size: "Small", remaining_qty: 8, batch_status: "ACTIVE" },
  { id: 63, product_id: 5, lot_name: "P4", remaining_qty: 4, batch_status: "CANCELLED" },
  { id: 70, product_id: 9, lot_name: "A1", remaining_qty: 20, batch_status: "ACTIVE" },
];
const localLots = cloudLots.map((lot) => ({ ...lot, id: `inventory-lot-${lot.id}`, product_id: `product-${lot.product_id}` }));

test("a cloud bill's papaya finds both open papaya lots in the cloud list", () => {
  const { choices, currentMissing } = saleEditLotChoices(cloudLots, 5, { currentLotId: 57, billLotId: 57 });
  assert.deepEqual(choices.map((choice) => choice.lot.id), [57, 61, 62]);
  assert.equal(currentMissing, false);
  assert.deepEqual(choices.map((choice) => choice.onBill), [true, false, false]);
});

test("the old cause: a cloud bill's ids against this computer's list match nothing", () => {
  // Why the catalogue is read from the bill's own side and never mixed.
  const { choices, currentMissing } = saleEditLotChoices(localLots, 5, { currentLotId: 57, billLotId: 57 });
  assert.equal(choices.length, 0);
  assert.equal(currentMissing, true);
});

test("a local bill finds its lots in this computer's list", () => {
  const { choices } = saleEditLotChoices(localLots, "product-5", { currentLotId: "inventory-lot-61", billLotId: "inventory-lot-61" });
  assert.deepEqual(choices.map((choice) => choice.lot.id), ["inventory-lot-61", "inventory-lot-62"]);
  assert.equal(choices[0].onBill, true);
});

test("sold-out and cancelled lots are left out unless the line already sits on them", () => {
  const withoutCurrent = saleEditLotChoices(cloudLots, 5);
  assert.deepEqual(withoutCurrent.choices.map((choice) => choice.lot.id), [61, 62]);
  const onCancelled = saleEditLotChoices(cloudLots, 5, { currentLotId: "63", billLotId: "63" });
  assert.deepEqual(onCancelled.choices.map((choice) => choice.lot.id), [61, 62, 63]);
  assert.equal(onCancelled.choices[2].onBill, true);
});

test("ids are compared as text, never as numbers", () => {
  const lots = [{ id: "004", product_id: "007", lot_name: "X", remaining_qty: 1 }];
  assert.equal(saleEditLotChoices(lots, 7).choices.length, 0);
  assert.equal(saleEditLotChoices(lots, "007").choices.length, 1);
  assert.equal(saleEditLotChoices(lots, "007", { currentLotId: 4 }).currentMissing, true);
});

test("a remaining_qty of 0 is a real 0 and does not fall through to balance_qty", () => {
  const lots = [{ id: 1, product_id: 5, lot_name: "Z", remaining_qty: 0, balance_qty: 9 }];
  assert.equal(saleEditLotChoices(lots, 5).choices.length, 0);
  const onlyBalance = [{ id: 2, product_id: 5, lot_name: "B", balance_qty: 3 }];
  assert.equal(saleEditLotChoices(onlyBalance, 5).choices[0].available, 3);
});

test("labels name the lot, its size, what is left, and the lot the bill used", () => {
  const { choices } = saleEditLotChoices(cloudLots, 5, { currentLotId: 57, billLotId: 57 });
  assert.equal(saleEditLotLabel(choices[0]), "P1 / Big - Avl 0 (on this bill)");
  assert.equal(saleEditLotLabel(choices[1]), "P2 / Big - Avl 12.5");
  assert.equal(saleEditLotLabel({ lot: { id: 9 }, onBill: false, available: 2 }), "Lot #9 - Avl 2");
});

test("a catalogue that could not be read says so, with no lots and a reason", () => {
  const failed = failedSaleEditCatalog({ source: SALE_EDIT_CATALOG_SOURCE.CLOUD, error: { response: { data: { message: "Network Error" } } } });
  assert.equal(failed.status, "error");
  assert.deepEqual(failed.lots, []);
  assert.match(failed.message, /lots could not be loaded \(Network Error\)/);
  const ready = buildSaleEditCatalog({ source: SALE_EDIT_CATALOG_SOURCE.LOCAL, products: null, lots: localLots });
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.products, []);
  assert.equal(ready.lots.length, localLots.length);
});

test("after choosing another lot, only the billed lot reads 'on this bill'", () => {
  const { choices, currentMissing } = saleEditLotChoices(cloudLots, 5, { currentLotId: 62, billLotId: 57 });
  assert.equal(currentMissing, false);
  const labels = choices.map(saleEditLotLabel);
  assert.deepEqual(labels, ["P1 / Big - Avl 0 (on this bill)", "P2 / Big - Avl 12.5", "P3 / Small - Avl 8"]);
});
