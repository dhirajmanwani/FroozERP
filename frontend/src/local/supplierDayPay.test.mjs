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

test("join is offered on a supplier's same-day bills that are not cancelled", () => {
  const bills = [
    { id: 41, supplier_id: 4, supplier_name: "Neeraj", day: "2026-12-03", status: "COMPLETED" },
    { id: 42, supplier_id: "4", supplier_name: "Neeraj", day: "2026-12-03", status: "COMPLETED" },
    { id: 43, supplier_id: 4, day: "2026-12-03", status: "CANCELLED" },
    { id: 44, supplier_id: 5, day: "2026-12-03", status: "COMPLETED" },
    { id: 45, supplier_id: "004", day: "2026-12-03", status: "COMPLETED" },
  ];
  const groups = joinableDayGroups(bills);
  assert.deepEqual([...groups.keys()], ["4|2026-12-03"]);
  assert.deepEqual(groups.get("4|2026-12-03").billIds, [41, 42]);
  assert.equal(groups.get("4|2026-12-03").count, 2);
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
  assert.match(app, /manual_rebate_amount: String\(purchaseManualRebate\)\.trim\(\)/);
  assert.match(app, /const canTypeRebate = \["Owner", "Admin"\]\.includes\(user\?\.role\);/);
});
