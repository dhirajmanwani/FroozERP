import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { billsBySupplier, completionLinesPayload, completionLinesProblem, groupPurchaseBills, keptLines, lineLeavingBill, lineLeavingNote, lineMovedToSupplier, lineRemoved, pendingItemRate, purchaseHistoryAmounts, pendingCompletionLines, purchaseItemCounts, purchaseRowNet, supplierDayBillToJoin, toggleLineMoved, toggleLineRemoved } from "./purchaseRows.js";

// One bill per supplier per day (2 Dec 2026): Purchase Entry's "Will be added to bill #X" note.
test("the note names the day's open bill from the supplier, as the server will choose it", () => {
  const open = (extra = {}) => ({
    id: 41, supplier_id: 40, purchase_date: "2026-12-02", purchase_status: "ACTIVE",
    purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT", paid_amount: "0.00",
    active_bill_payments: 0, bill_number: null, ...extra,
  });
  const ask = { supplierId: "40", purchaseDate: "2026-12-02" };
  assert.deepEqual(supplierDayBillToJoin([open(), open()], ask), { id: 41, bill_number: "" }, "two fruits, one bill");
  assert.equal(supplierDayBillToJoin([open({ supplier_id: 41 })], ask), null);
  assert.equal(supplierDayBillToJoin([open({ purchase_date: "2026-12-01" })], ask), null);
  assert.equal(supplierDayBillToJoin([open({ purchase_status: "CANCELLED" })], ask), null);
  assert.equal(supplierDayBillToJoin([open({ purchase_type: "CASH" })], ask), null, "a Paid now bill is closed");
  assert.equal(supplierDayBillToJoin([open({ paid_amount: "5.00" })], ask), null);
  assert.equal(supplierDayBillToJoin([open({ active_bill_payments: 1 })], ask), null, "a payment in Accounts closes it");
  assert.equal(supplierDayBillToJoin([open({ active_bill_payments: undefined })], ask), null, "an unknown is never promised");
  assert.equal(supplierDayBillToJoin([open()], { ...ask, purchaseType: "CASH" }), null, "a Paid now entry joins nothing");
  assert.equal(supplierDayBillToJoin([open()], { ...ask, billStatus: "BILL_PENDING" }), null, "an arrival never joins a bill");
  assert.deepEqual(
    supplierDayBillToJoin([open({ purchase_bill_status: "BILL_PENDING", purchase_type: "PENDING_BILL" })], { ...ask, billStatus: "BILL_PENDING" }),
    { id: 41, bill_number: "" },
  );
  assert.equal(supplierDayBillToJoin([open({ bill_number: "N-7" })], { ...ask, billNumber: "N-8" }), null, "two supplier bills stay two");
  assert.deepEqual(supplierDayBillToJoin([open({ bill_number: "n-7" })], { ...ask, billNumber: "N-7" }), { id: 41, bill_number: "n-7" });
  // Newest first, as GET /purchases lists them: the oldest open bill, unless one has the entry's number.
  assert.equal(supplierDayBillToJoin([open({ id: 50 }), open({ id: 44 })], ask).id, 44);
  assert.equal(supplierDayBillToJoin([open({ id: 50, bill_number: "N-7" }), open({ id: 44 })], { ...ask, billNumber: "N-7" }).id, 50);
  // Ids are opaque: "040" is not supplier 40.
  assert.equal(supplierDayBillToJoin([open({ supplier_id: "040" })], ask), null);
  assert.equal(supplierDayBillToJoin([open()], { ...ask, supplierId: "" }), null);
  assert.equal(supplierDayBillToJoin([open({ purchase_date: "2026-12-01T18:30:00.000Z" })], { ...ask, dateOf: () => "2026-12-02" }).id, 41, "the screen's own day key");
});

