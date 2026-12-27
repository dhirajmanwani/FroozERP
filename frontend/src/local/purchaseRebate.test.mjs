import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import {
  MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE,
  MANUAL_REBATE_RULE_NAME,
  decideManualBillRebate,
  decidePaidNowRebate,
  isRebateDate,
  paidNowAmountDue,
  pickRebateRule,
  rebateDays,
  rebateExplanation,
  readManualRebate,
  settleBillManualRebate,
  settleBillRebate,
  splitByAmounts,
} from "./purchaseRebate.js";

// The seeded slabs (server.js initializeDatabase), with NUMERIC text as Postgres sends it.
const rules = [
  { id: 1, rule_name: "Same Day", pay_within_days: 0, rebate_percent: "3.000", active: true },
  { id: 2, rule_name: "Within 3 Days", pay_within_days: 3, rebate_percent: "2.000", active: true },
  { id: 3, rule_name: "Within 7 Days", pay_within_days: 7, rebate_percent: "1.000", active: true },
  { id: 4, rule_name: "Later", pay_within_days: 15, rebate_percent: "0.000", active: true },
];
const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const money = (value) => rupees.format(value);

test("days are whole calendar days from arrival to payment, and a payment before arrival is 0", () => {
  assert.equal(rebateDays("2026-11-28", "2026-11-30"), 2);
  assert.equal(rebateDays("2026-11-30", "2026-11-30"), 0);
  assert.equal(rebateDays("2026-11-30", "2026-11-28"), 0);
  // Across a month end and a leap day.
  assert.equal(rebateDays("2028-02-27", "2028-03-01"), 3);
  // Postgres DATE text and an ISO timestamp read the same calendar day.
  assert.equal(rebateDays("2026-11-28T00:00:00.000Z", "2026-11-30"), 2);
});

test("a missing or impossible date is NaN, never 0 days", () => {
  assert.ok(Number.isNaN(rebateDays("", "2026-11-30")));
  assert.ok(Number.isNaN(rebateDays(null, "2026-11-30")));
  assert.ok(Number.isNaN(rebateDays("2026-11-30", undefined)));
  assert.ok(Number.isNaN(rebateDays("2026-02-30", "2026-03-02")), "30 February is not 2 March");
  assert.ok(Number.isNaN(rebateDays("30/11/2026", "2026-11-30")));
  assert.equal(isRebateDate("2026-11-30"), true);
  assert.equal(isRebateDate("2026-13-01"), false);
});

test("the rule is the smallest pay-within days that still covers the days", () => {
  assert.equal(pickRebateRule(rules, 0).rule.id, 1);
  assert.equal(pickRebateRule(rules, 0).percent, 3);
  assert.equal(pickRebateRule(rules, 1).rule.id, 2);
  assert.equal(pickRebateRule(rules, 3).rule.id, 2);
  assert.equal(pickRebateRule(rules, 4).rule.id, 3);
  assert.equal(pickRebateRule(rules, 10).rule.id, 4);
  assert.equal(pickRebateRule(rules, 10).percent, 0);
  assert.deepEqual(pickRebateRule(rules, 19), { rule: null, percent: 0 });
  assert.deepEqual(pickRebateRule(rules, Number.NaN), { rule: null, percent: 0 });
});

test("inactive rules and rules with no days or percent are skipped, not read as 0", () => {
  const mixed = [
    { id: 1, rule_name: "Old same day", pay_within_days: 0, rebate_percent: 5, active: false },
    { id: 2, rule_name: "Blank days", pay_within_days: "", rebate_percent: 9 },
    { id: 3, rule_name: "Blank percent", pay_within_days: 1, rebate_percent: null },
    { id: 4, rule_name: "Within 3 Days", pay_within_days: 3, rebate_percent: 2 },
  ];
  assert.equal(pickRebateRule(mixed, 0).rule.id, 4);
  // Order in the list does not matter, and a tie goes to the better percentage.
  const tie = [
    { id: 8, rule_name: "A", pay_within_days: 7, rebate_percent: 1 },
    { id: 9, rule_name: "B", pay_within_days: 7, rebate_percent: 1.5 },
    { id: 7, rule_name: "C", pay_within_days: 3, rebate_percent: 2 },
  ];
  assert.equal(pickRebateRule(tie, 5).rule.id, 9);
  assert.equal(pickRebateRule(tie, 2).rule.id, 7);
  assert.deepEqual(pickRebateRule(null, 2), { rule: null, percent: 0 });
});

