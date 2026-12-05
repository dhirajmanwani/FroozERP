import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { dayBookVoucherLabel, paymentModeInOut, paymentReportTotals, reportExpensesOrUnknown, saleGrossAmount, salesCashAfterExpenses, salesHistoryMoneyTotals } from "./salesReportTotals.js";

test("card is bank money, and a mixed bill splits by its payments", () => {
  const totals = salesHistoryMoneyTotals([
    { payment_mode: "CARD", total_amount: 300, gross_amount: 320 },
    { payment_mode: "MIXED", total_amount: 1000, gross_amount: 1000, payments: [{ mode: "CASH", amount: 400 }, { mode: "UPI", amount: 600 }] },
    { payment_mode: "CASH", total_amount: 50 },
  ]);
  assert.equal(totals.cash, 450);
  assert.equal(totals.upiBank, 900);
  assert.equal(totals.gross, 1370, "gross_amount, not the net total");
});

test("a mixed bill without a payments list falls back to its single mode, as before", () => {
  const totals = salesHistoryMoneyTotals([{ payment_mode: "MIXED", total_amount: 500 }]);
  assert.equal(totals.cash + totals.upiBank, 0);
});

test("an invoice shown in part counts only the items shown", () => {
  const row = {
    payment_mode: "CASH", total_amount: 100, gross_amount: 100,
    visible_items: [{ gross: 30 }], all_items: [{ gross: 30 }, { gross: 70 }],
  };
  assert.equal(salesHistoryMoneyTotals([row], { itemGross: (item) => item.gross }).gross, 30);
});

test("gross keeps a real zero", () => {
  assert.equal(saleGrossAmount({ gross_amount: 0, total_amount: 40 }), 0);
  assert.equal(saleGrossAmount({ total_amount: 40 }), 40);
});

test("cancelled payments are not counted as paid", () => {
  const totals = paymentReportTotals([
    { payment_amount: 100, rebate_amount: 5 },
    { payment_amount: 900, rebate_amount: 10, cancelled: true },
  ]);
  assert.deepEqual(totals, { payments: 100, received: 100, paid: 0, rebates: 5, cancelled: 900, setOff: 0, entries: 2 });
});

test("a set-off moved no money: counted apart, never as a payment", () => {
  const totals = paymentReportTotals([
    { payment_amount: 100, payment_mode: "CASH" },
    { payment_amount: 600, payment_mode: "SET_OFF", rebate_amount: 0 },
    { payment_amount: 600, payment_mode: "SET_OFF" },
    { payment_amount: 50, payment_mode: "SET_OFF", cancelled: true },
  ]);
  assert.deepEqual(totals, { payments: 100, received: 100, paid: 0, rebates: 0, cancelled: 50, setOff: 1200, entries: 4 });
});

test("a cancellation is not labelled as the sale it reverses", () => {
  assert.equal(dayBookVoucherLabel({ transaction_type: "Customer Sale Cancellation" }), "Customer Sale Cancellation");
  assert.equal(dayBookVoucherLabel({ transaction_type: "Supplier Purchase Cancellation" }), "Supplier Purchase Cancellation");
  assert.equal(dayBookVoucherLabel({ transaction_type: "Customer Sale" }), "POS Sale");
  assert.equal(dayBookVoucherLabel({ voucher_type: "Sale Return" }), "Sale Return");
  assert.equal(dayBookVoucherLabel({}), "-");
});

test("Sales History: cash from sales less cash expenses, same dates, cancelled and UPI expenses left out", () => {
  const expenses = [
    { amount: "200", payment_mode: "CASH", status: "ACTIVE" },
    { amount: "50", payment_mode: "cash" },
    { amount: "999", payment_mode: "CASH", status: "CANCELLED" },
    { amount: "300", payment_mode: "UPI", status: "ACTIVE" },
  ];
  assert.deepEqual(salesCashAfterExpenses({ cashFromSales: 1000, expenses }), { cashExpenses: 250, cashAfter: 750 });
  assert.deepEqual(salesCashAfterExpenses({ cashFromSales: 100, expenses: [{ amount: 150, payment_mode: "CASH" }] }), { cashExpenses: 150, cashAfter: -50 });
});

test("Sales History: a filtered list or unread expenses never take expenses off silently", () => {
  assert.deepEqual(salesCashAfterExpenses({ cashFromSales: 1000, expenses: [], narrowed: true }), { narrowed: true });
  assert.deepEqual(salesCashAfterExpenses({ cashFromSales: 1000, expenses: undefined }), { unknown: true });
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /salesCashAfterExpenses\(\{ cashFromSales: totalCash, expenses: reportExpensesOrUnknown\(data\), narrowed \}\)/);
});

test("offline or a failed server load: the expense list is unknown, not an empty list", () => {
  assert.equal(reportExpensesOrUnknown({ offlineUnavailable: true, expenseReport: [] }), undefined);
  assert.equal(reportExpensesOrUnknown({ serverReportsError: "down", expenseReport: [{ amount: 5 }] }), undefined);
  assert.deepEqual(reportExpensesOrUnknown({ expenseReport: [] }), []);
});

test("an offline-edited bill counts only its live payment, not the reversed old one", () => {
  // ₹500 cash edited to ₹450 cash on this computer: the old posting stays as a PAYMENT_REVERSAL.
  const edited = {
    payment_mode: "CASH",
    total_amount: 450,
    payments: [
      { posting_type: "PAYMENT_REVERSAL", mode: "CASH", amount: 500 },
      { posting_type: "PAYMENT_RECEIVED", mode: "CASH", amount: 450 },
    ],
  };
  assert.equal(salesHistoryMoneyTotals([edited]).cash, 450);
  assert.equal(salesHistoryMoneyTotals([{ payments: [{ mode: "UPI", amount: 90, status: "CANCELLED" }, { mode: "UPI", amount: 80 }] }]).upiBank, 80);
});

test("Payment Report and Payment Mode Summary keep money in and money out apart", () => {
  const totals = paymentReportTotals([
    { payment_type: "Customer Receipt", payment_amount: 1000 },
    { payment_type: "Supplier Payment", payment_amount: 800 },
    { payment_type: "Supplier Payment", payment_amount: 50, cancelled: true },
  ]);
  assert.equal(totals.received, 1000);
  assert.equal(totals.paid, 800);
  assert.deepEqual(paymentModeInOut([
    { source: "Sales", total_amount: 2000 },
    { source: "Customer Receipt", total_amount: 500 },
    { source: "Supplier Payment", total_amount: 1200 },
    { source: "Expense", total_amount: 300 },
  ]), { moneyIn: 2500, moneyOut: 1500, net: 1000 });
});

test("Sales by Date: waste at cost is known only when every row's cost came back", async () => {
  const { reportWasteCostOrUnknown } = await import("./salesReportTotals.js");
  assert.equal(reportWasteCostOrUnknown({ wasteReport: [{ waste_cost: "120.5" }, { waste_cost: 30 }] }), 150.5);
  assert.equal(reportWasteCostOrUnknown({ wasteReport: [] }), 0);
  assert.equal(reportWasteCostOrUnknown({ wasteReport: [{ waste_cost: null }] }), undefined);
  assert.equal(reportWasteCostOrUnknown({ offlineUnavailable: true, wasteReport: [] }), undefined);
  assert.equal(reportWasteCostOrUnknown({ failedSections: ["wasteReport"], wasteReport: [] }), undefined);
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /"Profit after expenses and waste", money\(profit - expenses - waste\)/);
});