test("Purchase Entry shows the note only for a new entry, and the save reports the server's answer", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /supplierDayBillToJoin\(purchases, \{/);
  assert.match(app, /!editingPurchaseId && !purchaseCompleting/);
  // Said as "Goes on bill #X" in the line under the supplier and date (local/purchaseEntryChoices.js).
  assert.match(app, /joinPreview: purchaseJoinPreview,/);
  assert.match(app, /editing: Boolean\(editingPurchaseId\) \|\| purchaseCompleting,/);
  const save = app.slice(app.indexOf("const savePurchase = async"), app.indexOf("const loadInvoice = async"));
  assert.match(save, /const purchaseResponse = await axios\.post\(/);
  assert.match(save, /joined: purchaseResponse\?\.data\?\.joined_existing_bill === true/);
  assert.match(save, /reason: purchaseResponse\?\.data\?\.separate_bill_reason \|\| ""/);
  assert.match(save, /billJoin: savedBillJoin/);
});

const rows = [
  { id: 7, supplier_id: 1, product_name: "Apple", quantity: "10", net_payable: "900.00", item_net_payable: "500.00" },
  { id: 7, supplier_id: 1, product_name: "Banana", quantity: "5", net_payable: "900.00", item_net_payable: "400.00" },
  { id: "8", supplier_id: 1, product_name: "Kiwi", quantity: "2", net_payable: "120.00", item_net_payable: "120.00" },
];

test("rows are grouped into bills by canonical id, in order, keeping every item", () => {
  const bills = groupPurchaseBills(rows);
  assert.equal(bills.length, 2);
  assert.deepEqual(bills.map((bill) => bill.key), ["7", "8"]);
  assert.equal(bills[0].itemCount, 2);
  assert.deepEqual(bills[0].items.map((item) => item.product_name), ["Apple", "Banana"]);
  assert.equal(bills[1].itemCount, 1);
  assert.equal(purchaseItemCounts(rows).get("7"), 2);
  assert.equal(purchaseItemCounts(rows).get("8"), 1);
  assert.deepEqual(groupPurchaseBills(null), []);
});

test("ids are compared as opaque strings, never as numbers", () => {
  const counts = purchaseItemCounts([{ id: "004" }, { id: 4 }]);
  assert.equal(counts.get("004"), 1);
  assert.equal(counts.get("4"), 1);
});

test("a several-item bill shows each item's own net, never the bill's net on every row", () => {
  assert.equal(purchaseRowNet(rows[0], 2), 500);
  assert.equal(purchaseRowNet(rows[1], 2), 400);
  assert.equal(purchaseRowNet({ ...rows[0], item_net_payable: null }, 2), null);
  assert.equal(purchaseRowNet({ ...rows[0], purchase_bill_status: "BILL_PENDING", item_net_payable: "0" }, 2), null, "a pending item's 0 is not a price");
  assert.equal(purchaseRowNet(rows[2], 1), 120);
  assert.equal(purchaseRowNet({ net_payable: null, total_amount: "75" }, 1), 75, "one-item bills read as before");
});

test("All purchases and the amendment table use the grouping and the pending-only note", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("function PurchaseFinder(");
  const pending = app.slice(start, app.indexOf("\nfunction ", start + 10));
  assert.match(pending, /findPurchaseBills\(/, "one row per bill, grouped in local/purchaseFinder.js");
  assert.match(pending, /purchaseEditRefusal\(bill, \{ itemCount: bill\.itemCount \}\)/, "the one reason-giver, shared with the amendment table");
  // `purchaseChangeBlock` was retired when a completed bill with several fruits stopped being
  // blocked from Edit, and the name stays retired. What matters is the behaviour, so it is pinned
  // on the function below rather than on a name being absent from the file.
  assert.doesNotMatch(app, /purchaseChangeBlock/, "the retired name does not come back");
  assert.match(app, /cancelPurchaseFruit\(purchase\)/);
  assert.doesNotMatch(pending, /key=\{purchase\.id\}/, "one React key per bill, not per item row");
  assert.match(app, /amendmentItemCounts/);
  assert.match(app, /purchaseRowNet\(purchase, /);
});

test("a pending item is priced at its own expected rate, not the bill's average", () => {
  assert.equal(pendingItemRate({ purchase_rate: "40.0000", expected_purchase_rate: "60" }), 40);
  assert.equal(pendingItemRate({ purchase_rate: "100", expected_purchase_rate: "60" }), 100);
  assert.equal(pendingItemRate({ purchase_rate: null, expected_purchase_rate: "60" }), 60);
  assert.equal(pendingItemRate({ purchase_rate: "0", expected_purchase_rate: "60" }), 60);
  assert.equal(pendingItemRate({}), 0);
});

const pendingRows = [
  { id: 9, purchase_item_id: 31, product_id: 2, product_name: "Apple", unit: "KG", item_origin_type: "OUTSTATION", item_lot_name: "A1", quantity: "10.000", purchase_rate: "40.0000", expected_purchase_rate: "60", purchase_bill_status: "BILL_PENDING" },
  { id: 9, purchase_item_id: 32, product_id: 4, product_name: "Banana", unit: "DOZEN", quantity: "5.000", purchase_rate: "100", expected_purchase_rate: "60", purchase_bill_status: "BILL_PENDING" },
];

test("a pending arrival with several fruits becomes one editable line per fruit, at its arrival rate", () => {
  const { lines, error } = pendingCompletionLines(pendingRows);
  assert.equal(error, undefined);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => line.purchase_item_id), [31, 32]);
  assert.deepEqual(lines.map((line) => line.purchase_rate), ["40", "100"], "each fruit's own rate, not the bill's average");
  assert.equal(lines[0].origin_type, "OUTSTATION");
  assert.equal(lines[1].origin_type, "LOCAL");
  assert.equal(lines[0].lot_name, "A1");
  assert.equal(lines[0].quantity, "10.000");
});

