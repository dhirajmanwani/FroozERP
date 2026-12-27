"use strict";

/**
 * The supplier rebate rules (`purchaseRebate.js`): picked by days from arrival to payment, earned
 * by "Paid now" only when the bill is paid in full, and on a credit bill only by the payment that
 * clears it. The frontend mirrors these in `frontend/src/local/purchaseRebate.js`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  rebateDays,
  pickRebateRule,
  decidePaidNowRebate,
  settleBillRebate,
  applyRebateToLines,
  formatRupees,
  decideManualBillRebate,
  settleBillManualRebate,
  MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE,
} = require("./purchaseRebate");

// The seeded rules, as Postgres returns them (NUMERIC as text).
const RULES = [
  { id: 1, rule_name: "Same Day", pay_within_days: 0, rebate_percent: "3.000", active: true },
  { id: 2, rule_name: "Within 3 Days", pay_within_days: 3, rebate_percent: "2.000", active: true },
  { id: 3, rule_name: "Within 7 Days", pay_within_days: 7, rebate_percent: "1.000", active: true },
  { id: 4, rule_name: "Later", pay_within_days: 15, rebate_percent: "0.000", active: true },
];

test("days are whole calendar days from arrival to payment; earlier payment is 0; a bad date is NaN", () => {
  assert.equal(rebateDays("2026-11-01", "2026-11-01"), 0);
  assert.equal(rebateDays("2026-11-01", "2026-11-04"), 3);
  assert.equal(rebateDays("2026-02-27", "2026-03-01"), 2, "across a month end");
  assert.equal(rebateDays("2026-03-28", "2026-03-30"), 2, "no daylight-saving drift");
  assert.equal(rebateDays("2026-11-05", "2026-11-01"), 0, "paid before arrival clamps to 0");
  assert.ok(Number.isNaN(rebateDays("2026-02-30", "2026-03-01")), "not a real date");
  assert.ok(Number.isNaN(rebateDays("", "2026-03-01")));
  assert.ok(Number.isNaN(rebateDays("2026-11-01", null)));
  assert.ok(Number.isNaN(rebateDays("01-11-2026", "2026-11-01")));
});

test("the smallest pay_within_days that still covers the days wins; none means 0%", () => {
  const pick = (days) => pickRebateRule(RULES, days);
  assert.equal(pick(0).rule.rule_name, "Same Day", "pay_within_days 0 is a real rule, not a missing one");
  assert.equal(pick(0).percent, 3);
  assert.equal(pick(1).rule.rule_name, "Within 3 Days");
  assert.equal(pick(3).percent, 2);
  assert.equal(pick(4).rule.rule_name, "Within 7 Days");
  assert.equal(pick(8).rule.rule_name, "Later");
  assert.equal(pick(8).percent, 0);
  assert.deepEqual(pick(16), { rule: null, percent: 0 });
  assert.deepEqual(pick(Number.NaN), { rule: null, percent: 0 }, "a bad date never picks a rule");
});

test("a tie on the window goes to the higher percent; a blank window or percent is skipped, not 0", () => {
  const rules = [
    { id: 1, rule_name: "Low", pay_within_days: 3, rebate_percent: "1", active: true },
    { id: 2, rule_name: "High", pay_within_days: 3, rebate_percent: "2.5", active: true },
    { id: 3, rule_name: "Blank window", pay_within_days: null, rebate_percent: "9", active: true },
    { id: 4, rule_name: "Blank percent", pay_within_days: 0, rebate_percent: "", active: true },
  ];
  assert.equal(pickRebateRule(rules, 0).rule.rule_name, "High", "the blank-percent same-day rule is not a 0% match");
  assert.equal(pickRebateRule(rules, 0).percent, 2.5);
  assert.equal(pickRebateRule([...rules].reverse(), 2).rule.rule_name, "High", "order does not matter");
  assert.deepEqual(pickRebateRule([rules[2]], 0), { rule: null, percent: 0 });
});

test("inactive rules are skipped and the order of the list does not matter", () => {
  const rules = [
    { ...RULES[2] },
    { ...RULES[1], active: false },
    { ...RULES[0] },
  ];
  assert.equal(pickRebateRule(rules, 2).rule.rule_name, "Within 7 Days", "the 3-day rule is off");
  assert.equal(pickRebateRule(rules, 0).rule.rule_name, "Same Day");
  assert.deepEqual(pickRebateRule([], 0), { rule: null, percent: 0 });
  assert.deepEqual(pickRebateRule(null, 0), { rule: null, percent: 0 });
});

test("paid now in full within 3 days earns 2% of the whole gross", () => {
  const decision = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-03",
    grossAmount: 1000, paidAmount: 980,
  });
  assert.equal(decision.applies, true);
  assert.equal(decision.days, 2);
  assert.equal(decision.rule.rule_name, "Within 3 Days");
  assert.equal(decision.rebateAmount, 20);
  assert.equal(decision.netPayable, 980);
  assert.equal(decision.reason, null);
});

test("paid now short of the net earns nothing; the bill is owed in full gross", () => {
  const decision = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01",
    grossAmount: 1000, paidAmount: 969.99,
  });
  assert.equal(decision.applies, false);
  assert.equal(decision.reason, "NOT_PAID_IN_FULL");
  assert.equal(decision.rebateAmount, 0);
  assert.equal(decision.netPayable, 1000);
  assert.equal(decision.rule, null);
  assert.equal(decision.percent, 0);
  // Half a paisa short still counts as paid.
  const close = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01",
    grossAmount: 1000, paidAmount: 969.996,
  });
  assert.equal(close.applies, true);
  assert.equal(close.rebateAmount, 30);
});

test("paid now with no payment date is paid on the arrival day", () => {
  const decision = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "",
    grossAmount: 500, paidAmount: 485,
  });
  assert.equal(decision.days, 0);
  assert.equal(decision.rule.rule_name, "Same Day");
  assert.equal(decision.rebateAmount, 15);
});

test("credit (pay later) earns nothing at completion; too late earns nothing", () => {
  const credit = decidePaidNowRebate({
    rules: RULES, purchaseType: "CREDIT", arrivalDate: "2026-11-01", paymentDate: "2026-11-01",
    grossAmount: 1000, paidAmount: 0,
  });
  assert.deepEqual(
    { applies: credit.applies, reason: credit.reason, rebate: credit.rebateAmount, net: credit.netPayable, rule: credit.rule },
    { applies: false, reason: "CREDIT", rebate: 0, net: 1000, rule: null },
  );
  const late = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-20",
    grossAmount: 1000, paidAmount: 1000,
  });
  assert.equal(late.reason, "NO_RULE");
  assert.equal(late.rebateAmount, 0);
  const bad = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-13-01",
    grossAmount: 1000, paidAmount: 1000,
  });
  assert.equal(bad.reason, "INVALID_DATE");
});

const BILL = { purchaseDate: "2026-11-01", grossAmount: 1000, rebateAmount: 0, paidAmount: 0, linkedPaid: 0, linkedRebate: 0 };

test("a credit bill paid in full within 3 days: the clearing payment earns 2%", () => {
  const result = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-11-04", paymentAmount: 980 });
  assert.equal(result.refusal, null);
  assert.equal(result.days, 3);
  assert.equal(result.open, 1000);
  assert.equal(result.potential, 20);
  assert.equal(result.amountToSettle, 980);
  assert.equal(result.settles, true);
  assert.equal(result.rebateAmount, 20);
  assert.equal(result.rule.rule_name, "Within 3 Days");
});

test("a part payment earns nothing; the payment that clears the bill earns the whole rebate", () => {
  const part = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-11-02", paymentAmount: 500 });
  assert.equal(part.refusal, null);
  assert.equal(part.settles, false);
  assert.equal(part.rebateAmount, 0);

  const after = { ...BILL, linkedPaid: 500 };
  const clearing = settleBillRebate({ rules: RULES, bill: after, paymentDate: "2026-11-03", paymentAmount: 480 });
  assert.equal(clearing.open, 500);
  assert.equal(clearing.potential, 20, "on the whole bill's gross, not on what this payment covers");
  assert.equal(clearing.amountToSettle, 480);
  assert.equal(clearing.settles, true);
  assert.equal(clearing.rebateAmount, 20);
});

test("too much against a bill is refused, naming what it needs and the rebate", () => {
  const over = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-11-03", paymentAmount: 1000 });
  assert.equal(over.refusal.code, "PAYMENT_EXCEEDS_BILL");
  assert.match(over.refusal.message, /needs only ₹980\.00 to clear after the ₹20\.00 rebate/);
  assert.equal(over.rebateAmount, 0);
  const late = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-12-01", paymentAmount: 1000.01 });
  assert.equal(late.refusal.code, "PAYMENT_EXCEEDS_BILL");
  assert.match(late.refusal.message, /needs only ₹1,000\.00 to clear\. /, "no rebate named when there is none");
  // Within half a paisa of the target is the target.
  const close = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-11-03", paymentAmount: 980.004 });
  assert.equal(close.refusal, null);
  assert.equal(close.rebateAmount, 20);
});

test("a settled bill refuses any payment against it", () => {
  const settled = { ...BILL, linkedPaid: 980, linkedRebate: 20 };
  const result = settleBillRebate({ rules: RULES, bill: settled, paymentDate: "2026-11-03", paymentAmount: 1 });
  assert.equal(result.open, 0);
  assert.equal(result.refusal.code, "BILL_ALREADY_SETTLED");
});

test("a rebate the bill already took is not given twice", () => {
  // An old credit bill that booked 1% at completion, paid within 3 days: only the extra 1% is due.
  const old = { ...BILL, rebateAmount: 10 };
  const result = settleBillRebate({ rules: RULES, bill: old, paymentDate: "2026-11-03", paymentAmount: 980 });
  assert.equal(result.open, 990);
  assert.equal(result.potential, 10);
  assert.equal(result.amountToSettle, 980, "1000 - 10 taken - 980 paid - 10 more rebate = 0");
  assert.equal(result.rebateAmount, 10);
  // A "paid now" short payment, cleared later: the bill's own paid amount counts toward clearing.
  const short = { ...BILL, paidAmount: 900 };
  const clear = settleBillRebate({ rules: RULES, bill: short, paymentDate: "2026-11-02", paymentAmount: 80 });
  assert.equal(clear.amountToSettle, 80);
  assert.equal(clear.rebateAmount, 20);
});

test("the rebate never takes a bill below zero", () => {
  // Part payments dated late (no rebate) left 5 open; a clearing payment back-dated to the arrival
  // day picks 3% (30), which is more than is open.
  const bill = { ...BILL, linkedPaid: 995 };
  const result = settleBillRebate({ rules: RULES, bill, paymentDate: "2026-11-01", paymentAmount: 0.001 });
  assert.equal(result.open, 5);
  assert.equal(result.potential, 5, "capped at what is open");
  assert.equal(result.amountToSettle, 0);
});

test("a bad payment date or amount is refused, never read as 0%", () => {
  const badDate = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "soon", paymentAmount: 10 });
  assert.equal(badDate.refusal.code, "INVALID_PAYMENT_DATE");
  const badAmount = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-11-02", paymentAmount: 0 });
  assert.equal(badAmount.refusal.code, "INVALID_PAYMENT_AMOUNT");
});

test("the bill rebate is worked out once and shared across lines to the paisa", () => {
  const one = applyRebateToLines([{ grossAmount: 1000, quantity: 3 }], 2);
  assert.deepEqual(one, [{ rebateAmount: 20, netPayable: 980, effectiveCostPerUnit: 326.6667 }]);

  // Three lines whose per-line rounding would not add up to the bill's rebate.
  const lines = [{ grossAmount: 333.33, quantity: 1 }, { grossAmount: 333.33, quantity: 1 }, { grossAmount: 333.34, quantity: 2 }];
  const shared = applyRebateToLines(lines, 3);
  const total = Math.round(shared.reduce((sum, line) => sum + line.rebateAmount, 0) * 100) / 100;
  assert.equal(total, 30, "the lines add up to round2(1000 x 3%)");
  assert.equal(shared[2].effectiveCostPerUnit, Math.round((333.34 - shared[2].rebateAmount) / 2 * 10000) / 10000);

  const none = applyRebateToLines(lines, 0);
  assert.deepEqual(none.map((line) => line.rebateAmount), [0, 0, 0]);
  assert.deepEqual(none.map((line) => line.netPayable), [333.33, 333.33, 333.34]);
  assert.deepEqual(applyRebateToLines([], 2), []);
});

test("rupees read the Indian way", () => {
  assert.equal(formatRupees(980), "₹980.00");
  assert.equal(formatRupees(123456.5), "₹1,23,456.50");
  assert.equal(formatRupees(0), "₹0.00");
});

test("coverBillsWithGeneralPayments takes what is owed beyond the outstanding off the oldest bills", () => {
  const { coverBillsWithGeneralPayments } = require("./purchaseRebate");
  const bills = [{ id: 1, open_amount: 500 }, { id: 2, open_amount: 300 }, { id: 3, open_amount: 200 }];
  assert.deepEqual(coverBillsWithGeneralPayments(bills, 350).map((b) => [b.id, b.open_amount, b.general_paid]), [
    [1, 0, 500], [2, 150, 150], [3, 200, 0],
  ]);
  assert.deepEqual(coverBillsWithGeneralPayments(bills, 2000).map((b) => b.general_paid), [0, 0, 0], "an opening balance still owed covers nothing");
  assert.deepEqual(coverBillsWithGeneralPayments(bills, -50).map((b) => b.open_amount), [0, 0, 0], "an overpaid supplier is owed nothing");
  assert.deepEqual(coverBillsWithGeneralPayments(bills, null).map((b) => b.open_amount), [500, 300, 200], "unknown outstanding takes nothing off");
});

// ---------------------------------------------------------------------------------------------
// A slab's formula (2 Dec 2026): what is paid, such as amount × 105 / 107. Empty keeps the percent.
// ---------------------------------------------------------------------------------------------

const FORMULA_RULES = [
  { id: 1, rule_name: "Same Day", pay_within_days: 0, rebate_percent: "0.000", formula: "amount × 105 / 107", active: true },
  { id: 2, rule_name: "Within 3 Days", pay_within_days: 3, rebate_percent: "2.000", formula: null, active: true },
  { id: 3, rule_name: "Within 7 Days", pay_within_days: 7, rebate_percent: "1.000", formula: "", active: true },
];

test("a formula slab decides the rebate; a slab with no formula keeps its percent exactly", () => {
  const sameDay = decidePaidNowRebate({
    rules: FORMULA_RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 10700, paidAmount: 10500,
  });
  assert.equal(sameDay.applies, true);
  assert.equal(sameDay.rule.id, 1, "a 0% slab with a formula is a real slab");
  assert.equal(sameDay.rebateAmount, 200, "not 214 (2%)");
  assert.equal(sameDay.netPayable, 10500);
  assert.equal(sameDay.percent, 1.869, "the effective percent, 3 dp, for display");
  assert.equal(sameDay.formula, "amount × 105 / 107");

  const threeDays = decidePaidNowRebate({
    rules: FORMULA_RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-03", grossAmount: 10700, paidAmount: 10486,
  });
  assert.equal(threeDays.rebateAmount, 214, "round2(10700 × 2 / 100), as before");
  assert.equal(threeDays.percent, 2);
  assert.equal(threeDays.formula, null);
  const sevenDays = decidePaidNowRebate({
    rules: FORMULA_RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-07", grossAmount: 10700, paidAmount: 10593,
  });
  assert.equal(sevenDays.rebateAmount, 107, "an empty formula box is the percent");

  // Short of what the formula leaves to pay: nothing now.
  const short = decidePaidNowRebate({
    rules: FORMULA_RULES, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 10700, paidAmount: 10499,
  });
  assert.equal(short.applies, false);
  assert.equal(short.reason, "NOT_PAID_IN_FULL");
  assert.equal(short.formula, null);
});

test("a formula that cannot be worked out is a refusal, never a rebate of 0", () => {
  const broken = [{ id: 9, rule_name: "Same Day", pay_within_days: 0, rebate_percent: 3, formula: "amount ×× 2", active: true }];
  const paidNow = decidePaidNowRebate({
    rules: broken, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 1000, paidAmount: 1000,
  });
  assert.equal(paidNow.applies, false);
  assert.equal(paidNow.reason, "BAD_FORMULA");
  assert.equal(paidNow.error.code, "REBATE_FORMULA_INVALID");
  assert.match(paidNow.error.message, /^The rebate formula for "Same Day" cannot be worked out: .*Fix it in Settings/);

  const settle = settleBillRebate({ rules: broken, bill: BILL, paymentDate: "2026-11-01", paymentAmount: 1000 });
  assert.equal(settle.refusal.code, "REBATE_FORMULA_INVALID");
  assert.equal(settle.rebateAmount, 0);

  // A formula that gives more than the bill on this bill is refused too (it passed the save check
  // only because it was saved before the check, or edited in the database).
  const richer = [{ id: 9, rule_name: "Odd", pay_within_days: 0, rebate_percent: 0, formula: "amount + 5", active: true }];
  const odd = decidePaidNowRebate({ rules: richer, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 1000, paidAmount: 1000 });
  assert.equal(odd.reason, "BAD_FORMULA");
  assert.match(odd.error.message, /gives ₹1,005 to pay/);
});

test("clearing a credit bill under a formula slab earns the formula's rebate on the whole gross", () => {
  const bill = { ...BILL, grossAmount: 10700 };
  const partial = settleBillRebate({ rules: FORMULA_RULES, bill, paymentDate: "2026-11-01", paymentAmount: 5000 });
  assert.equal(partial.potential, 200);
  assert.equal(partial.amountToSettle, 10500);
  assert.equal(partial.settles, false);
  const clearing = settleBillRebate({ rules: FORMULA_RULES, bill: { ...bill, linkedPaid: 5000 }, paymentDate: "2026-11-01", paymentAmount: 5500 });
  assert.equal(clearing.settles, true);
  assert.equal(clearing.rebateAmount, 200);
  assert.equal(clearing.percent, 1.869);
  assert.equal(clearing.formula, "amount × 105 / 107");
});

test("a rule with a formula but no percent is used; one with neither is still skipped", () => {
  const rules = [
    { id: 1, rule_name: "Blank", pay_within_days: 0, rebate_percent: null, active: true },
    { id: 2, rule_name: "Formula only", pay_within_days: 1, rebate_percent: null, formula: "amount / 1.02", active: true },
  ];
  assert.equal(pickRebateRule(rules, 0).rule.id, 2, "the blank 0-day rule is skipped, not read as 0%");
  const result = decidePaidNowRebate({ rules, purchaseType: "CASH", arrivalDate: "2026-11-01", paymentDate: "2026-11-01", grossAmount: 10200, paidAmount: 10000 });
  assert.equal(result.rebateAmount, 200);
});

test("the bill's rebate amount is shared across lines as decided, to the paisa", () => {
  // 100000 at amount × 105 / 107: 1869.16. Its effective percent (1.869) would give 1869.00 and
  // the lines would not add up to the bill.
  const lines = [{ grossAmount: 33333.33, quantity: 10 }, { grossAmount: 33333.33, quantity: 7 }, { grossAmount: 33333.34, quantity: 3 }];
  const shared = applyRebateToLines(lines, { rebateAmount: 1869.16 });
  const total = Math.round(shared.reduce((sum, line) => sum + line.rebateAmount, 0) * 100) / 100;
  assert.equal(total, 1869.16);
  assert.deepEqual(shared.map((line) => line.rebateAmount), [623.05, 623.05, 623.06]);
  assert.equal(applyRebateToLines([{ grossAmount: 10700, quantity: 1 }], { rebateAmount: 200 })[0].netPayable, 10500);
  assert.deepEqual(applyRebateToLines(lines, { rebateAmount: 0 }).map((line) => line.rebateAmount), [0, 0, 0]);
  // A number is still a percent, as every existing caller passes.
  assert.equal(applyRebateToLines([{ grossAmount: 1000, quantity: 1 }], 2)[0].rebateAmount, 20);
});

// ---------------------------------------------------------------------------------------------
// "No mandi tax no rebate" (the owner, 27 Dec 2026)
// ---------------------------------------------------------------------------------------------

test("no mandi tax, no rebate: a Paid now bill that would have earned 2% earns nothing", () => {
  const input = {
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-12-20", paymentDate: "2026-12-22",
    grossAmount: 1000, paidAmount: 1000,
  };
  // Pinned first without the tick, so a regression here shows as a changed number, not a missing one.
  const taxed = decidePaidNowRebate(input);
  assert.equal(taxed.applies, true);
  assert.equal(taxed.rebateAmount, 20);
  assert.equal(taxed.rule.rule_name, "Within 3 Days");

  const exempt = decidePaidNowRebate({ ...input, mandiTaxExempt: true });
  assert.equal(exempt.applies, false);
  assert.equal(exempt.reason, "MANDI_TAX_EXEMPT", "its own state, never a rebate of 0%");
  assert.equal(exempt.rebateAmount, 0);
  assert.equal(exempt.netPayable, 1000, "the whole gross is due");
  assert.equal(exempt.rule, null);
  assert.equal(exempt.percent, 0);
  assert.equal(exempt.formula, null);
  assert.equal(exempt.error, null, "the bill itself is fine; only the rebate is gone");
});

test("no mandi tax, no rebate: the tick is read before the payment type, the dates and the rules", () => {
  // A credit bill, which would have read "CREDIT" (and promised a rebate when it is paid).
  const credit = decidePaidNowRebate({
    rules: RULES, purchaseType: "CREDIT", arrivalDate: "2026-12-20", paymentDate: "2026-12-20",
    grossAmount: 1000, paidAmount: 0, mandiTaxExempt: true,
  });
  assert.equal(credit.reason, "MANDI_TAX_EXEMPT");
  // A date that cannot be read, and no rules at all: still the tick's own state.
  const noDate = decidePaidNowRebate({
    rules: [], purchaseType: "CASH", arrivalDate: "not-a-date", paymentDate: "2026-12-20",
    grossAmount: 1000, paidAmount: 1000, mandiTaxExempt: true,
  });
  assert.equal(noDate.reason, "MANDI_TAX_EXEMPT");
  assert.equal(noDate.rebateAmount, 0);
  // Only `true` is the tick: anything else leaves every rule above exactly as it was.
  const falsy = decidePaidNowRebate({
    rules: RULES, purchaseType: "CASH", arrivalDate: "2026-12-20", paymentDate: "2026-12-22",
    grossAmount: 1000, paidAmount: 1000, mandiTaxExempt: false,
  });
  assert.equal(falsy.rebateAmount, 20);
});

test("no mandi tax, no rebate: the payment that clears an exempt credit bill is taken, and earns 0", () => {
  const taxed = settleBillRebate({ rules: RULES, bill: BILL, paymentDate: "2026-11-03", paymentAmount: 980 });
  assert.equal(taxed.potential, 20);
  assert.equal(taxed.rebateAmount, 20);

  // The same bill with the tick, in each spelling the callers use.
  for (const exemptBill of [{ ...BILL, mandiTaxExempt: true }, { ...BILL, mandi_tax_exempt: true }]) {
    const measured = settleBillRebate({ rules: RULES, bill: exemptBill, paymentDate: "2026-11-03", paymentAmount: 1000 });
    assert.equal(measured.refusal, null, "a payment against such a bill is still accepted");
    assert.equal(measured.rule, null, "no rule is picked, so nothing is earned");
    assert.equal(measured.potential, 0);
    assert.equal(measured.percent, 0);
    assert.equal(measured.formula, null);
    assert.equal(measured.open, 1000);
    assert.equal(measured.amountToSettle, 1000, "the whole open amount clears it");
    assert.equal(measured.settles, true);
    assert.equal(measured.rebateAmount, 0);
  }
  // Paying only what a taxed bill would have needed now leaves the bill short, and earns nothing.
  const short = settleBillRebate({ rules: RULES, bill: { ...BILL, mandiTaxExempt: true }, paymentDate: "2026-11-03", paymentAmount: 980 });
  assert.equal(short.refusal, null);
  assert.equal(short.settles, false);
  assert.equal(short.rebateAmount, 0);
});

test("no mandi tax, no rebate: a typed rebate is refused, and a typed 0 is not", () => {
  const typed = decideManualBillRebate({ grossAmount: 1000, manualAmount: 150, mandiTaxExempt: true });
  assert.equal(typed.applies, false);
  assert.equal(typed.rebateAmount, 0);
  assert.equal(typed.netPayable, 1000);
  assert.equal(typed.error.code, "MANDI_TAX_EXEMPT_NO_REBATE");
  assert.equal(typed.error.message, MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE);
  // Without the tick the typed rebate stands, exactly as it did.
  const allowed = decideManualBillRebate({ grossAmount: 1000, manualAmount: 150 });
  assert.equal(allowed.applies, true);
  assert.equal(allowed.rebateAmount, 150);

  const exemptBill = { ...BILL, mandi_tax_exempt: true };
  const onPayment = settleBillManualRebate({ bill: exemptBill, paymentDate: "2026-11-03", paymentAmount: 850, manualRebate: 150 });
  assert.equal(onPayment.refusal.code, "MANDI_TAX_EXEMPT_NO_REBATE");
  assert.equal(onPayment.refusal.message, MANDI_TAX_EXEMPT_NO_REBATE_MESSAGE);
  assert.equal(onPayment.rebateAmount, 0);

  // A rebate of exactly 0 is how the day-payment screen measures what is open: never refused.
  const measured = settleBillManualRebate({ bill: exemptBill, paymentDate: "2026-11-03", paymentAmount: 0, manualRebate: 0 });
  assert.equal(measured.refusal, null);
  assert.equal(measured.open, 1000);
  assert.equal(measured.rebateAmount, 0);
  // And a plain payment with no rebate still clears such a bill.
  const paid = settleBillManualRebate({ bill: exemptBill, paymentDate: "2026-11-03", paymentAmount: 1000, manualRebate: 0 });
  assert.equal(paid.refusal, null);
  assert.equal(paid.settles, true);
  assert.equal(paid.rebateAmount, 0);
});
