import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { lotBillRows, lotBillSupplierDiffers, lotEditRequest, lotFromPurchaseBill } from "./lotBill.js";

const billLot = { id: 7, purchase_id: 31, supplier_id: 4, supplier_name: "KMT", bill_supplier_id: 4, bill_supplier_name: "KMT", lot_name: "Kela A" };
const draft = { lot_name: "Kela B", lot_size: "Big", supplier_id: "9", purchase_qty: "13", purchase_rate: "39", sale_rate: "60", opening_stock_date: "2026-12-02", remarks: "Front shelf", reason: "" };

test("a lot from a purchase bill is told apart from an opening-stock lot", () => {
  assert.equal(lotFromPurchaseBill(billLot), true);
  assert.equal(lotFromPurchaseBill({ ...billLot, purchase_id: null }), false);
  assert.equal(lotFromPurchaseBill(null), false);
});

test("a bill's lot sends only its sale price, notes and the lot's own facts", () => {
  // 25 Dec 2026: a lot's quality and its "alag bechna hai" mark are facts about what the crates
  // turned out to be when they were opened. They move no money, touch no supplier account and
  // change no report, so unlike the grade, quantity or cost they are not sent back to the bill.
  assert.deepEqual(lotEditRequest(billLot, draft), {
    sale_rate: "60",
    remarks: "Front shelf",
    reason: "Lot sale price or notes edited",
    quality_grade: "",
    sell_separately: false,
  });
  assert.equal(lotEditRequest(billLot, { ...draft, quality_grade: "LIGHT" }).quality_grade, "LIGHT");
  assert.equal(lotEditRequest(billLot, { ...draft, sell_separately: true }).sell_separately, true);
  assert.equal(lotEditRequest({ id: 8, purchase_id: null }, { ...draft, quality_grade: "GOOD" }).quality_grade, "GOOD");
  assert.equal(lotEditRequest(billLot, { ...draft, reason: " New rate " }).reason, "New rate");
});

test("an opening-stock lot sends the whole form, as before", () => {
  const request = lotEditRequest({ id: 8, purchase_id: null }, draft, { supplierName: "Rig Mandi" });
  assert.equal(request.supplier_id, "9");
  assert.equal(request.supplier_name, "Rig Mandi");
  assert.equal(request.purchase_qty, "13");
  assert.equal(request.reason, "Opening stock lot edited");
  assert.equal(lotEditRequest({ id: 8 }, { ...draft, supplier_id: "" }).supplier_id, null);
});

test("a lot changed on its own shows the supplier its bill names", () => {
  assert.equal(lotBillSupplierDiffers(billLot), "");
  assert.equal(lotBillSupplierDiffers({ ...billLot, supplier_id: 9, supplier_name: "Rig Mandi" }), "KMT");
  assert.equal(lotBillSupplierDiffers({ ...billLot, supplier_id: null, supplier_name: "kmt", bill_supplier_id: null }), "", "names compared without case");
  assert.equal(lotBillSupplierDiffers({ ...billLot, supplier_id: null, supplier_name: "Other", bill_supplier_id: null }), "KMT");
  assert.equal(lotBillSupplierDiffers({ ...billLot, bill_supplier_id: null, bill_supplier_name: null }), "", "an unread bill is not a difference");
  assert.equal(lotBillSupplierDiffers({ ...billLot, purchase_id: null, supplier_id: 9 }), "");
});

test("the bill's rows are found by the canonical id", () => {
  const rows = [{ id: 31, product_name: "Kela" }, { id: "31", product_name: "Apple" }, { id: 310 }];
  assert.deepEqual(lotBillRows(billLot, rows).map((row) => row.product_name), ["Kela", "Apple"]);
  assert.deepEqual(lotBillRows({ purchase_id: null }, rows), []);
  assert.deepEqual(lotBillRows(billLot, null), []);
});

test("App.jsx: Edit lot sends the request above and a bill's lot opens its bill", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /\.\.\.lotEditRequest\(lotAction\.lot, lotDraft, \{ supplierName: selectedSupplier\?\.supplier_name \|\| null \}\)/);
  assert.match(app, /lotAction\.type === "edit" && lotFromPurchaseBill\(lotAction\.lot\) && \(/);
  assert.match(app, /lotAction\.type === "edit" && !lotFromPurchaseBill\(lotAction\.lot\) && \(/);
  assert.match(app, /onClick=\{\(\) => openLotBill\(lotAction\.lot\)\} type="button">Edit the bill<\/button>/);
  assert.match(app, /editPurchase\(rows\[0\], \{ billRows: rows \}\)/);
});