test("rows without a purchase item id are refused rather than guessed", () => {
  const { lines, error } = pendingCompletionLines([{ ...pendingRows[0], purchase_item_id: undefined }, pendingRows[1]]);
  assert.equal(lines, undefined);
  assert.match(error, /could not be told apart/);
  assert.match(pendingCompletionLines([]).error, /could not be read/);
});

test("every fruit needs a quantity and a final rate above zero before saving", () => {
  const { lines } = pendingCompletionLines(pendingRows);
  assert.equal(completionLinesProblem(lines), "");
  assert.match(completionLinesProblem([lines[0], { ...lines[1], purchase_rate: "" }]), /final purchase rate for Banana/);
  assert.match(completionLinesProblem([lines[0], { ...lines[1], purchase_rate: "0" }]), /final purchase rate for Banana/);
  assert.match(completionLinesProblem([{ ...lines[0], quantity: "abc" }, lines[1]]), /quantity for Apple/);
  assert.match(completionLinesProblem([]), /no fruits/);
});

test("the request names each fruit by its purchase item id", () => {
  const { lines } = pendingCompletionLines(pendingRows);
  lines[1].purchase_rate = "95";
  assert.deepEqual(completionLinesPayload(lines), [
    { purchase_item_id: 31, quantity: "10.000", purchase_rate: "40", lot_name: "A1", lot_size: "" },
    { purchase_item_id: 32, quantity: "5.000", purchase_rate: "95", lot_name: "", lot_size: "" },
  ]);
});

test("a fruit marked to come off needs no rate, is sent by id only, and leaves the totals", () => {
  const { lines } = pendingCompletionLines(pendingRows);
  const marked = toggleLineRemoved(lines, "31", true);
  assert.equal(lineRemoved(marked[0]), true, "ids are compared as canonical strings");
  assert.equal(lineRemoved(marked[1]), false);
  assert.equal(lineRemoved({ remove: "true" }), false, "only a real true marks a line");
  assert.deepEqual(keptLines(marked).map((line) => line.purchase_item_id), [32]);
  assert.equal(completionLinesProblem([{ ...marked[0], purchase_rate: "" }, marked[1]]), "", "a fruit coming off needs no rate");
  assert.match(completionLinesProblem(toggleLineRemoved(marked, 32, true)), /Every fruit is marked to come off/);
  assert.deepEqual(completionLinesPayload(marked)[0], { purchase_item_id: 31, remove: true });
  assert.equal(completionLinesPayload(marked).length, 2, "every fruit of the bill is still named once");
  const restored = toggleLineRemoved(marked, 31, false);
  assert.equal(lineRemoved(restored[0]), false);
  assert.equal(restored[1], marked[1], "other lines are returned as they were");
  assert.deepEqual(keptLines(undefined), []);
});

