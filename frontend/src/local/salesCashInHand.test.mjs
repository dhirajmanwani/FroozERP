import test from "node:test";
import assert from "node:assert/strict";

import { cashInHandBreakdown, cashInHandUnavailableWords } from "./salesCashInHand.js";

const cashBook = {
  opening_cash: 1000,
  cash_receipts: 5000,
  cash_payments: 2300,
  closing_cash: 3700,
  rows: [
    { account_type: "CUSTOMER", source_type: "POS Sale", receipt_cash: 4500, payment_cash: 0 },
    { account_type: "CUSTOMER", source_type: "Customer Receipt", receipt_cash: 500, payment_cash: 0 },
    { account_type: "SUPPLIER", source_type: "Supplier Payment", receipt_cash: 0, payment_cash: 1500 },
    { account_type: "EXPENSE", source_type: "Expense", receipt_cash: 0, payment_cash: 400 },
    { account_type: "EMPLOYEE", source_type: "Expense", receipt_cash: 0, payment_cash: 300 },
    { account_type: "CUSTOMER", source_type: "Sale Return Refund", receipt_cash: 0, payment_cash: 100 },
  ],
};

test("the cash in hand is the cash book's own closing cash, with the day's payments named", () => {
  const breakdown = cashInHandBreakdown({ cashBook });
  assert.equal(breakdown.closing, 3700, "the drawer's figure, not a second sum of the same movements");
  assert.equal(breakdown.supplierCash, 1500, "cash handed to suppliers, which 'Cash after expenses' never took off");
  assert.equal(breakdown.expenseCash, 700, "wages count as an expense: the cash book marks a salary row EMPLOYEE");
  assert.equal(breakdown.otherCash, 100, "the cash refund, left over once suppliers and expenses are named");
  assert.equal(breakdown.supplierCash + breakdown.expenseCash + breakdown.otherCash, breakdown.cashOut,
    "the three parts add up to the cash book's own cash paid out");
  assert.equal(breakdown.opening + breakdown.cashIn - breakdown.cashOut, breakdown.closing);
});

test("a day on which no cash moved is zero, and a book that could not be read is not", () => {
  const quiet = cashInHandBreakdown({
    cashBook: { opening_cash: 0, cash_receipts: 0, cash_payments: 0, closing_cash: 0, rows: [] },
  });
  assert.equal(quiet.closing, 0);
  assert.equal(quiet.unknown, undefined);

  for (const [label, input] of [
    ["offline", { offline: true }],
    ["a failed load", { loadError: "Network Error" }],
    ["no cash book at all", {}],
    ["a blanked cash book", { cashBook: {} }],
    ["a book with figures but no rows", { cashBook: { opening_cash: 1, cash_receipts: 1, cash_payments: 0, closing_cash: 2 } }],
  ]) {
    const breakdown = cashInHandBreakdown(input);
    assert.equal(breakdown.unknown, true, `${label}: no figure, never 0`);
    assert.equal(breakdown.closing, undefined, `${label}: nothing to render as an amount`);
    assert.ok(cashInHandUnavailableWords(breakdown).length > 0, `${label}: says why`);
  }
  assert.equal(cashInHandUnavailableWords(cashInHandBreakdown({ offline: true })), "Needs internet");
  assert.equal(cashInHandUnavailableWords(cashInHandBreakdown({ loadError: "x" })), "Cash book did not load");
});

test("a failed load is reported even when the screen is also offline", () => {
  const breakdown = cashInHandBreakdown({ loadError: "Network Error", offline: true });
  assert.equal(breakdown.reason, "FAILED");
});

test("a narrowed Sales History shows no cash in hand, the same rule as cash after expenses", () => {
  const breakdown = cashInHandBreakdown({ cashBook, narrowed: true });
  assert.deepEqual(breakdown, { narrowed: true });
  assert.equal(cashInHandUnavailableWords(breakdown), "Clear filters to see");
});

test("string amounts from the server are read as numbers, and rounding stays at paise", () => {
  const breakdown = cashInHandBreakdown({
    cashBook: {
      opening_cash: "100.005",
      cash_receipts: "0.10",
      cash_payments: "0.20",
      closing_cash: "99.91",
      rows: [{ account_type: "SUPPLIER", payment_cash: "0.20" }],
    },
  });
  assert.equal(breakdown.closing, 99.91);
  assert.equal(breakdown.supplierCash, 0.2);
  assert.equal(breakdown.otherCash, 0, "never a negative leftover");
});
