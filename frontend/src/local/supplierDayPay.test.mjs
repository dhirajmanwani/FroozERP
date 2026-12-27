import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  dayBillChoices,
  dayOfChoice,
  dayPaymentFields,
  dayPaymentReceipt,
  describeDayPreview,
  describeJoinResult,
  isDayChoice,
  joinableDayGroups,
  readRebateBox,
} from "./supplierDayPay.js";

const money = (value) => `₹${Number(value).toFixed(2)}`;

test("a day with two or more open bills is offered as one choice, newest day first", () => {
  const bills = [
    { id: 41, purchase_date: "2026-12-03", open_amount: "2000" },
    { id: 42, purchase_date: "2026-12-03T00:00:00.000Z", open_amount: 2500 },
    { id: 30, purchase_date: "2026-12-01", open_amount: 900 },
    { id: 31, purchase_date: "2026-12-02", open_amount: 100 },
    { id: 32, purchase_date: "2026-12-02", open_amount: 50 },
  ];
  const choices = dayBillChoices(bills, { money });
  assert.deepEqual(choices.map((choice) => choice.value), ["DAY:2026-12-03", "DAY:2026-12-02"]);
  assert.equal(choices[0].label, "All 2 bills of 3 Dec 2026 · open ₹4500.00");
  assert.deepEqual(choices[0].billIds, [41, 42]);
  assert.equal(isDayChoice(choices[0].value), true);
  assert.equal(isDayChoice("41"), false);
  assert.equal(dayOfChoice("DAY:2026-12-03"), "2026-12-03");
  assert.equal(dayOfChoice("41"), "");
});

test("the rebate box: empty is automatic, a number is sent, anything else is said", () => {
  assert.deepEqual(readRebateBox(""), { send: false, amount: null, error: "" });
  assert.deepEqual(readRebateBox(" 150 "), { send: true, amount: 150, error: "" });
  assert.deepEqual(readRebateBox("0"), { send: true, amount: 0, error: "" });
  assert.match(readRebateBox("-5").error, /rupees/);
});

test("a day payment sends every bill's id, and the typed rebate only when typed", () => {
  const preview = { bills: [{ id: 41 }, { id: 42 }], amount_to_settle: 4410, open_total: 4500, rebate_total: 90, rebate_manual: false };
  assert.deepEqual(dayPaymentFields({ preview, rebateBox: "" }), { purchase_ids: [41, 42] });
  assert.deepEqual(dayPaymentFields({ preview, rebateBox: "100" }), { purchase_ids: [41, 42], manual_rebate: 100 });
  assert.equal(describeDayPreview(preview, { money }), "2 bills, open ₹4500.00. Pay ₹4410.00 to clear them all: rebate ₹90.00.");
  assert.equal(describeDayPreview({ ...preview, rebate_total: 0 }, { money }), "2 bills, open ₹4500.00. Pay ₹4410.00 to clear them all: no rebate.");
  assert.match(describeDayPreview({ ...preview, rebate_manual: true }, { money }), /your rebate ₹90.00/);
});

test("the receipt of a day payment shows the totals", () => {
  const receipt = dayPaymentReceipt({ payment_group_id: "g1", payments: [{ id: 7, payment_date: "2026-12-03" }, { id: 8 }], total_paid: 4410, total_rebate: 90 });
  assert.equal(receipt.id, 7);
  assert.equal(receipt.payment_amount, 4410);
  assert.equal(receipt.rebate_amount, 90);
  assert.equal(receipt.bill_count, 2);
});

test("join is offered only on bills the server can join: same kind, open, unpaid", () => {
  const bill = (id, extra = {}) => ({ id, supplier_id: 4, supplier_name: "Neeraj", day: "2026-12-03", status: "RECEIVED", purchase_type: "CREDIT", paid_amount: "0", ...extra });
  const bills = [
    bill(41),
    bill(42, { supplier_id: "4" }),
    bill(43, { status: "CANCELLED" }),
    bill(44, { supplier_id: 5 }),
    bill(45, { supplier_id: "004" }),
    bill(46, { purchase_type: "CASH", paid_amount: "500" }),
    bill(47, { paid_amount: "100" }),
    bill(48, { status: "PENDING", purchase_type: "PENDING_BILL" }),
    bill(49, { status: "PENDING", purchase_type: "PENDING_BILL" }),
    bill(50, { status: "PENDING", purchase_type: "PENDING_BILL", supplier_id: 5 }),
    // Fully paid (5 Dec 2026: "Completed" now means paid) is never offered.
    bill(51, { status: "COMPLETED" }),
  ];
  const groups = joinableDayGroups(bills);
  assert.deepEqual([...groups.keys()], ["4|2026-12-03|COMPLETED", "4|2026-12-03|PENDING"]);
  assert.deepEqual(groups.get("4|2026-12-03|COMPLETED").billIds, [41, 42], "paid, cash, cancelled and other suppliers left out");
  assert.deepEqual(groups.get("4|2026-12-03|PENDING").billIds, [48, 49], "a pending bill joins pending ones only");
  assert.equal(groups.get("4|2026-12-03|PENDING").kind, "PENDING");
  assert.equal(joinableDayGroups([bill(41), bill(48, { status: "PENDING", purchase_type: "PENDING_BILL" })]).size, 0, "one pending + one completed cannot join");
});