test("Purchase History counts a bill with several fruits once, not once per fruit", () => {
  const header = { id: 12, gross_amount: "1000", rebate_amount: "20", net_payable: "980", paid_amount: "490", balance_amount: "490", mandi_tax_amount: "15", freight_charges: "30", labour_charges: "0", other_charges: "0" };
  const apple = { ...header, quantity: "10", purchase_rate: "40", item_basic_amount: "400", item_mandi_tax_amount: "6", item_freight_charges: "12", item_labour_charges: "0", item_other_charges: "0", item_rebate_amount: "8.36", item_net_payable: "409.64" };
  const banana = { ...header, quantity: "5", purchase_rate: "100", item_basic_amount: "500", item_mandi_tax_amount: "9", item_freight_charges: "18", item_labour_charges: "0", item_other_charges: "0", item_rebate_amount: "11.64", item_net_payable: "570.36" };
  const a = purchaseHistoryAmounts(apple, 2);
  const b = purchaseHistoryAmounts(banana, 2);
  assert.equal(a.gross, 418);
  assert.equal(a.charges, 18);
  assert.ok(Math.abs(a.net + b.net - 980) < 1e-9, "the fruits' nets add up to the bill's net");
  assert.ok(Math.abs(a.paid + b.paid - 490) < 1e-9, "what was paid is shared, not repeated");
  assert.ok(Math.abs(a.balance + b.balance - 490) < 1e-9);
  assert.ok(Math.abs(a.rebate + b.rebate - 20) < 1e-9);
  const single = purchaseHistoryAmounts({ ...header, quantity: "10", purchase_rate: "40" }, 1);
  assert.deepEqual(single, { gross: 1000, charges: 45, rebate: 20, net: 980, paid: 490, balance: 490 }, "a one-item bill reads exactly as before");
  assert.equal(purchaseHistoryAmounts({ gross_amount: "0", quantity: "2", purchase_rate: "50", mandi_tax_amount: "1" }, 1).gross, 101);
});

