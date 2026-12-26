import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describeSaleEdit, paymentModeWords, saleEditChanges } from "./saleEditSummary.js";
import { SALE_CHANGE_REASON_CODE, composeSaleChangeReason, parseSaleChangeReason, saleChangeReasonOptions } from "./saleChangeReason.js";

const bill = (patch = {}) => ({
  paymentMode: "UPI",
  customerName: "Walk-in Customer",
  billDate: "2026-12-26",
  invoiceDiscount: 0,
  items: [
    { id: "a", product_name: "Kiwi", quantity: 2, selling_rate: 100, discount_amount: 0, inventory_batch_id: "lot-1", lot_name: "Lot A" },
    { id: "b", product_name: "Elaichi Kela", quantity: 1.5, selling_rate: 80, discount_amount: 0, inventory_batch_id: "lot-2", lot_name: "Lot B" },
  ],
  ...patch,
});

test("the owner's own case: UPI to cash writes its own reason", () => {
  assert.equal(describeSaleEdit(bill(), bill({ paymentMode: "CASH" })), "Payment changed from UPI to Cash");
});

test("nothing changed is no reason at all", () => {
  assert.equal(describeSaleEdit(bill(), bill()), "");
  assert.deepEqual(saleEditChanges(bill(), bill()), []);
});

test("quantities, rates, discounts and lots each say both sides", () => {
  const items = bill().items.map((item) => ({ ...item }));
  items[0] = { ...items[0], quantity: 3, selling_rate: 120, discount_amount: 5, inventory_batch_id: "lot-9", lot_name: "Lot C" };
  const changes = saleEditChanges(bill(), bill({ items }));
  assert.deepEqual(changes, [
    "Kiwi quantity changed from 2 to 3",
    "Kiwi rate changed from ₹100.00 to ₹120.00",
    "Kiwi discount changed from ₹0.00 to ₹5.00",
    "Kiwi lot changed from Lot A to Lot C",
  ]);
});

test("an item added and an item removed are both named", () => {
  const added = [...bill().items, { id: "c", product_name: "Strawberry", quantity: 1, selling_rate: 300 }];
  assert.match(describeSaleEdit(bill(), bill({ items: added })), /Strawberry added \(1 at ₹300\.00\)/);
  const removed = bill().items.slice(0, 1);
  assert.match(describeSaleEdit(bill(), bill({ items: removed })), /Elaichi Kela removed \(was 1\.5 at ₹80\.00\)/);
});

test("customer, date and bill discount changes are recorded", () => {
  assert.equal(describeSaleEdit(bill(), bill({ customerName: "Ravi" })), "Customer changed from Walk-in Customer to Ravi");
  assert.equal(describeSaleEdit(bill(), bill({ billDate: "2026-12-25" })), "Bill date changed from 2026-12-26 to 2026-12-25");
  assert.equal(describeSaleEdit(bill(), bill({ invoiceDiscount: 20 })), "Bill discount changed from ₹0.00 to ₹20.00");
});

test("a long edit is counted, never cut in half", () => {
  const items = bill().items.map((item, index) => ({ ...item, quantity: index + 7, selling_rate: 999, discount_amount: 11 }));
  const line = describeSaleEdit(bill(), bill({ paymentMode: "CARD", customerName: "A Very Long Customer Name Indeed", items }));
  assert.ok(line.length <= 200, `was ${line.length}`);
  assert.match(line, /and \d+ more changes?$/);
});

test("the described change is a reason of its own, stored as written", () => {
  const described = "Payment changed from UPI to Cash";
  const options = saleChangeReasonOptions({ autoText: described });
  assert.equal(options[0].code, SALE_CHANGE_REASON_CODE.WHAT_CHANGED);
  assert.equal(options[0].label, described);
  assert.deepEqual(
    composeSaleChangeReason({ code: SALE_CHANGE_REASON_CODE.WHAT_CHANGED, autoText: described }),
    { ok: true, reason: described },
  );
  // Read back later it is a reason outside the fixed list, as any typed reason has always been.
  assert.deepEqual(parseSaleChangeReason(described), { code: SALE_CHANGE_REASON_CODE.OTHER, otherText: described });
});

test("with nothing changed the automatic reason is not offered and cannot be saved", () => {
  assert.equal(saleChangeReasonOptions({ autoText: "" }).some((reason) => reason.code === SALE_CHANGE_REASON_CODE.WHAT_CHANGED), false);
  const refused = composeSaleChangeReason({ code: SALE_CHANGE_REASON_CODE.WHAT_CHANGED, autoText: "" });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /Nothing has changed/);
});

test("the fixed reasons still work", () => {
  assert.deepEqual(composeSaleChangeReason({ code: SALE_CHANGE_REASON_CODE.DUPLICATE_BILL }), { ok: true, reason: "Duplicate bill" });
  assert.deepEqual(composeSaleChangeReason({ code: SALE_CHANGE_REASON_CODE.OTHER, otherText: "customer ne mana kiya" }), { ok: true, reason: "Other: customer ne mana kiya" });
  assert.equal(composeSaleChangeReason({ code: "" }).ok, false);
});

test("payment modes are said in words", () => {
  assert.equal(paymentModeWords("BANK_TRANSFER"), "Bank transfer");
  assert.equal(paymentModeWords("MIXED"), "Part payment");
  assert.equal(paymentModeWords(""), "—");
});

test("the edit dialog fills the reason in and the receipt never prints it", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /describeSaleEdit\(/);
  assert.match(app, /autoText: editSummary/);
  const layout = readFileSync(new URL("./invoiceLayout.js", import.meta.url), "utf8");
  assert.doesNotMatch(layout, /edit_reason/);
});