test("the join answer in one line, with what was left out", () => {
  assert.equal(describeJoinResult({ purchase_id: 41, joined_bill_ids: [42], left_out: [] }), "2 bills joined into bill #41. One payment now clears them.");
  assert.match(describeJoinResult({ purchase_id: 41, joined_bill_ids: [42], left_out: [{ id: 44, reason: "PAID", message: "it has a payment" }] }), /Not joined: Bill #44: it has a payment\./);
});

test("App.jsx: Pay Supplier and All purchases use these", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /\.\.\.\(dayData \? dayPaymentFields\(\{ preview: dayData, rebateBox: payment\.manual_rebate \}\) : \{\}\)/);
  assert.match(app, /axios\.get\(`\$\{API_URL\}\/accounts\/supplier-day-bills`/);
  assert.match(app, /axios\.post\(`\$\{SYNC_API_URL\}\/api\/v3\/purchases\/join-day`, joinWrite\.body, joinWrite\.config\)/);
  assert.match(app, /onJoinDay=\{\["Owner", "Admin"\]\.includes\(user\.role\) \? joinDayBills : null\}/);
  // The typed rebate that Purchase Entry sends is the box's own value -- except on a bill with no
  // mandi tax, which earns no rebate at all and so sends none (27 Dec 2026, local/purchaseRebate.js
  // rule 6). The box is still the only source of the figure.
  assert.match(app, /manual_rebate_amount: purchaseMandiTaxOff \? "" : String\(purchaseManualRebate\)\.trim\(\)/);
  assert.match(app, /const canTypeRebate = \["Owner", "Admin"\]\.includes\(user\?\.role\);/);
});

test("Join is not offered for bills the server will refuse", async () => {
  const { joinableDayGroups } = await import("./supplierDayPay.js");
  const bill = (id, extra = {}) => ({
    id,
    status: "RECEIVED",
    purchase_type: "CREDIT",
    supplier_id: 40,
    supplier_name: "Mandi Traders",
    day: "2026-12-11",
    purchase_date: "2026-12-11",
    paid_amount: 0,
    ...extra,
  });
  const ids = (bills) => [...joinableDayGroups(bills).values()].map((group) => group.billIds);

  assert.deepEqual(ids([bill(1), bill(2)]), [[1, 2]], "two open bills of one supplier-day");

  // A payment raised in Accounts locks the bill. This file used to say the count was "only known to
  // the server", so the app offered the join, the server answered 409, and the owner got an error
  // for pressing a button the app had put in front of him.
  assert.deepEqual(ids([bill(1), bill(2, { active_bill_payments: 1 })]), [], "one is locked, so there is no pair");
  assert.deepEqual(ids([bill(1), bill(2), bill(3, { active_bill_payments: 2 })]), [[1, 2]], "the locked one is left out, the rest still offered");

  // Two of the supplier's own bill numbers are two bills and stay two.
  assert.deepEqual(ids([bill(1, { bill_number: "A1" }), bill(2, { bill_number: "B2" })]), []);
  assert.deepEqual(ids([bill(1, { bill_number: "A1" }), bill(2, { bill_number: " a1 " })]), [[1, 2]], "the same number, trimmed and either case");
  // A bill with no number joins either way, exactly as on the server.
  assert.deepEqual(ids([bill(1, { bill_number: "A1" }), bill(2)]), [[1, 2]]);
  assert.deepEqual(ids([bill(1), bill(2, { bill_number: "A1" })]), [[1, 2]]);

  // Missing is unknown, not "paid": an unknown excludes nothing here, and the server still refuses
  // what it should. The same rule as the purchase row's own payment count.
  for (const unknown of [null, undefined, ""]) {
    assert.deepEqual(ids([bill(1, { active_bill_payments: unknown }), bill(2)]), [[1, 2]], `"${unknown}" says nothing either way`);
  }
  // And a paid bill is still never offered, as before.
  assert.deepEqual(ids([bill(1), bill(2, { paid_amount: 100 })]), []);
});