test("credit bills get no rebate when saved", () => {
  const decision = decidePaidNowRebate({ rules, purchaseType: "CREDIT", arrivalDate: "2026-11-30", paymentDate: "2026-11-30", grossAmount: 2000, paidAmount: 2000 });
  assert.equal(decision.status, "CREDIT");
  assert.equal(decision.rebateAmount, 0);
  assert.equal(decision.netPayable, 2000);
  assert.equal(decision.paidAmount, 0);
  assert.match(rebateExplanation(decision).text, /^No rebate now\. It is worked out when you pay this supplier in Accounts/);
  assert.equal(rebateExplanation(decision).isError, false);
});

test("paid now in full within the window earns the rule's rebate on the whole gross", () => {
  const decision = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-28", paymentDate: "2026-11-30", grossAmount: 2000, paidAmount: 1960 });
  assert.equal(decision.status, "APPLIED");
  assert.equal(decision.days, 2);
  assert.equal(decision.rule.rule_name, "Within 3 Days");
  assert.equal(decision.percent, 2);
  assert.equal(decision.rebateAmount, 40);
  assert.equal(decision.netPayable, 1960);
  assert.equal(rebateExplanation(decision, { money }).text, `Paid 2 days after arrival: Within 3 Days, 2% rebate ${money(40)}`);
});

test("paid now: a paisa of rounding still counts as paid in full", () => {
  const decision = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-30", paymentDate: "2026-11-30", grossAmount: 1234.56, paidAmount: "1197.52" });
  // 3% of 1234.56 = 37.0368 -> 37.04; due 1197.52.
  assert.equal(decision.candidateRebate, 37.04);
  assert.equal(decision.amountDue, 1197.52);
  assert.equal(decision.status, "APPLIED");
  assert.equal(rebateExplanation(decision, { money }).text, `Paid on the arrival day: Same Day, 3% rebate ${money(37.04)}`);
});

test("paid now short of the bill after rebate gets no rebate and owes on the full gross", () => {
  const decision = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-28", paymentDate: "2026-11-30", grossAmount: 2000, paidAmount: 1500 });
  assert.equal(decision.status, "NOT_PAID_IN_FULL");
  assert.equal(decision.applies, false);
  assert.equal(decision.rebateAmount, 0);
  assert.equal(decision.percent, 0, "no percentage beside a rebate of nothing");
  assert.equal(decision.netPayable, 2000);
  assert.equal(decision.amountDue, 1960);
  assert.match(rebateExplanation(decision, { money }).text, /^No rebate: Within 3 Days gives .*40\.00 only if .*1,960\.00 is paid in full\.$/);
});

test("paid too late for any rule: no rebate, said with the days", () => {
  const decision = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-11", paymentDate: "2026-11-30", grossAmount: 2000, paidAmount: 2000 });
  assert.equal(decision.status, "NO_RULE");
  assert.equal(decision.netPayable, 2000);
  assert.equal(rebateExplanation(decision).text, "No rebate: paid 19 days after arrival");
  const zero = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-20", paymentDate: "2026-11-30", grossAmount: 2000, paidAmount: 2000 });
  assert.equal(zero.status, "ZERO_RULE");
  assert.equal(rebateExplanation(zero).text, "No rebate: paid 10 days after arrival (Later, 0%)");
});

test("a bad payment or arrival date is an error state, never 0%", () => {
  const noPayment = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-28", paymentDate: "", grossAmount: 2000, paidAmount: 2000 });
  assert.equal(noPayment.status, "BAD_DATE");
  assert.equal(noPayment.dateProblem, "PAYMENT");
  const explained = rebateExplanation(noPayment);
  assert.equal(explained.isError, true);
  assert.doesNotMatch(explained.text, /0%/);
  assert.match(explained.text, /payment date/);
  const noArrival = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "garbage", paymentDate: "2026-11-30", grossAmount: 2000, paidAmount: 2000 });
  assert.equal(noArrival.dateProblem, "ARRIVAL");
  assert.match(rebateExplanation(noArrival).text, /arrival date/);
});

