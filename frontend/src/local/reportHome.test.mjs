import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  DAILY_REPORTS,
  REPORT_DATE_CHIPS,
  activeReportFilters,
  findReports,
  homeCategoryOrder,
  ledgerBalanceWords,
  moreFiltersLabel,
  reportCategoryOf,
  reportHasMoreFilters,
} from "./reportHome.js";

const categories = [
  { id: "sales", title: "Sales Reports", icon: "receipt", reports: ["salesHistory", "discountReport", "editedBills", "cancelledBills"] },
  { id: "accounts", title: "Accounts & Ledger", icon: "users", reports: ["customerLedger", "receivableReport", "payableReport"] },
  { id: "financial", title: "Financial Reports", icon: "wallet", reports: ["profitLoss", "cashBook", "expenseReport", "missingOne"] },
];
const titles = {
  salesHistory: "Sales History", discountReport: "Discount Report", editedBills: "Edited Bills", cancelledBills: "Cancelled Bills",
  customerLedger: "Customer Ledger", receivableReport: "Receivable Report", payableReport: "Payable Report",
  profitLoss: "Profit & Loss", cashBook: "Cash Book", expenseReport: "Expense Report",
};
const titleOf = (id) => titles[id] || "";
const ids = (search) => findReports(categories, titleOf, search).map((report) => report.id);

test("an empty search lists every report the screen has, in menu order", () => {
  assert.deepEqual(ids(""), ["salesHistory", "discountReport", "editedBills", "cancelledBills", "customerLedger", "receivableReport", "payableReport", "profitLoss", "cashBook", "expenseReport"]);
});

test("search finds a report by title, its line, its category or the shop's own words", () => {
  assert.deepEqual(ids("cash book"), ["cashBook"]);
  assert.deepEqual(ids("udhaar"), ["customerLedger", "receivableReport"]);
  assert.deepEqual(ids("udhaar baaki"), ["receivableReport"], "every word must match");
  assert.deepEqual(ids("munafa"), ["profitLoss"]);
  assert.deepEqual(ids("KHARCHA"), ["expenseReport"]);
  assert.deepEqual(ids("approved"), ["editedBills", "cancelledBills"], "the report's line");
  assert.deepEqual(ids("financial"), ["profitLoss", "cashBook", "expenseReport"], "the category");
  assert.deepEqual(ids("zzz"), []);
});

test("each found report carries its category for the eyebrow and icon", () => {
  const [found] = findReports(categories, titleOf, "cash book");
  assert.equal(found.categoryTitle, "Financial Reports");
  assert.equal(found.icon, "wallet");
  assert.match(found.description, /Cash and bank/);
  assert.equal(reportCategoryOf(categories, "payableReport").id, "accounts");
  assert.equal(reportCategoryOf(categories, "nope"), null);
  assert.equal(reportCategoryOf(null, "cashBook"), null);
});

test("the home lists the money first, orders and deliveries last", () => {
  const order = homeCategoryOrder([{ id: "orders" }, { id: "delivery" }, { id: "sales" }, { id: "new" }, { id: "financial" }, { id: "purchase" }]);
  assert.deepEqual(order.map((category) => category.id), ["sales", "purchase", "financial", "orders", "delivery", "new"]);
  assert.deepEqual(homeCategoryOrder(null), []);
});

test("the daily reports and the date chips", () => {
  assert.deepEqual(DAILY_REPORTS, ["salesHistory", "purchaseHistory", "cashBook", "profitLoss", "stockInventory", "receivableReport"]);
  assert.deepEqual(REPORT_DATE_CHIPS.map((chip) => chip.value), ["today", "yesterday", "week", "month", "custom"]);
});

test("More filters counts only filters set away from how the report opens", () => {
  const salesDefaults = { date: "", status: "ACTIVE", viewMode: "INVOICE", customerMode: "ALL", product: "", lot: "", paymentMode: "", userMode: "ALL" };
  assert.deepEqual(activeReportFilters("salesHistory", { salesFilters: salesDefaults }), []);
  assert.deepEqual(activeReportFilters("salesHistory", { salesFilters: { ...salesDefaults, status: "CANCELLED", paymentMode: "UPI", viewMode: "ITEM" } }), ["View", "Status", "Payment mode"]);
  assert.deepEqual(activeReportFilters("purchaseHistory", { purchaseFilters: { supplier: "4", status: "ACTIVE", date: "2026-12-01" } }), ["Supplier", "Exact date"]);
  assert.deepEqual(activeReportFilters("customerLedger", { accountReportFilters: { accountName: "Ramesh" } }), ["Account"]);
  assert.deepEqual(activeReportFilters("cashBook", { cashBookFilters: { bookAccount: "ALL", paymentMode: "" } }), []);
  assert.deepEqual(activeReportFilters("cashBook", { cashBookFilters: { bookAccount: "CASH" } }), ["Book account"]);
  assert.deepEqual(activeReportFilters("lotWiseStock", { lotFilter: "ALL" }), ["Lot visibility"]);
  assert.deepEqual(activeReportFilters("profitLoss", {}), []);
  assert.equal(moreFiltersLabel(0), "More filters");
  assert.equal(moreFiltersLabel(2), "More filters · 2 on");
  assert.equal(reportHasMoreFilters("salesHistory"), true);
  assert.equal(reportHasMoreFilters("accountStatement"), true);
  assert.equal(reportHasMoreFilters("profitLoss"), false);
});

test("App.jsx: one search over every report, daily reports, every report one press from home", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("function ReportsModule(");
  const reports = app.slice(start, app.indexOf("\nexport function StockInventoryReport", start));
  assert.match(reports, /findReports\(categories, \(id\) => reports\[id\]\?\.title \|\| "", reportSearch\)/);
  assert.match(reports, /DAILY_REPORTS\.map/);
  assert.match(reports, /aria-label="Search reports"/);
  assert.doesNotMatch(reports, /Back to Report Center/, "no category level to go back through");
  assert.match(reports, /REPORT_DATE_CHIPS\.map/);
  // A filter that is on is never hidden: the panel opens by itself and its button says how many.
  assert.match(reports, /const moreFiltersOpen = showMoreFilters \|\| activeExtraFilters\.length > 0;/);
  assert.match(reports, /moreFiltersLabel\(activeExtraFilters\.length\)/);
});

test("a ledger balance says who owes whom, never a guess", () => {
  assert.equal(ledgerBalanceWords("customer", 500), "owes you");
  assert.equal(ledgerBalanceWords("customer", -500), "advance with you");
  assert.equal(ledgerBalanceWords("supplier", "1200.50"), "you owe");
  assert.equal(ledgerBalanceWords("supplier", -10), "advance paid");
  assert.equal(ledgerBalanceWords("customer", 0), "settled");
  assert.equal(ledgerBalanceWords("customer", null), "");
  assert.equal(ledgerBalanceWords("supplier", "abc"), "");
  assert.equal(ledgerBalanceWords("account", 5), "");
});

test("App.jsx: a date chip shows its dates at once, Enter runs the search", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /onClick=\{\(\) => chooseReportDates\(chip\.value\)\}/);
  assert.match(app, /if \(value !== "custom"\) setApplyReportDates\(true\);/);
  assert.match(app, /if \(event\.key === "Enter"\) refreshReports\(\);/);
  assert.match(app, /ledgerBalanceWords\("customer", row\.running_balance\)/);
  assert.match(app, /ledgerBalanceWords\("supplier", row\.running_balance\)/);
});