test("the purchase screen completes several fruits together and the reports use the shared helpers", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const complete = app.slice(app.indexOf("const completePendingPurchase = (purchase"), app.indexOf("const cancelPurchase = async"));
  assert.match(complete, /inventoryIdsEqual\(row\.id, purchase\.id\)/);
  // A bill the finder found beyond the loaded list is completed from its own rows.
  assert.match(complete, /givenBillRows\?\.length \? givenBillRows : purchases\.filter/);
  assert.match(complete, /pendingCompletionLines\(billRows\)/);
  assert.match(complete, /setCompletionLines\(lines\)/);
  assert.match(app, /items: completionLinesPayload\(completionLines\)/);
  // 11 Dec 2026: an arrival whose bill has not come is corrected the same way, and its rate is an
  // estimate, so the completion's demands (a rate per fruit, charges, payment, rebate) must not be
  // put to it. Before this, a pending multi-fruit arrival could not be corrected at all.
  assert.match(app, /completionLinesProblem\(completionLines, \{ pending: correctingArrival \}\)/);
  assert.match(app, /const correctingArrival = purchaseBillStatus === "BILL_PENDING" && !purchaseCompleting;/);
  assert.match(app, /return correctingArrival \? null : billMoneyProblem\(\);/);
  // The per-fruit lines are prepared for a pending bill too; that gate was the whole defect.
  assert.doesNotMatch(app, /billRows\.length > 1 && purchase\.purchase_bill_status !== "BILL_PENDING"/);
  assert.match(app, /editingPurchaseId && !completionLines \? purchaseSummary : purchaseCartSummary/);
  assert.match(app, /purchaseHistoryAmounts\(row, /);
  assert.doesNotMatch(app, /disabled=\{Boolean\(changeBlock\)\} onClick=\{\(event\) => \{ event\.stopPropagation\(\); onCompletePurchase/, "Complete Bill is offered for a bill with several fruits");
  assert.doesNotMatch(app, /\|\| Boolean\(changeBlock\)\} onClick=\{\(\) => completePendingPurchase/);
});

test("after a save, an edited or completed purchase is let go; a forgotten item keeps date and supplier", async () => {
  const { PURCHASE_FORM_AFTER_SAVE, purchaseFormAfterSave } = await import("./purchaseRows.js");
  assert.equal(purchaseFormAfterSave({ wasEditing: true, amendmentMode: true }), PURCHASE_FORM_AFTER_SAVE.RESET_FORM,
    "the edit id must not survive: the next save would PUT the old purchase again");
  assert.equal(purchaseFormAfterSave({ wasEditing: true, amendmentMode: false }), PURCHASE_FORM_AFTER_SAVE.RESET_FORM);
  assert.equal(purchaseFormAfterSave({ wasEditing: false, amendmentMode: true }), PURCHASE_FORM_AFTER_SAVE.CLEAR_ITEMS);
  assert.equal(purchaseFormAfterSave({}), PURCHASE_FORM_AFTER_SAVE.RESET_FORM);
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const save = app.slice(app.indexOf("  const savePurchase = async () => {"), app.indexOf("  const loadInvoice = async"));
  assert.match(save, /purchaseFormAfterSave\(\{ wasEditing, amendmentMode: purchaseAmendmentMode \}\) === PURCHASE_FORM_AFTER_SAVE\.CLEAR_ITEMS/);
  // resetPurchaseForm is what clears editingPurchaseId and leaves amendment mode.
  const reset = app.slice(app.indexOf("  const resetPurchaseForm = () => {"), app.indexOf("  const resetPurchaseItemFields = () => {"));
  assert.match(reset, /setEditingPurchaseId\(null\);/);
  assert.match(reset, /setPurchaseAmendmentMode\(false\);/);
});

test("Bills groups bills by supplier, newest first, with the value the caller picks", () => {
  const bills = groupPurchaseBills([
    { id: 11, supplier_id: 2, supplier_name: "Ramesh", purchase_date: "2026-11-20", net_payable: "500.00" },
    { id: 12, supplier_id: 2, supplier_name: "Ramesh", purchase_date: "2026-11-28", net_payable: "300.50" },
    { id: 12, supplier_id: 2, supplier_name: "Ramesh", purchase_date: "2026-11-28", net_payable: "300.50" },
    { id: 13, supplier_id: 1, supplier_name: "Anil", purchase_date: "2026-11-25", net_payable: "not a number" },
  ]);
  const groups = billsBySupplier(bills, { amountOf: (bill) => bill.net_payable });
  assert.deepEqual(groups.map((group) => group.supplier_name), ["Anil", "Ramesh"]);
  const ramesh = groups[1];
  assert.equal(ramesh.billCount, 2, "a two-fruit bill counts once");
  assert.equal(ramesh.itemCount, 3);
  assert.equal(ramesh.value, 800.5, "each bill's net once, not once per fruit");
  assert.equal(ramesh.from, "2026-11-20");
  assert.equal(ramesh.to, "2026-11-28");
  assert.deepEqual(ramesh.rows.map((bill) => bill.id), [12, 11], "newest bill first");
  assert.equal(groups[0].value, 0, "an unreadable value adds nothing rather than NaN");
  const shifted = billsBySupplier(bills, { dateOf: () => "2026-12-01" });
  assert.equal(shifted[1].from, "2026-12-01", "the screen's own day key is used");
  assert.deepEqual(billsBySupplier(null), []);
});

test("All purchases offers every status, and only pending bills when the role may not see completed ones", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("function PurchaseFinder(");
  const module = app.slice(start, app.indexOf("\nfunction ", start + 10));
  assert.match(module, /canSeeCompleted \? merged : merged\.filter\(\(row\) => purchaseFinderStatus\(row\) === "PENDING"\)/);
  assert.match(module, /const chips = canSeeCompleted \? PURCHASE_FINDER_STATUSES : PURCHASE_FINDER_STATUSES\.filter/, "the other chips are drawn only for a role that may see them");
  assert.match(module, /act\(onEdit, bill\)/, "a completed bill can be edited");
  assert.match(app, /canSeeCompleted=\{canSeeCompletedBills\(/);
  assert.match(app, /\["completed_bills", "Completed Bills \(see in Purchases\)"\]/, "the tick is in Settings -> Role Permissions");
});

test("why a purchase bill cannot be corrected, and when it can", async () => {
  const { purchaseEditRefusal } = await import("./purchaseRows.js");

  // The owner: "purchase me edit bill ka option grey kiya hua he. esa kyu aur vo hona chahiye na."
  // A cancelled bill went grey with no note and no tooltip -- a dead control with no explanation.
  assert.match(purchaseEditRefusal({ purchase_status: "CANCELLED" }), /cancelled/i);
  assert.match(purchaseEditRefusal({ purchase_status: "CANCELLED" }), /fresh purchase/i, "and it names the way out");

  // A pending arrival with several fruits was sent to "Bill received" while Edit still rewrote a
  // bill as one line. Since 11 Dec 2026 it prepares one line per fruit and the server corrects the
  // arrival without completing it, so the grey button was only stale -- and "Bill received" is no
  // answer when the bill has not come (owner, 26 Dec 2026: "edit bill hi band tha").
  assert.equal(purchaseEditRefusal({ purchase_bill_status: "BILL_PENDING" }, { itemCount: 2 }), "");
  assert.equal(purchaseEditRefusal({ purchase_bill_status: "BILL_PENDING" }, { itemCount: 6 }), "");
  // One fruit on a pending arrival is fine, and so is a COMPLETED bill with several -- that block
  // was retired on purpose and must not creep back.
  assert.equal(purchaseEditRefusal({ purchase_bill_status: "BILL_PENDING" }, { itemCount: 1 }), "");
  assert.equal(purchaseEditRefusal({ purchase_bill_status: "BILL_COMPLETED" }, { itemCount: 3 }), "");
  assert.equal(purchaseEditRefusal({}, { itemCount: 4 }), "", "a completed bill is the default shape");

  // A payment in Accounts: the server refuses that save, so it is said before the press.
  assert.match(purchaseEditRefusal({ active_bill_payments: 1 }), /payment in Accounts/);
  assert.match(purchaseEditRefusal({ active_bill_payments: "2" }), /payment in Accounts/);
  assert.match(
    purchaseEditRefusal({ purchase_bill_status: "BILL_PENDING", active_bill_payments: 1 }, { itemCount: 6 }),
    /payment in Accounts/,
    "opening a pending arrival did not open the one door that must stay shut",
  );
  assert.equal(purchaseEditRefusal({ active_bill_payments: 0 }), "", "no payment is not a reason");

  // Missing is unknown, not zero: the rows this computer lists while offline carry no count, and an
  // unknown must never block. The server still refuses on save, which is where the authority is.
  for (const unknown of [undefined, null, "", "many"]) {
    assert.equal(purchaseEditRefusal({ active_bill_payments: unknown }), "", `"${unknown}" says nothing either way`);
  }
  assert.equal(purchaseEditRefusal(null), "", "no bill at all is not a refusal to show");

  // Cancelled wins over the rest: it is the most final, and a correction would be a new entry.
  assert.match(
    purchaseEditRefusal({ purchase_status: "CANCELLED", active_bill_payments: 3, purchase_bill_status: "BILL_PENDING" }, { itemCount: 2 }),
    /cancelled/i,
  );
});

test("an arrival whose bill has not come is corrected without a final rate", async () => {
  const { completionLinesProblem } = await import("./purchaseRows.js");
  const lines = [
    { purchase_item_id: 1, product_name: "Apple", quantity: "10", purchase_rate: "" },
    { purchase_item_id: 2, product_name: "Banana", quantity: "5", purchase_rate: "0" },
  ];
  // The expected rate on a pending arrival is an estimate -- legitimately blank or zero until the
  // bill arrives. Demanding it blocked the very correction the owner opened the bill to make.
  assert.equal(completionLinesProblem(lines, { pending: true }), "");
  // Completing the same bill still needs a real rate for every fruit: that is the final money.
  assert.match(completionLinesProblem(lines), /Please enter final purchase rate for Apple/);

  // The quantity is required either way -- it is the stock already standing in the shop.
  assert.match(completionLinesProblem([{ product_name: "Apple", quantity: "", purchase_rate: "" }], { pending: true }),
    /Please enter quantity for Apple/);
  assert.match(completionLinesProblem([{ product_name: "Apple", quantity: "0", purchase_rate: "90" }], { pending: true }),
    /Please enter quantity for Apple/);
  // A rate typed in must still be a number.
  assert.match(completionLinesProblem([{ product_name: "Apple", quantity: "10", purchase_rate: "abc" }], { pending: true }),
    /Please enter a valid expected rate for Apple/);
  // A fruit marked to come off needs neither, and at least one must stay.
  assert.equal(completionLinesProblem([{ product_name: "Apple", quantity: "10" }, { product_name: "Banana", remove: true }], { pending: true }), "");
  assert.match(completionLinesProblem([{ product_name: "Apple", remove: true }], { pending: true }), /Every fruit is marked to come off/);
  // No option object means completion, as every existing caller expects.
  assert.match(completionLinesProblem(lines, {}), /Please enter final purchase rate/);
});

// ---------------------------------------------------------------------------------------------
// Moving one fruit to the supplier it really came from (26 Dec 2026). The owner: "agar galti se koi
// product kisi aur k supplier me chala jaye, aur vo product sell b ho chuka he ... jese 4-5 item he
// usme 1-2 item dusre supplier k he."
// ---------------------------------------------------------------------------------------------

test("a fruit marked to move names its supplier, and sends itself by name alone", () => {
  const lines = [
    { purchase_item_id: "7", product_name: "Apple", quantity: "10", purchase_rate: "100", lot_name: "A" },
    { purchase_item_id: "8", product_name: "Mango", quantity: "4", purchase_rate: "250", lot_name: "B" },
  ];

  assert.equal(lineMovedToSupplier(lines[0]), null, "a plain line is going nowhere");
  const moved = toggleLineMoved(lines, "8", "41");
  assert.equal(lineMovedToSupplier(moved[1]), "41");
  assert.equal(lineMovedToSupplier(moved[0]), null, "only the fruit named is marked");
  assert.equal(lineLeavingBill(moved[1]), true, "a moved fruit leaves the bill, like a taken-off one");
  assert.equal(lineRemoved(moved[1]), false, "but it is not taken off: its lot lives on");

  // Ids are compared as canonical ids, never with Number(): "004" and 4 are different suppliers.
  assert.equal(lineMovedToSupplier(toggleLineMoved(lines, "8", "004")[1]), "004");
  assert.deepEqual(toggleLineMoved(lines, "nope", "41"), lines, "an id that matches nothing changes nothing");

  // Sent by name alone: the server moves the item and its lot exactly as stored.
  assert.deepEqual(completionLinesPayload(moved), [
    { purchase_item_id: "7", quantity: "10", purchase_rate: "100", lot_name: "A", lot_size: undefined },
    { purchase_item_id: "8", move_to_supplier_id: "41" },
  ]);

  // Put back, the line is a plain line again -- not one carrying an empty instruction.
  const back = toggleLineMoved(moved, "8", "");
  assert.equal("move_to_supplier_id" in back[1], false);
  assert.equal(lineLeavingBill(back[1]), false);

  // The two ways off the bill are never both set: picking one clears the other.
  assert.equal(lineRemoved(toggleLineMoved(toggleLineRemoved(lines, "8", true), "8", "41")[1]), false);
  assert.equal(lineMovedToSupplier(toggleLineRemoved(moved, "8", true)[1]), "41",
    "and taking off a moved fruit is refused by the server, which is why the picker clears it instead");

  // The row says what will happen, by name when the supplier is known.
  assert.equal(lineLeavingNote(moved[1], "Mandi Traders"), "Moves to Mandi Traders's own bill when you save");
  assert.equal(lineLeavingNote(moved[1], ""), "Moves to another supplier's own bill when you save");
  assert.equal(lineLeavingNote(toggleLineRemoved(lines, "8", true)[1]), "Comes off this bill when you save");
  assert.equal(lineLeavingNote(lines[0]), "");
});

test("a moved fruit needs no rate, counts out of the bill's totals, and cannot be the whole bill", () => {
  const lines = [
    { purchase_item_id: "7", product_name: "Apple", quantity: "10", purchase_rate: "100" },
    { purchase_item_id: "8", product_name: "Mango", quantity: "4", purchase_rate: "" },
  ];
  const moved = toggleLineMoved(lines, "8", "41");
  assert.equal(completionLinesProblem(moved), "", "the fruit that is leaving is not asked for a final rate");
  assert.equal(keptLines(moved).length, 1, "and the bill's totals are the fruits that stay");
  assert.match(completionLinesProblem(lines), /Please enter final purchase rate for Mango/, "the fruit that stays still is");

  // Every fruit moving means the whole bill is under the wrong supplier, which Edit fixes in one
  // step. Said here as well as by the server, so the owner is not sent on a round trip to hear it.
  const all = lines.map((line) => ({ ...line, move_to_supplier_id: "41" }));
  assert.match(completionLinesProblem(all), /Change the supplier at the top of the bill instead/);
  // One moved, one taken off, none left: the same dead end, in the words that fit it.
  const none = [{ ...lines[0], move_to_supplier_id: "41" }, { ...lines[1], remove: true }];
  assert.match(completionLinesProblem(none), /Every fruit is marked to leave this bill/);
});
