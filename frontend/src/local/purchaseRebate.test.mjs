import test from "node:test";
import assert from "node:assert/strict";
import {
  decidePaidNowRebate,
  isRebateDate,
  paidNowAmountDue,
  pickRebateRule,
  rebateDays,
  rebateExplanation,
  settleBillRebate,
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
  assert.match(app, /setPurchasePaidAmount\(paidNowDefault\(paidNowAmountDue\(\{/);
  // A charge that cannot price itself stops the save.
  assert.match(app, /purchaseChargesProblem\(purchaseChargesPriced\)/);
  // Pay Supplier: the bill's rebate is the server's; a failed bill list is an error, not empty.
  const accountsStart = app.indexOf("function AccountsModule(");
  const accounts = app.slice(accountsStart, app.indexOf("\nfunction ", accountsStart + 1));
  assert.match(accounts, /settleBillRebate\(\{ rules: rebateRules, bill: selectedBill/);
  assert.match(accounts, /rebate_amount: !isSupplierPayment \? 0 : selectedBill \? 0 :/);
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
