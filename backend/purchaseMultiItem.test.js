// A purchase from the cart holds one item and one lot per fruit (4 Oct 2026). These pin the places
// that used to treat a purchase as one item: the list, the reports, edit, complete and cancel.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const between = (start, end) => {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return source.slice(from, to);
};

test("GET /purchases pairs each item with its own lot instead of crossing every item with every lot", () => {
  const route = between('app.get("/purchases"', "return res.json(result.rows);");
  assert.doesNotMatch(route, /LEFT JOIN inventory_batches ib ON ib\.purchase_id = p\.id\s/);
  assert.match(route, /PARTITION BY item\.product_id ORDER BY item\.id/);
  assert.match(route, /PARTITION BY batch\.product_id ORDER BY batch\.id/);
  assert.match(route, /lot\.product_id = pi\.product_id AND lot\.product_line = pi\.product_line/);
  assert.match(route, /pi\.net_payable AS item_net_payable/);
});

test("edit and complete-bill refuse a bill with several items before touching it", () => {
  const helper = between("const refuseMultiItemPurchaseChange = async", "\n};\n");
  assert.match(helper, /COUNT\(\*\)::INTEGER AS items FROM purchase_items WHERE purchase_id = \$1/);
  assert.match(helper, /PURCHASE_MULTI_ITEM_CHANGE_UNSUPPORTED/);
  assert.match(helper, /status: 409/);
  for (const [handler, action] of [["const updatePurchaseHandler", "edit"], ["const completePurchaseBillHandler", "complete"]]) {
    const body = between(handler, "\n};\n");
    const guard = body.indexOf(`refuseMultiItemPurchaseChange(client, purchaseId, "${action}")`);
    const firstItemRead = body.indexOf("SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY id LIMIT 1");
    assert.ok(guard > 0, `${handler} has the guard`);
    assert.ok(firstItemRead > guard, `${handler} refuses before it reads the first item`);
  }
});

test("cancel covers every item and every lot of the bill", () => {
  const body = between("const cancelPurchaseHandler", "\n};\n");
  assert.doesNotMatch(body, /LIMIT 1/);
  assert.match(body, /for \(const lot of batches\)/);
  assert.match(body, /const soldLot = batches\.find/);
});

test("editing or completing a purchase keeps each lot's branch", () => {
  const edit = between("const updatePurchaseHandler", "\n};\n");
  const complete = between("const completePurchaseBillHandler", "\n};\n");
  assert.equal((edit.match(/branch_id = COALESCE\(branch_id, \$\d+\)/g) || []).length, 2);
  assert.equal((complete.match(/branch_id = COALESCE\(branch_id, \$\d+\)/g) || []).length, 1);
});

test("the purchase reports pair each item with its own lot too", () => {
  assert.doesNotMatch(source, /LEFT JOIN inventory_batches ib ON ib\.purchase_id = p\.id\s/);
  assert.match(source, /pi\.item_rebate_amount|pi\.rebate_amount AS item_rebate_amount/);
  assert.match(source, /pi\.id AS purchase_item_id/);
});

test("complete-bill takes a final rate for every fruit before the one-fruit path and its guard", () => {
  const body = between("const completePurchaseBillHandler", "\n};\n");
  const lines = body.indexOf("rewritePurchaseBillLines(client, {");
  const guard = body.indexOf('refuseMultiItemPurchaseChange(client, purchaseId, "complete")');
  const manager = body.indexOf("requireRateManager(req.auth.userId, client)");
  const pendingCheck = body.indexOf('purchase_bill_status !== "BILL_PENDING"');
  assert.ok(manager > 0 && pendingCheck > manager && lines > pendingCheck, "only an Owner/Admin completes, and only a pending bill");
  assert.ok(guard > lines, "an old one-fruit request on a several-fruit bill is still refused");
  assert.match(body, /const validationMessage = completionLines \? "" : validatePurchaseEntry\(entry\)/);
});