test("the paid-now default is the bill after the automatic rebate", () => {
  assert.equal(paidNowAmountDue({ rules, arrivalDate: "2026-11-28", paymentDate: "2026-11-30", grossAmount: 2000 }), 1960);
  assert.equal(paidNowAmountDue({ rules, arrivalDate: "2026-11-01", paymentDate: "2026-11-30", grossAmount: 2000 }), 2000);
  assert.equal(paidNowAmountDue({ rules, arrivalDate: "2026-11-28", paymentDate: "", grossAmount: 2000 }), 2000);
  // And the default is exactly enough to earn it.
  const due = paidNowAmountDue({ rules, arrivalDate: "2026-11-30", paymentDate: "2026-11-30", grossAmount: 777.77 });
  assert.equal(decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-30", paymentDate: "2026-11-30", grossAmount: 777.77, paidAmount: due }).status, "APPLIED");
});

const bill = {
  id: 41,
  bill_number: "B-41",
  purchase_date: "2026-11-27",
  gross_amount: "2000.00",
  rebate_amount: "0.00",
  paid_amount: "0.00",
  linked_paid: "0.00",
  linked_rebate: "0.00",
};

test("a payment that clears a credit bill within the window earns the rebate", () => {
  const preview = settleBillRebate({ rules, bill, paymentDate: "2026-11-30", paymentAmount: 1960 });
  assert.equal(preview.open, 2000);
  assert.equal(preview.days, 3);
  assert.equal(preview.percent, 2);
  assert.equal(preview.potential, 40);
  assert.equal(preview.amountToSettle, 1960);
  assert.equal(preview.settles, true);
  assert.equal(preview.rebateAmount, 40);
  assert.equal(preview.status, "APPLIED");
  assert.equal(rebateExplanation(preview, { money }).text, `Paid 3 days after arrival: Within 3 Days, 2% rebate ${money(40)}`);
});

test("a part payment earns nothing but counts towards clearing the bill", () => {
  const part = settleBillRebate({ rules, bill, paymentDate: "2026-11-30", paymentAmount: 1000 });
  assert.equal(part.status, "PART_PAYMENT");
  assert.equal(part.settles, false);
  assert.equal(part.rebateAmount, 0);
  assert.match(rebateExplanation(part, { money }).text, /does not clear the bill\. Pay .*1,960\.00 to clear it/);

  // The next payment, the same day, clears it: 960 left after the 40 rebate.
  const after = { ...bill, linked_paid: "1000.00" };
  const clearing = settleBillRebate({ rules, bill: after, paymentDate: "2026-11-30", paymentAmount: 960 });
  assert.equal(clearing.open, 1000);
  assert.equal(clearing.amountToSettle, 960);
  assert.equal(clearing.rebateAmount, 40);
});

test("a payment above what clears the bill is refused, not silently split", () => {
  const over = settleBillRebate({ rules, bill, paymentDate: "2026-11-30", paymentAmount: 2000, money });
  assert.equal(over.status, "OVERPAY");
  assert.equal(over.rebateAmount, 0);
  assert.match(over.refusal, /needs only .*1,960\.00 to clear after the .*40\.00 rebate/);
  assert.equal(rebateExplanation(over).isError, true);
});

test("a rebate the bill already carries, or was given against it, is not given twice", () => {
  // An old credit bill completed with 1% (20) under the old dropdown.
  const old = { ...bill, rebate_amount: "20.00" };
  const preview = settleBillRebate({ rules, bill: old, paymentDate: "2026-11-30", paymentAmount: 1960 });
  assert.equal(preview.open, 1980);
  assert.equal(preview.potential, 20);
  assert.equal(preview.amountToSettle, 1960);
  assert.equal(preview.rebateAmount, 20);

  const late = settleBillRebate({ rules, bill: old, paymentDate: "2026-12-30", paymentAmount: 1980 });
  assert.equal(late.potential, 0);
  assert.equal(late.amountToSettle, 1980);
  assert.equal(late.settles, true);
  assert.equal(late.rebateAmount, 0);
  assert.equal(late.status, "NO_RULE");
});

test("a short Paid-now bill cleared later counts its earlier payment", () => {
  const short = { ...bill, purchase_date: "2026-11-30", paid_amount: "1500.00" };
  const preview = settleBillRebate({ rules, bill: short, paymentDate: "2026-11-30", paymentAmount: 440 });
  assert.equal(preview.open, 500);
  assert.equal(preview.potential, 60);
  assert.equal(preview.amountToSettle, 440);
  assert.equal(preview.rebateAmount, 60);
});

test("the rebate never exceeds what is open on the bill", () => {
  const nearlyPaid = { ...bill, purchase_date: "2026-11-30", paid_amount: "1995.00" };
  const preview = settleBillRebate({ rules, bill: nearlyPaid, paymentDate: "2026-11-30", paymentAmount: 0 });
  assert.equal(preview.open, 5);
  assert.equal(preview.potential, 5);
  assert.equal(preview.amountToSettle, 0);
  assert.equal(preview.rebateAmount, 5);
});

test("a settled bill, a missing amount and a bad date are refusals, never a 0% rebate", () => {
  const settled = settleBillRebate({ rules, bill: { ...bill, linked_paid: "1960", linked_rebate: "40" }, paymentDate: "2026-11-30", paymentAmount: 0 });
  assert.equal(settled.status, "SETTLED");
  assert.equal(rebateExplanation(settled).isError, true);

  const blank = settleBillRebate({ rules, bill, paymentDate: "2026-11-30", paymentAmount: "" });
  assert.equal(blank.status, "NO_AMOUNT");
  assert.equal(blank.amountToSettle, 1960, "the amount to default to is still known");

  const badDate = settleBillRebate({ rules, bill, paymentDate: "", paymentAmount: 1960 });
  assert.equal(badDate.status, "BAD_DATE");
  assert.equal(badDate.rebateAmount, 0);
  const explained = rebateExplanation(badDate);
  assert.equal(explained.isError, true);
  assert.doesNotMatch(explained.text, /0%/);
});

test("Purchase Entry and Pay Supplier use these rules, and the rebate dropdown is gone", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const save = app.slice(app.indexOf("  const savePurchase = async () => {"), app.indexOf("  const loadInvoice = async"));
  // No rule is chosen or sent; the server picks it from purchase_date and payment_date.
  assert.doesNotMatch(app, /purchaseRebateRuleId/);
  assert.doesNotMatch(app, /Payment timing and rebate/);
  assert.doesNotMatch(save, /rebate_rule_id/);
  assert.match(save, /payment_date: purchaseType === "CASH" \? purchasePaymentDate : null/);
  assert.match(save, /purchase_charges: purchaseBillStatus === "BILL_COMPLETED" \? purchaseChargesPayload\(purchaseChargesPriced\.lines\) : \[\]/);
  // Both summaries decide the rebate the same way.
  assert.equal(app.match(/decidePaidNowRebate\(\{\s*rules: purchaseRules\.rebateRules,/g)?.length, 2);
  // "Paid now" defaults to the bill after the automatic rebate, from the gross.
  // A typed rebate (Owner/Admin, 3 Dec 2026) takes the place of the automatic one there.
  assert.match(app, /const next = paidNowDefault\(typed && !typed\.error\s*\n\s*\? typed\.netPayable\s*\n\s*: paidNowAmountDue\(\{/);
  // From the gross, as the amount due if paid in full -- never from the summary's own net, which
  // withholds the rebate until the box is full and would settle through a "Partial" render.
  assert.match(app, /grossAmount: purchaseGrossForPaidBox,/);
  // A charge that cannot price itself stops the save.
  assert.match(app, /purchaseChargesProblem\(purchaseChargesPriced\)/);
  // Pay Supplier: the bill's rebate is the server's; a failed bill list is an error, not empty.
  const accountsStart = app.indexOf("function AccountsModule(");
  const accounts = app.slice(accountsStart, app.indexOf("\nfunction ", accountsStart + 1));
  assert.match(accounts, /settleBillRebate\(\{ rules: billRebateRules\(selectedBill\), bill: selectedBill/);
  assert.match(accounts, /const billRebateRules = \(bill\) => \(bill\?\.rebate_manual === true \? \[\] : rebateRules\);/);
  assert.match(accounts, /rebate_amount: !isSupplierPayment \? 0 : selectedBill \|\| dayChoice \? 0 :/);
  assert.match(accounts, /openBills\.status === "error"/);
  assert.match(accounts, /accounts\/supplier-open-bills/);
});

// A slab's formula (2 Dec 2026): what is paid, such as amount × 105 / 107. Mirrors the backend's
// cases in backend/purchaseRebate.test.js to the paisa.
const formulaRules = [
  { id: 1, rule_name: "Same Day", pay_within_days: 0, rebate_percent: "0.000", formula: "amount × 105 / 107", active: true },
  { id: 2, rule_name: "Within 3 Days", pay_within_days: 3, rebate_percent: "2.000", formula: null, active: true },
  { id: 3, rule_name: "Within 7 Days", pay_within_days: 7, rebate_percent: "1.000", formula: "", active: true },
];

test("a formula slab decides the rebate offline as the server does; no formula keeps the percent", () => {
  const sameDay = decidePaidNowRebate({
    rules: formulaRules, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 10700, paidAmount: 10500,
  });
  assert.equal(sameDay.status, "APPLIED");
  assert.equal(sameDay.rebateAmount, 200);
  assert.equal(sameDay.netPayable, 10500);
  assert.equal(sameDay.percent, 1.869);
  assert.equal(sameDay.formula, "amount × 105 / 107");
  assert.equal(
    rebateExplanation(sameDay, { money }).text,
    `Paid on the arrival day: Same Day (pay amount × 105 / 107), rebate ${money(200)}`,
  );
  assert.equal(paidNowAmountDue({ rules: formulaRules, arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 100000 }), 98130.84);

  const threeDays = decidePaidNowRebate({
    rules: formulaRules, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-03", grossAmount: 10700, paidAmount: 10486,
  });
  assert.equal(threeDays.rebateAmount, 214);
  assert.equal(threeDays.formula, "");
  assert.equal(rebateExplanation(threeDays, { money }).text, `Paid 2 days after arrival: Within 3 Days, 2% rebate ${money(214)}`);
  const sevenDays = paidNowAmountDue({ rules: formulaRules, arrivalDate: "2026-11-01", paymentDate: "2026-11-07", grossAmount: 10700 });
  assert.equal(sevenDays, 10593, "an empty formula box is the 1%");
});

test("a formula that cannot be worked out is shown as an error, never as a rebate of ₹0", () => {
  const broken = [{ id: 9, rule_name: "Same Day", pay_within_days: 0, rebate_percent: 3, formula: "amount ×× 2", active: true }];
  const paidNow = decidePaidNowRebate({
    rules: broken, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 1000, paidAmount: 1000,
  });
  assert.equal(paidNow.status, "BAD_FORMULA");
  assert.equal(paidNow.applies, false);
  const note = rebateExplanation(paidNow, { money });
  assert.equal(note.isError, true);
  assert.match(note.text, /^The rebate formula for "Same Day" cannot be worked out: .*Fix it in Settings/);

  const preview = settleBillRebate({ rules: broken, bill, paymentDate: "2026-11-27", paymentAmount: 100 });
  assert.equal(preview.status, "BAD_FORMULA");
  assert.ok(preview.refusal, "the payment cannot be saved while the slab is broken");
  assert.equal(rebateExplanation(preview, { money }).isError, true);
});

test("clearing a bill under a formula slab previews the formula's rebate on the whole gross", () => {
  const formulaBill = { ...bill, gross_amount: "10700.00" };
  const preview = settleBillRebate({ rules: formulaRules, bill: formulaBill, paymentDate: bill.purchase_date, paymentAmount: 10500 });
  assert.equal(preview.potential, 200);
  assert.equal(preview.amountToSettle, 10500);
  assert.equal(preview.status, "APPLIED");
  assert.equal(preview.formula, "amount × 105 / 107");
  assert.equal(preview.percent, 1.869);
});

test("what the supplier's general payments already covered on a bill is not open", () => {
  // 3 days after arrival: Within 3 Days, 2% of the whole 2000 = 40; 500 already covered.
  const preview = settleBillRebate({ rules, bill: { ...bill, general_paid: "500.00" }, paymentDate: "2026-11-30", paymentAmount: 1460 });
  assert.equal(preview.open, 1500);
  assert.equal(preview.amountToSettle, 1460);
  assert.equal(preview.settles, true);
  assert.equal(preview.rebateAmount, 40);
});

// A typed rebate (3 Dec 2026): "automatic rebate if the bar of the rebate is empty or else I can
// type the rebate." The same numbers and codes as backend/purchaseRebate.js, which saves them.

test("the rebate box: empty is automatic, a number is the rebate, anything else is an error", () => {
  for (const blank of [undefined, null, "", "   "]) assert.deepEqual(readManualRebate(blank), { given: false, amount: null, error: null });
  assert.deepEqual(readManualRebate("150"), { given: true, amount: 150, error: null });
  assert.deepEqual(readManualRebate(" ₹1,250.505 "), { given: true, amount: 1250.51, error: null });
  assert.deepEqual(readManualRebate(0), { given: true, amount: 0, error: null }, "a typed 0 is a rebate of nothing, chosen");
  for (const bad of ["abc", "-5", -5, "1e3", "12abc", Number.NaN]) {
    const read = readManualRebate(bad);
    assert.equal(read.given, false);
    assert.equal(read.error.code, "INVALID_MANUAL_REBATE", String(bad));
  }
  assert.equal(MANUAL_REBATE_RULE_NAME, "Manual rebate");
});

test("a typed rebate on a bill applies whatever the payment, and never above the bill", () => {
  const typed = decideManualBillRebate({ grossAmount: 1124, manualAmount: 100 });
  assert.equal(typed.applies, true);
  assert.equal(typed.rebateAmount, 100);
  assert.equal(typed.netPayable, 1024);
  assert.equal(typed.percent, 8.897);
  const tooHigh = decideManualBillRebate({ grossAmount: 1124, manualAmount: 1124.01, money });
  assert.equal(tooHigh.applies, false);
  assert.equal(tooHigh.error.code, "MANUAL_REBATE_TOO_HIGH");
  assert.equal(tooHigh.rebateAmount, 0);
});

test("a payment with a typed rebate: payment and rebate together never more than is open", () => {
  const bill = { purchase_date: "2026-11-01", gross_amount: 1124, rebate_amount: 0, paid_amount: 0, linked_paid: 500, linked_rebate: 0, general_paid: 0 };
  const clears = settleBillManualRebate({ bill, paymentDate: "2026-11-20", paymentAmount: 600, manualRebate: 24 });
  assert.deepEqual([clears.open, clears.days, clears.rebateAmount, clears.settles, clears.refusal], [624, 19, 24, true, null]);
  const part = settleBillManualRebate({ bill, paymentDate: "2026-11-20", paymentAmount: 100, manualRebate: 24 });
  assert.equal(part.settles, false);
  assert.equal(part.rebateAmount, 24);
  const over = settleBillManualRebate({ bill, paymentDate: "2026-11-20", paymentAmount: 601, manualRebate: 24 });
  assert.equal(over.refusal.code, "PAYMENT_EXCEEDS_BILL");
  assert.equal(settleBillManualRebate({ bill, paymentDate: "", paymentAmount: 1, manualRebate: 1 }).refusal.code, "INVALID_PAYMENT_DATE");
});

test("a typed rebate over several bills is shared by what is open, the last taking the paisa", () => {
  assert.deepEqual(splitByAmounts(100, [1000, 2000]), [33.33, 66.67]);
  assert.deepEqual(splitByAmounts(10, [1, 1, 1]), [3.33, 3.33, 3.34]);
  assert.deepEqual(splitByAmounts(5, [0, 0]), [0, 5]);
});

const backendRebatePath = new URL("../../../backend/purchaseRebate.js", import.meta.url);
const backendRebate = existsSync(backendRebatePath) ? createRequire(import.meta.url)(backendRebatePath.pathname) : null;

test("typed rebates agree with backend/purchaseRebate.js to the paisa", { skip: backendRebate ? false : "backend/purchaseRebate.js not present" }, () => {
  for (const value of [undefined, "", " 12.345 ", "₹1,000", "0", "abc", "-1", 77]) {
    const ours = readManualRebate(value);
    const theirs = backendRebate.readManualRebate(value);
    assert.deepEqual([ours.given, ours.amount, ours.error?.code || null], [theirs.given, theirs.amount, theirs.error?.code || null], String(value));
  }
  for (const [gross, typed] of [[1124, 100], [10700, 214.5], [500, 500], [500, 500.01], [0, 0], [333.33, 33.333]]) {
    const ours = decideManualBillRebate({ grossAmount: gross, manualAmount: typed });
    const theirs = backendRebate.decideManualBillRebate({ grossAmount: gross, manualAmount: typed });
    assert.deepEqual(
      [ours.applies, ours.rebateAmount, ours.netPayable, ours.percent, ours.error?.code || null],
      [theirs.applies, theirs.rebateAmount, theirs.netPayable, theirs.percent, theirs.error?.code || null],
      `${gross} / ${typed}`,
    );
  }
  const bill = { purchase_date: "2026-11-01", gross_amount: "1124.00", rebate_amount: "0", paid_amount: "0", linked_paid: "500", linked_rebate: "0", general_paid: 0 };
  for (const [payment, typed, date] of [[600, 24, "2026-11-03"], [100, 24, "2026-11-03"], [601, 24, "2026-11-03"], [1, 1, ""], [0, 624, "2026-11-01"]]) {
    const ours = settleBillManualRebate({ bill, paymentDate: date, paymentAmount: payment, manualRebate: typed });
    const theirs = backendRebate.settleBillManualRebate({ bill, paymentDate: date, paymentAmount: payment, manualRebate: typed });
    assert.deepEqual(
      [ours.open, ours.rebateAmount, ours.percent, ours.settles, ours.refusal?.code || null],
      [theirs.open, theirs.rebateAmount, theirs.percent, theirs.settles, theirs.refusal?.code || null],
      `${payment} / ${typed} / ${date}`,
    );
  }
  for (const [total, amounts] of [[100, [1000, 2000]], [10, [1, 1, 1]], [5, [0, 0]], [99.99, [123.45, 678.9, 0.01]]]) {
    assert.deepEqual(splitByAmounts(total, amounts), backendRebate.splitByAmounts(total, amounts));
  }
});

// ---------------------------------------------------------------------------
// "No mandi tax no rebate" (Dhiraj, 27 Dec 2026)
// ---------------------------------------------------------------------------

test("a bill with no mandi tax earns no rebate, and says so instead of showing 0%", () => {
  const taxed = decidePaidNowRebate({
    rules, purchaseType: "CASH", arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000, paidAmount: 970,
  });
  assert.equal(taxed.status, "APPLIED", "the same bill with mandi tax earns the Same Day slab");
  assert.equal(taxed.rebateAmount, 30);

  const exempt = decidePaidNowRebate({
    rules, purchaseType: "CASH", arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000, paidAmount: 970,
    mandiTaxExempt: true,
  });
  assert.equal(exempt.status, "MANDI_TAX_EXEMPT");
  assert.equal(exempt.rebateAmount, 0);
  assert.equal(exempt.applies, false);
  assert.equal(exempt.amountDue, 1000, "the whole bill is due; the rebate never came off");
  assert.equal(exempt.netPayable, 1000);
  assert.equal(exempt.percent, 0, "no percentage beside a rebate of nothing");

  // The line on screen: a plain reason, not an error and not a bare 0%.
  const note = rebateExplanation(exempt, { money });
  assert.equal(note.isError, false);
  assert.match(note.text, /no rebate/i);
  assert.match(note.text, /mandi tax/i);

  // A credit bill too: it must not be promised a rebate when the payment clears it.
  const credit = decidePaidNowRebate({ rules, purchaseType: "CREDIT", arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000, mandiTaxExempt: true });
  assert.equal(credit.status, "MANDI_TAX_EXEMPT");
  assert.doesNotMatch(rebateExplanation(credit, { money }).text, /worked out when you pay/i);

  // What "Paid now" fills in is the whole bill.
  assert.equal(paidNowAmountDue({ rules, arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000, mandiTaxExempt: true }), 1000);
  assert.equal(paidNowAmountDue({ rules, arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000 }), 970);
});

test("the payment that clears an exempt credit bill is accepted and earns nothing", () => {
  const open = { purchase_date: "2026-12-20", gross_amount: "1000.00", rebate_amount: "0", paid_amount: "0", linked_paid: "0", linked_rebate: "0", general_paid: 0 };

  const taxed = settleBillRebate({ rules, bill: open, paymentDate: "2026-12-20", paymentAmount: 970, money });
  assert.equal(taxed.status, "APPLIED");
  assert.equal(taxed.rebateAmount, 30);

  for (const key of ["mandi_tax_exempt", "mandiTaxExempt"]) {
    const bill = { ...open, [key]: true };
    const settle = settleBillRebate({ rules, bill, paymentDate: "2026-12-20", paymentAmount: 1000, money });
    assert.equal(settle.status, "MANDI_TAX_EXEMPT", key);
    assert.equal(settle.settles, true, "the bill still clears; only the rebate is gone");
    assert.equal(settle.rebateAmount, 0);
    assert.equal(settle.potential, 0);
    assert.equal(settle.amountToSettle, 1000, "the whole bill has to be paid");
    assert.equal(settle.rule, null, "no slab is looked at");
    assert.equal(settle.refusal, "", "a payment against an exempt bill is not refused");
    // Paying 970 on it is simply short, not a settled bill.
    assert.equal(settleBillRebate({ rules, bill, paymentDate: "2026-12-20", paymentAmount: 970, money }).status, "PART_PAYMENT");
  }
});

test("a typed rebate on an exempt bill is refused, not silently dropped", () => {
  const refused = decideManualBillRebate({ grossAmount: 1000, manualAmount: 150, mandiTaxExempt: true, money });
  assert.equal(refused.applies, false);
  assert.equal(refused.rebateAmount, 0);
  assert.equal(refused.error.code, "MANDI_TAX_EXEMPT_NO_REBATE");
  assert.match(refused.error.message, /no rebate/i);
  // The owner is told, and told what to do about it.
  assert.match(refused.error.message, /No mandi tax on this one/);

  // Unticked, the same typed rebate stands.
  assert.equal(decideManualBillRebate({ grossAmount: 1000, manualAmount: 150, money }).rebateAmount, 150);

  const bill = { purchase_date: "2026-12-20", gross_amount: "1000.00", rebate_amount: "0", paid_amount: "0", linked_paid: "0", linked_rebate: "0", general_paid: 0, mandi_tax_exempt: true };
  assert.equal(settleBillManualRebate({ bill, paymentDate: "2026-12-20", paymentAmount: 850, manualRebate: 150, money }).refusal.code, "MANDI_TAX_EXEMPT_NO_REBATE");
  // A typed rebate of nothing is how the day-payment screen measures what is open: not a refusal.
  const measured = settleBillManualRebate({ bill, paymentDate: "2026-12-20", paymentAmount: 0, manualRebate: 0, money });
  assert.equal(measured.refusal, null);
  assert.equal(measured.open, 1000);
});

test("the mandi-tax exemption decides the rebate the same way on the server", { skip: backendRebate ? false : "backend/purchaseRebate.js not present" }, () => {
  assert.equal(MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE, backendRebate.MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE, "one sentence, both sides");

  for (const purchaseType of ["CASH", "CREDIT"]) {
    const ours = decidePaidNowRebate({ rules, purchaseType, arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000, paidAmount: 1000, mandiTaxExempt: true });
    const theirs = backendRebate.decidePaidNowRebate({ rules, purchaseType, arrivalDate: "2026-12-20", paymentDate: "2026-12-20", grossAmount: 1000, paidAmount: 1000, mandiTaxExempt: true });
    assert.deepEqual([ours.applies, ours.rebateAmount, ours.netPayable], [theirs.applies, theirs.rebateAmount, theirs.netPayable], purchaseType);
    // The two copies name the state differently (`status` here, `reason` there); the name itself is
    // the same word, so a reader of either file finds this rule.
    assert.equal(ours.status, "MANDI_TAX_EXEMPT");
    assert.equal(theirs.reason, "MANDI_TAX_EXEMPT");
  }

  const bill = { purchase_date: "2026-12-20", gross_amount: "1000.00", rebate_amount: "0", paid_amount: "0", linked_paid: "0", linked_rebate: "0", general_paid: 0, mandi_tax_exempt: true };
  for (const [payment, typed] of [[1000, 0], [850, 150], [0, 0]]) {
    const ours = settleBillManualRebate({ bill, paymentDate: "2026-12-20", paymentAmount: payment, manualRebate: typed });
    const theirs = backendRebate.settleBillManualRebate({ bill, paymentDate: "2026-12-20", paymentAmount: payment, manualRebate: typed });
    assert.deepEqual([ours.rebateAmount, ours.settles, ours.refusal?.code || null], [theirs.rebateAmount, theirs.settles, theirs.refusal?.code || null], `${payment} / ${typed}`);
  }
  const settle = settleBillRebate({ rules, bill, paymentDate: "2026-12-20", paymentAmount: 1000 });
  const settleThem = backendRebate.settleBillRebate({ rules, bill, paymentDate: "2026-12-20", paymentAmount: 1000 });
  assert.deepEqual([settle.potential, settle.amountToSettle, settle.settles], [settleThem.potential, settleThem.amountToSettle, settleThem.settles]);
  assert.equal(settleThem.rule, null);
});

test("a cash purchase says it is cash, not that someone ticked the mandi tax off", () => {
  // The exempt sentence names the tick. On a cash purchase there is no tick on the screen, so it
  // sent the reader hunting for a control that is not offered (27 Dec 2026).
  const exempt = { status: "MANDI_TAX_EXEMPT" };
  assert.equal(
    rebateExplanation(exempt, { cashPurchase: true }).text,
    "Bought with cash on the spot, so there is no mandi tax and no rebate.",
  );
  assert.equal(
    rebateExplanation(exempt).text,
    "Mandi tax is not charged on this one, so there is no rebate either.",
  );
  // Only the words change: neither is an error state, and no other state is touched.
  assert.equal(rebateExplanation(exempt, { cashPurchase: true }).isError, false);
  assert.equal(
    rebateExplanation({ status: "CREDIT" }, { cashPurchase: true }).text,
    rebateExplanation({ status: "CREDIT" }).text,
  );
});
