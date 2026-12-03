"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { billOwnedLotChanges, billOwnedLotRefusal, lotHasPurchaseBill } = require("./purchaseLotEdit");

const billLot = {
  id: 7,
  purchase_id: 31,
  supplier_id: 4,
  supplier_name: "KMT",
  lot_name: "Kela A",
  lot_size: "Big",
  purchase_qty: "12.000",
  purchase_rate: "40.00",
  effective_cost_per_unit: "41.25",
  purchase_date: "2026-12-01",
};

test("a lot with a purchase bill is told apart from an opening-stock lot", () => {
  assert.equal(lotHasPurchaseBill(billLot), true);
  assert.equal(lotHasPurchaseBill({ ...billLot, purchase_id: null }), false);
  assert.equal(lotHasPurchaseBill({}), false);
});

test("the supplier of a bill's lot changes only on the bill, and says why", () => {
  const refusal = billOwnedLotRefusal(billLot, { supplier_id: "9", supplier_name: "Rig Mandi" });
  assert.equal(refusal.code, "LOT_FROM_PURCHASE_BILL");
  assert.equal(refusal.purchase_id, 31);
  assert.deepEqual(refusal.fields, ["supplier"]);
  assert.match(refusal.message, /purchase bill #31, so its supplier can only be changed on the bill/);
  assert.match(refusal.message, /Nothing was changed\.$/);
  assert.deepEqual(billOwnedLotChanges(billLot, { supplier_id: "" }), ["supplier"], "taking the supplier off is a change too");
});

test("sending the bill's own values back unchanged is not refused", () => {
  const sameAsShown = {
    supplier_id: "4",
    lot_name: "Kela A",
    lot_size: "Big",
    purchase_qty: "12",
    purchase_rate: "41.25",
    opening_stock_date: "2026-12-01",
    sale_rate: "60",
    remarks: "Front shelf",
  };
  assert.equal(billOwnedLotRefusal(billLot, sameAsShown), null);
  assert.equal(billOwnedLotRefusal(billLot, { sale_rate: "60", remarks: "Front shelf" }), null, "only the lot's own fields");
});

test("every field the bill owns is named, in the form's order", () => {
  const changes = billOwnedLotChanges(billLot, {
    supplier_id: "9",
    lot_name: "Kela B",
    lot_size: "",
    purchase_qty: "13",
    purchase_rate: "39",
    opening_stock_date: "2026-12-02",
  });
  assert.deepEqual(changes, ["supplier", "lot name", "grade", "quantity", "cost price", "stock date"]);
  assert.match(billOwnedLotRefusal(billLot, { lot_name: "Kela B", purchase_qty: "13" }).message, /its lot name and quantity can only/);
});

test("a stored date is read through the server's own day key", () => {
  const stored = { ...billLot, purchase_date: new Date("2026-11-30T18:30:00.000Z") };
  const dateKeyOf = () => "2026-12-01";
  assert.deepEqual(billOwnedLotChanges(stored, { opening_stock_date: "2026-12-01" }, { dateKeyOf }), []);
  assert.deepEqual(billOwnedLotChanges(stored, { opening_stock_date: "2026-12-05" }, { dateKeyOf }), ["stock date"]);
});

test("an opening-stock lot is edited as before", () => {
  const opening = { ...billLot, purchase_id: null };
  assert.equal(billOwnedLotRefusal(opening, { supplier_id: "9", purchase_qty: "20", purchase_rate: "1" }), null);
});

test("server.js: the lot edit asks the guard first and leaves a bill's figures alone", () => {
  const server = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const start = server.indexOf("const updateInventoryLotHandler = async");
  const handler = server.slice(start, server.indexOf('app.put(["/inventory-lots/:lotId"', start));
  assert.match(handler, /billOwnedLotRefusal\(lot, req\.body, \{ dateKeyOf: toDateKey \}\)/);
  assert.match(handler, /res\.status\(409\)\.json\(refusal\)/);
  const billBranch = handler.slice(handler.indexOf("if (lotHasPurchaseBill(lot))"), handler.indexOf("} else {", handler.indexOf("if (lotHasPurchaseBill(lot))")));
  assert.match(billBranch, /SET temporary_sale_rate = COALESCE\(\$1, temporary_sale_rate\), remarks = \$2/);
  assert.doesNotMatch(billBranch, /net_payable|balance_amount|supplier_id =/);
  assert.match(server, /ib\.purchase_id,\n\s+bill\.supplier_id AS bill_supplier_id,\n\s+bill\.supplier_name AS bill_supplier_name,/);
});
