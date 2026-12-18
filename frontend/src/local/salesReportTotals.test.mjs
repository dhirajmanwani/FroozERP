import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { dayBookVoucherLabel, lotWiseSalesGroups, paymentModeInOut, paymentReportTotals, reportExpensesOrUnknown, saleGrossAmount, salesCashAfterExpenses, salesHistoryMoneyTotals } from "./salesReportTotals.js";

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

test("discount and net stand beside gross, so gross is never read as the shop's sales", () => {
  // The owner, 18 Dec 2026: "sales history me discount ko b sales me entry de rha he". Gross is
  // before discount by definition; what was missing is the net figure next to it.
  const totals = salesHistoryMoneyTotals([
    { payment_mode: "CASH", gross_amount: 1000, item_discount_amount: 50, invoice_discount_amount: 30, total_amount: 920 },
    { payment_mode: "UPI", gross_amount: 500, discount_amount: 100, total_amount: 400 },
  ]);
  assert.equal(totals.gross, 1500);
  assert.equal(totals.discount, 180);
  assert.equal(totals.net, 1320, "the bill's own total -- the Dashboard and the ledger figure");
  assert.equal(totals.gross - totals.discount, totals.net);
  assert.equal(totals.partial, false);
});

test("a part-shown invoice has no honest net, and says so instead of printing a short one", () => {
  const row = {
    payment_mode: "CASH", gross_amount: 100, total_amount: 90, discount_amount: 10,
    visible_items: [{ gross: 30 }], all_items: [{ gross: 30 }, { gross: 70 }],
  };
  const totals = salesHistoryMoneyTotals([row], { itemGross: (item) => item.gross });
  assert.equal(totals.partial, true, "the caller must say so, not show a number that is quietly short");
  assert.equal(totals.net, 0);
  assert.equal(totals.discount, 0);
});