test("completing several fruits names every fruit once, prices each, and keeps each lot's branch", () => {
  const helper = between("const rewritePurchaseBillLines = async", "\n};\n");
  assert.doesNotMatch(helper, /LIMIT 1/);
  assert.match(helper, /FROM purchase_items WHERE purchase_id = \$1 ORDER BY id FOR UPDATE/);
  assert.match(helper, /FROM inventory_batches WHERE purchase_id = \$1 ORDER BY id FOR UPDATE/);
  assert.match(helper, /PURCHASE_COMPLETE_LINES_MISMATCH/);
  assert.match(helper, /linesByItem\.size !== items\.length/);
  // The money is priced by the maths a new bill uses (2 Dec 2026: shared with the create handler
  // and the one-bill-per-day join, so the three cannot drift): the last line takes the rounding,
  // and paying more than the net is refused before anything is written.
  assert.match(helper, /await priceCompletedPurchaseBill\(client, \{/);
  assert.match(helper, /if \(priced\.error\) return refuse\(/);
  const pricing = between("const priceCompletedPurchaseBill = async", "\n};\n");
  assert.match(pricing, /const isLast = index === lines\.length - 1/);
  // Paying more than the bill is still refused here, now with the figures, the box and a code the
  // app can match on, and with the half-paisa tolerance the rebate maths uses (27 Dec 2026).
  assert.match(pricing, /paidAmount > netTotal \+ purchaseRebate\.MONEY_TOLERANCE/);
  assert.match(pricing, /paidMoreThanBillRefusal\(paidAmount, netTotal\)/);
  assert.doesNotMatch(pricing, /client\.query\(/, "pricing writes nothing");
  assert.ok(
    helper.indexOf("splitOutCancelledPurchaseItem(client") > helper.indexOf("await priceCompletedPurchaseBill(client"),
    "a bill that cannot be priced is refused before any fruit is taken off",
  );
  assert.match(helper, /cannot be less than already sold quantity/);
  assert.equal((helper.match(/branch_id = COALESCE\(branch_id, \$\d+\)/g) || []).length, 1);
  assert.match(helper, /recalculateSalesForBatch\(client, lot\.id\)/);
  assert.match(helper, /purchase_bill_status = 'BILL_COMPLETED'/);
  assert.match(helper, /editing \? "EDIT" : "COMPLETE_BILL"/);
  assert.doesNotMatch(helper, /SET product_id/, "a fruit cannot be swapped for another while completing");
});

test("completing or editing a bill reprices sold stock at the landed cost, as every sale is costed", () => {
  // A sale is costed at COALESCE(effective_cost_per_unit, purchase_rate) and, since UI-1, the P&L no
  // longer adds the bill's charges. Repricing at the basic rate left the charges out of the cost of
  // stock sold before the bill came, so profit read too high (5 Dec 2026).
  const reprice = /UPDATE sale_batch_allocations SET purchase_rate = \$1, cost_amount = ROUND\(\(quantity \* \$1\)::NUMERIC, 2\) WHERE inventory_batch_id = \$2",\s*\[financials\.effectiveCostPerUnit, (lot|batch)\.id\]/;
  for (const start of ["const rewritePurchaseBillLines = async", "const completePurchaseBillHandler"]) {
    const body = between(start, "\n};\n");
    assert.match(body, reprice, start);
    assert.doesNotMatch(body, /\[entry\.purchaseRate, (lot|batch)\.id\]\s*\);\s*await recalculateSalesForBatch/, start);
  }
});

// 1 Dec 2026: the owner could not correct or cancel one fruit of a bill with 4-5 fruits.
test("a bill with several fruits is corrected one line per fruit, Owner/Admin only, never half done", () => {
  const handler = between("const editPurchaseBillLinesHandler = async", "\n};\n");
  const manager = handler.indexOf("requireRateManager(req.auth.userId, client)");
  const loaded = handler.indexOf('loadPurchaseForChange(client, req, purchaseId, "edit")');
  const pending = handler.indexOf('purchase_bill_status === "BILL_PENDING"');
  const rewrite = handler.indexOf('rewritePurchaseBillLines(client, {');
  assert.ok(manager > 0 && loaded > manager && pending > loaded && rewrite > pending);
  assert.match(handler, /mode: "edit"/);
  assert.match(handler, /Edit reason is required/);
  assert.match(source, /app\.put\("\/api\/v3\/purchases\/:id\/lines", rateLimitSyncRequest, v3WriteAdapter\(editPurchaseBillLinesHandler\)\)/);
  const loader = between("const loadPurchaseForChange = async", "\n};\n");
  assert.match(loader, /FOR UPDATE/);
  assert.match(loader, /company_id = \$2 AND branch_id = \$3 AND operational_location_id = \$4/);
  assert.match(loader, /purchaseBillPaymentsRefusal\(client, purchaseId, action\)/);
  const helper = between("const rewritePurchaseBillLines = async", "\n};\n");
  assert.match(helper, /PURCHASE_LINES_ALL_REMOVED/);
  assert.match(helper, /purchase_status = \$34/);
  // Every fruit that stays is checked before any fruit is taken off.
  assert.ok(helper.indexOf("splitOutCancelledPurchaseItem(client") > helper.indexOf("cannot be less than already sold quantity"));
});

test("a fruit taken off a bill is kept as a cancelled purchase of its own, never deleted", () => {
  const split = between("const splitOutCancelledPurchaseItem = async", "\n};\n");
  assert.doesNotMatch(split, /DELETE FROM/);
  assert.match(split, /PURCHASE_ITEM_ALREADY_SOLD/);
  assert.match(split, /'CANCELLED'/);
  assert.match(split, /Taken off bill #\$\{purchase\.id\}/);
  assert.match(split, /UPDATE purchase_items SET purchase_id = \$1 WHERE id = \$2/);
  assert.match(split, /UPDATE inventory_batches SET purchase_id = \$1, remaining_qty = 0, batch_status = 'CANCELLED' WHERE id = \$2/);
  assert.match(split, /'OUT'/);
  const single = between("const cancelPurchaseItemHandler = async", "\n};\n");
  assert.match(single, /PURCHASE_ITEM_CANCEL_NEEDS_EDIT/, "a completed bill's charges and payment are shared out again through Edit");
  assert.match(single, /paired\.length < 2/);
  assert.match(source, /app\.post\("\/api\/v3\/purchases\/:id\/items\/:itemId\/cancel", rateLimitSyncRequest, v3WriteAdapter\(cancelPurchaseItemHandler\)\)/);
});