test("a bill with no discount at all reports zero discount and a net equal to its gross", () => {
  const totals = salesHistoryMoneyTotals([{ payment_mode: "CASH", gross_amount: 200, total_amount: 200 }]);
  assert.equal(totals.discount, 0);
  assert.equal(totals.net, 200);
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

test("lot-wise sales: which lot of which product sold, and on which days", () => {
  const rows = [
    { sale_id: 7, display_key: "a", product_id: "11", inventory_batch_id: "501", item_name: "Apple", lot_name: "A-1", lot_size: "10kg", sale_date: "2026-12-02", unit: "KG", quantity: 4, gross_total: 400, net_total: 400 },
    { sale_id: 8, display_key: "b", product_id: "11", inventory_batch_id: "501", item_name: "Apple", lot_name: "A-1", lot_size: "10kg", sale_date: "2026-12-01", unit: "KG", quantity: 6, gross_total: 600, net_total: 600 },
    { sale_id: 8, display_key: "c", product_id: "12", inventory_batch_id: "502", item_name: "Banana", lot_name: "B-1", sale_date: "2026-12-01", unit: "KG", quantity: 5, gross_total: 250, net_total: 250 },
  ];
  const out = lotWiseSalesGroups(rows);
  // Two lots, each a heading with its own entries under it.
  const headings = out.filter((row) => row.row_type === "LOT_GROUP");
  assert.equal(headings.length, 2);
  assert.deepEqual(headings.map((row) => row.item_name), ["Apple", "Banana"], "products in name order");
  const apple = headings[0];
  assert.equal(apple.day_count, 2, "the lot went on two days");
  assert.equal(apple.invoice_count, 2);
  assert.equal(apple.gross_total, 1000);
  assert.deepEqual([...apple.quantity_groups], [["KG", 10]]);
  // The entries are what he asked to keep, oldest first inside a lot.
  const appleEntries = out.filter((row) => row.row_type === "LOT_ITEM" && row.lot_name === "A-1");
  assert.deepEqual(appleEntries.map((row) => row.sale_date), ["2026-12-01", "2026-12-02"]);
  assert.equal(out[0].row_type, "LOT_GROUP", "a heading opens each lot");
  assert.equal(out[1].row_type, "LOT_ITEM");
  assert.equal(out.length, 5, "two headings and three entries, nothing dropped");
});

test("lot-wise sales keeps the awkward rows instead of quietly selling less", () => {
  // Every sales-history query joins the lot allocations with LEFT JOIN and falls back to the item's
  // own quantity, so an older bill can carry a line with no lot. Dropping it would have made this
  // view sell less than the Item-wise view beside it.
  const noLot = lotWiseSalesGroups([
    { sale_id: 1, product_id: "11", item_name: "Apple", sale_date: "2026-12-01", unit: "KG", quantity: 3, net_total: 300 },
    { sale_id: 2, product_id: "12", item_name: "Banana", sale_date: "2026-12-01", unit: "KG", quantity: 2, net_total: 100 },
  ]);
  const headings = noLot.filter((row) => row.row_type === "LOT_GROUP");
  assert.equal(headings.length, 2, "an unlotted line stays with its own product, not in one bucket");
  assert.equal(headings[0].lot_name, "", "the caller labels it: No Lot Number");

  // Ids are opaque strings. "004" and 4 are different lots and must never be coerced together.
  const separate = lotWiseSalesGroups([
    { sale_id: 1, product_id: "11", inventory_batch_id: "004", item_name: "Apple", sale_date: "2026-12-01", unit: "KG", quantity: 1 },
    { sale_id: 2, product_id: "11", inventory_batch_id: 4, item_name: "Apple", sale_date: "2026-12-01", unit: "KG", quantity: 1 },
  ]);
  assert.equal(separate.filter((row) => row.row_type === "LOT_GROUP").length, 2);

  // A cancelled bill is listed but is no money, as the tiles above the table already treat it.
  const cancelled = lotWiseSalesGroups([
    { sale_id: 1, product_id: "11", inventory_batch_id: "501", item_name: "Apple", sale_date: "2026-12-01", unit: "KG", quantity: 5, gross_total: 500, net_total: 500 },
    { sale_id: 2, product_id: "11", inventory_batch_id: "501", item_name: "Apple", sale_date: "2026-12-02", unit: "KG", quantity: 5, gross_total: 500, net_total: 500, status_label: "Cancelled" },
  ]);
  const heading = cancelled.find((row) => row.row_type === "LOT_GROUP");
  assert.equal(heading.net_total, 500, "the cancelled bill adds no money");
  assert.deepEqual([...heading.quantity_groups], [["KG", 5]], "and no quantity");
  assert.equal(heading.item_lines, 2, "but it is still listed");

  // Mixed units stay apart: one summed figure across kg and pieces would be invented.
  const mixed = lotWiseSalesGroups([
    { sale_id: 1, product_id: "11", inventory_batch_id: "501", item_name: "Apple", sale_date: "2026-12-01", unit: "KG", quantity: 2 },
    { sale_id: 2, product_id: "11", inventory_batch_id: "501", item_name: "Apple", sale_date: "2026-12-01", unit: "PIECE", quantity: 3 },
  ]);
  assert.deepEqual([...mixed[0].quantity_groups], [["KG", 2], ["PIECE", 3]]);

  assert.deepEqual(lotWiseSalesGroups([]), []);
  assert.deepEqual(lotWiseSalesGroups(null), []);
});

test("App.jsx: the Lot-wise option is actually read", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // The View select has offered "Lot-wise" since it was written and no branch tested for it, so it
  // silently drew the Item-wise table. This is the assertion that would have caught that.
  assert.match(app, /<option value="LOT">Lot-wise<\/option>/);
  assert.match(app, /if \(salesFilters\.viewMode === "LOT"\) \{\s*\n.*\n.*\n.*\n\s*return lotWiseSalesGroups\(/);
  assert.match(app, /canonicalId: canonicalInventoryId/, "lot ids stay opaque strings");
  assert.match(app, /if \(row\.row_type === "LOT_GROUP"\) \{/, "and the heading row renders");
  // A heading is not a sale line: counting it would have doubled the tiles and the discount columns.
  assert.match(app, /const salesIsGroupHeadingRow = \(row\) => row\.row_type === "CUSTOMER_GROUP" \|\| row\.row_type === "LOT_GROUP";/);
  assert.doesNotMatch(app, /row\.row_type !== "CUSTOMER_GROUP" && row\.status_label !== "Cancelled"/);
});
